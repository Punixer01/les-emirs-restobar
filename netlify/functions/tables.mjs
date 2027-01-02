import { sql } from "./_lib/db.mjs";
import { json, readBody, zoneOf } from "./_lib/util.mjs";
import { auth, STAFF, isWatcher } from "./_lib/auth.mjs";

/* Floor plan.
   GET    /api/tables?date=&time=      -> every table + who occupies it in that window
   POST   /api/tables  {table}         -> create / update one table (owner)
   POST   /api/tables  {tables:[...]}  -> bulk save positions after a drag (owner)
   DELETE /api/tables?id=              -> remove a table (owner)

   A table counts as busy for a 2h window around a booking, which is the
   turn time the restaurant actually works to. */
const WINDOW_MIN = 120;

function mins(t) {
  const m = String(t || "").match(/^(\d{1,2}):(\d{2})/);
  return m ? (+m[1]) * 60 + (+m[2]) : 0;
}

export default async (req) => {
  const me = auth(req, [...STAFF, "camera"]);
  if (!me) return json({ error: "unauthorized" }, 401);
  /* a watcher account is read-only: it may look at the service, never change it */
  if (isWatcher(me) && req.method !== "GET") return json({ error: "Compte en lecture seule." }, 403);
  const url = new URL(req.url);

  if (req.method === "GET") {
    const tables = await sql`select * from tables order by zone, code`;
    /* a join made for another night (merged_for) does not exist on this night's plan */
    const onDay = url.searchParams.get("date");
    if (onDay) for (const t of tables) if (t.merged_into && t.merged_for && t.merged_for !== onDay) t.merged_into = null;
    // a joined table shows the combined cover count and hides its children
    const kidsOf = {};
    for (const t of tables) if (t.merged_into) (kidsOf[t.merged_into] = kidsOf[t.merged_into] || []).push(t);
    for (const t of tables) {
      const kids = kidsOf[t.id] || [];
      t.merged_seats = t.seats + kids.reduce((a, k) => a + k.seats, 0);
      t.merged_with = kids.map((k) => k.code);
    }
    /* the camera box gets the plan, and today's bookings without the guest: table,
       time, party size, waiting at the door. That is what the commis needs to know
       which table to clear first and which tables to join. No name, phone, email or
       note, no table note. Writes are refused further down (owner only). */
    if (me.role === "camera") {
      for (const t of tables) { delete t.note; delete t.blocked_note; }
      const day = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);   // business day, as date('now','-3 hours') in sweep.mjs
      const rows = await sql`
        select id, table_id, res_time, party_size, waiting
        from reservations
        where res_date = ${day} and status in ('accepted','arrived')`;
      const bookings = rows.map((r) => ({ id: r.id, table_id: r.table_id, time: r.res_time, party: r.party_size, waiting: !!r.waiting }));
      return json({ tables, busy: {}, day, bookings });
    }
    const date = url.searchParams.get("date");
    const time = url.searchParams.get("time");

    /* a past night (never the picker, which sends a time): who had which table.
       Every table is drawn on its own; two services on one table are both kept. */
    const today = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
    const seated = (r) => ({
      reservation_id: r.id, name: r.name, phone: r.phone, time: r.res_time, party: r.party_size,
      status: r.status, note: r.note || "", arrived: !!r.arrived_at || r.status === "seated",
      walkin: r.source === "walkin", closed_at: r.closed_at, table_id: r.tid,
      extra: r.sat_table_id ? String(r.sat_extra || "").split(",").map(Number).filter((x) => x && x !== r.tid)
                            : (kidsOf[r.tid] || []).map((k) => k.id),
    });
    if (date && !time && date < today) {
      const had = await sql`
        select id, coalesce(table_id, sat_table_id) as tid, sat_table_id, sat_extra, name, phone, res_time,
               party_size, status, source, note, arrived_at, closed_at
        from reservations
        where res_date = ${date} and coalesce(table_id, sat_table_id) is not null
          and status in ('accepted','arrived','seated','expired')
        order by res_time`;
      const history = had.map(seated);
      for (const t of tables) { t.merged_into = null; t.merged_with = []; t.merged_seats = t.seats; }
      const busy = {};
      for (const h of history) for (const tid of [h.table_id, ...h.extra])
        busy[tid] = { ...(busy[tid] || h), n: ((busy[tid] || {}).n || 0) + 1 };
      return json({ tables, busy, past: true, history });
    }

    let busy = {};
    if (date) {
      const held = await sql`
        select id, table_id, name, phone, res_time, party_size, status, waiting, source, note, arrived_at
        from reservations
        where res_date = ${date}
          and table_id is not null
          and status in ('accepted','arrived','seated')`;
      const ref = time ? mins(time) : null;
      for (const r of held) {
        if (ref !== null && Math.abs(mins(r.res_time) - ref) >= WINDOW_MIN) continue;
        busy[r.table_id] = {
          reservation_id: r.id, name: r.name, phone: r.phone,
          time: r.res_time, party: r.party_size, status: r.status, note: r.note || "",
          arrived: !!r.arrived_at || r.status === "seated",
          walkin: r.source === "walkin",        // sans réservation gets its own colour on the plan
        };
      }
    }
    /* guests who have left (Clôturer): their table is free again, but the
       Tableau de réservation still lists them, apart from the others */
    let closed = [];
    if (date && !time) closed = (await sql`
      select id, sat_table_id as tid, sat_table_id, sat_extra, name, phone, res_time,
             party_size, status, source, note, arrived_at, closed_at
      from reservations
      where res_date = ${date} and table_id is null and sat_table_id is not null and closed_at is not null
        and status in ('accepted','arrived','seated','expired')
      order by closed_at`).map(seated);
    return json({ tables, busy, closed });
  }

  if (me.role !== "owner") return json({ error: "forbidden" }, 403);

  if (req.method === "POST") {
    const b = await readBody(req);

    /* Join tables: 27 + 28 become one "27" seating 8. The children keep their
       own row so the pairing can be undone, but they disappear from the plan
       and their seats roll into the parent. */
    if (b.action === "merge") {
      const parentId = parseInt(b.parent, 10);
      const childIds = (b.children || []).map((x) => parseInt(x, 10)).filter(Boolean);
      if (!parentId || !childIds.length) return json({ error: "Choisissez au moins deux tables." }, 400);
      if (childIds.includes(parentId)) return json({ error: "Une table ne peut pas se joindre à elle-même." }, 400);

      const parent = await sql`select * from tables where id = ${parentId}`;
      if (!parent.length) return json({ error: "Table principale introuvable." }, 404);
      if (parent[0].merged_into) return json({ error: "Cette table est déjà rattachée à une autre." }, 409);
      /* the night the join is for (the plan's date): the 4am reset keeps it until then */
      const forDay = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "")) ? b.date : null;

      for (const cid of childIds) {
        const kids = await sql`select id from tables where merged_into = ${cid}`;
        if (kids.length) return json({ error: "Séparez d'abord les tables déjà jointes." }, 409);
        if (forDay) await sql`update reservations set table_id = ${parentId} where table_id = ${cid} and res_date = ${forDay}`;
        else await sql`update reservations set table_id = ${parentId} where table_id = ${cid}`;
        await sql`update tables set merged_into = ${parentId}, merged_for = ${forDay} where id = ${cid}`;
      }
      const seats = await sql`select coalesce(sum(seats),0) as n from tables
                              where id = ${parentId} or merged_into = ${parentId}`;
      return json({ ok: true, parent: parentId, seats: seats[0].n });
    }

    /* Hold a table for the house — his own friends, a private party. It stays
       on the plan, clearly marked, and the picker will not hand it out by
       accident. Different from "hors service", which means broken/unusable. */
    if (b.action === "block") {
      const id = parseInt(b.id, 10);
      if (!id) return json({ error: "bad request" }, 400);
      const on = b.blocked === false ? 0 : 1;
      const rows = await sql`update tables set blocked = ${on}, blocked_note = ${on ? (b.note || null) : null}
                             where id = ${id} returning *`;
      if (!rows.length) return json({ error: "Table introuvable." }, 404);
      return json({ ok: true, table: rows[0] });
    }

    /* Undo a join — the children come back as their own tables. */
    if (b.action === "split") {
      const parentId = parseInt(b.parent, 10);
      if (!parentId) return json({ error: "bad request" }, 400);
      await sql`update tables set merged_into = null, merged_for = null where merged_into = ${parentId}`;
      return json({ ok: true });
    }

    // bulk position save (drag & drop on the plan)
    if (Array.isArray(b.tables)) {
      for (const t of b.tables) {
        if (!t.id) continue;
        await sql`update tables set x = ${Number(t.x) || 0}, y = ${Number(t.y) || 0},
                  rot = ${Number(t.rot) || 0} where id = ${t.id}`;
      }
      return json({ ok: true, saved: b.tables.length });
    }

    const t = b.table || b;
    const code = String(t.code || "").trim();
    if (!code) return json({ error: "Le nom de la table est requis." }, 400);
    const zone = zoneOf(t.zone);
    const seats = Math.max(1, Math.min(30, parseInt(t.seats, 10) || 2));
    const shape = ["round", "square", "rect"].includes(t.shape) ? t.shape : "round";
    const x = Math.max(0, Math.min(100, Number(t.x) || 10));
    const y = Math.max(0, Math.min(100, Number(t.y) || 10));
    const active = t.active === false || t.active === 0 ? 0 : 1;

    if (t.id) {
      const rows = await sql`update tables set code = ${code}, zone = ${zone}, seats = ${seats},
        shape = ${shape}, x = ${x}, y = ${y}, rot = ${Number(t.rot) || 0},
        active = ${active}, note = ${t.note || null} where id = ${t.id} returning *`;
      if (!rows.length) return json({ error: "not found" }, 404);
      return json({ ok: true, table: rows[0] });
    }

    const dup = await sql`select id from tables where code = ${code}`;
    if (dup.length) return json({ error: `La table « ${code} » existe déjà.` }, 409);

    const rows = await sql`insert into tables (code, zone, seats, shape, x, y, rot, active, note)
      values (${code}, ${zone}, ${seats}, ${shape}, ${x}, ${y}, ${Number(t.rot) || 0}, ${active}, ${t.note || null})
      returning *`;
    return json({ ok: true, table: rows[0] });
  }

  if (req.method === "DELETE") {
    const id = parseInt(url.searchParams.get("id"), 10);
    if (!id) return json({ error: "bad request" }, 400);
    await sql`update reservations set table_id = null where table_id = ${id}`;
    await sql`delete from tables where id = ${id}`;
    return json({ ok: true });
  }

  return json({ error: "method" }, 405);
};
