import { sql } from "./_lib/db.mjs";
import { json, readBody } from "./_lib/util.mjs";
import { auth, WRITERS } from "./_lib/auth.mjs";
import { splitTables } from "./_lib/join.mjs";

/* Seating desk.
   POST /api/assign { id, table_id }        -> put a booking on a table (null frees it)
   POST /api/assign { id, action:"arrived" }-> guest is here; records how late they were
   POST /api/assign { id, action:"seated" }
   POST /api/assign { id, action:"wait" }   -> late, no table free: park them on the wait list

   Lateness is measured once, at arrival, against the booked time. The owner
   never has to judge it after the fact — it is already on the record. */

const GRACE_MIN = 15; // inside this, a guest counts as on time

function mins(t) {
  const m = String(t || "").match(/^(\d{1,2}):(\d{2})/);
  return m ? (+m[1]) * 60 + (+m[2]) : 0;
}
function nowMinutesInTunis() {
  // Tunisia is UTC+1 all year
  const d = new Date(Date.now() + 60 * 60 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}


/* Table history — the owner asked to be able to see what happened to a table
   after a no-show or a late arrival. Stored in the existing events table. */
async function logTableEvent(tableId, resId, kind, byRole, reason, guest) {
  try {
    await sql`insert into events (type, path, meta) values (
      'table', ${"table:" + (tableId || "-")},
      ${JSON.stringify({ table_id: tableId || null, reservation_id: resId, kind, by: byRole, reason: reason || null, guest: guest || null })}
    )`;
  } catch (e) { console.error("[table event]", e); }
}

/* the guest goes back to the reservations list: accepted, not arrived, no table.
   The arrival count is undone so a later "Arrivé" does not count twice. */
async function sendBack(id, keepTable) {
  const h = (await sql`select client_id, arrived_at from reservations where id = ${id}`)[0] || {};
  if (h.client_id && h.arrived_at)
    await sql`update clients set on_time = max(0, on_time - 1),
              bookings_completed = max(0, bookings_completed - 1) where id = ${h.client_id}`;
  if (keepTable)   // plan: back to « pas encore arrivé », the table stays booked for them
    await sql`update reservations set status = 'accepted', arrived_at = null, seated_at = null,
              late_minutes = null, waiting = 0, updated_at = datetime('now') where id = ${id}`;
  else
    await sql`update reservations set table_id = null, status = 'accepted', arrived_at = null, seated_at = null,
              late_minutes = null, waiting = 0, updated_at = datetime('now') where id = ${id}`;
}

/* the tables a guest had, kept for the plan of past nights: "3,14" (ids) */
const satList = (had, more, primary) =>
  [...new Set([...String(had || "").split(",").map(Number), ...more])].filter((x) => x && x !== primary).join(",") || null;
/* « Clôturer »: the guest came, ate and left. The booking stays honoured
   (arrived, counted) and is marked closed; its tables are freed, including any
   table added to it, and it does NOT go to « Sans table ». */
async function closeBooking(r) {
  const kids = r.table_id ? await sql`select id from tables where merged_into = ${r.table_id}
                                      and (merged_for is null or merged_for = ${r.res_date})` : [];
  const extra = satList(r.sat_extra, kids.map((k) => k.id), r.table_id);
  if (r.table_id) await sql`update tables set merged_into = null, merged_for = null where merged_into = ${r.table_id}
                              and (merged_for is null or merged_for = ${r.res_date})`;
  await sql`update reservations set sat_table_id = coalesce(table_id, sat_table_id), sat_extra = ${extra},
            table_id = null, waiting = 0, closed_at = datetime('now'),
            updated_at = datetime('now') where id = ${r.id}`;
  return kids.map((k) => k.id);
}
/* a guest who is already in the room (arrived, seated, or a walk-in) and loses
   his table has left: he is closed, never sent back to « Sans table » */
const inRoom = (r) => !!r.arrived_at || r.status === "seated" || r.source === "walkin";

export default async (req) => {
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const me = auth(req, WRITERS);
  if (!me) return json({ error: "unauthorized" }, 401);

  const b = await readBody(req);
  const id = parseInt(b.id, 10);
  if (!id) return json({ error: "bad request" }, 400);

  const found = await sql`select * from reservations where id = ${id}`;
  if (!found.length) return json({ error: "not found" }, 404);
  const r = found[0];

  /* --- assign / free a table --- */
  if (b.table_id !== undefined) {
    const tid = b.table_id === null || b.table_id === "" ? null : parseInt(b.table_id, 10);

    if (tid) {
      const t = await sql`select * from tables where id = ${tid}`;
      if (!t.length) return json({ error: "Table introuvable." }, 404);

      // is it taken in the same 2h window on the same day?
      const clash = await sql`
        select id, name, res_time from reservations
        where table_id = ${tid} and res_date = ${r.res_date} and id != ${id}
          and status in ('accepted','arrived','seated')`;
      const ref = mins(r.res_time);
      const hit = clash.find((c) => Math.abs(mins(c.res_time) - ref) < 120);
      if (t[0].active === 0) return json({ error: "Cette table est hors service." }, 400);
      if (hit) {
        /* the staff chose what happens to the guest already there:
           "replace" -> that guest goes to « Sans table »;
           "swap"    -> that guest takes this booking's current table;
           "back"    -> that guest goes back to the reservations, not arrived, no table */
        const mode = b.mode === "swap" ? (r.table_id ? "swap" : "replace") : b.mode === "replace" ? "replace" : b.mode === "back" ? "back" : null;
        if (!mode) {
          return json({ error: `Table déjà prise par ${hit.name} à ${hit.res_time}.`, code: "taken",
            taken_by: { id: hit.id, name: hit.name, time: hit.res_time } }, 409);
        }
        if (mode === "swap") {
          /* the other guest must be able to sit at our old table at their own time */
          const other = await sql`select id, res_time from reservations
            where table_id = ${r.table_id} and res_date = ${r.res_date} and id not in (${id}, ${hit.id})
              and status in ('accepted','arrived','seated')`;
          if (other.find((c) => Math.abs(mins(c.res_time) - mins(hit.res_time)) < 120))
            return json({ error: "Échange impossible : l’autre table est prise à cette heure-là." }, 409);
        }
        const give = mode === "swap" ? r.table_id : null;
        if (mode === "back") await sendBack(hit.id);
        else await sql`update reservations set table_id = ${give}, updated_at = datetime('now') where id = ${hit.id}`;
        await logTableEvent(tid, hit.id, "free", me.role, mode === "swap" ? "échange de table" : mode === "back" ? "retour aux réservations, table donnée à " + r.name : "table donnée à " + r.name, hit.name);
        if (give) await logTableEvent(give, hit.id, "assign", me.role, "échange de table", hit.name);
      }
    }

    /* given a table again (or the undo of a Clôturer): the booking is open again */
    const rows = await sql`update reservations set table_id = ${tid}, waiting = 0,
      closed_at = case when ${tid} is null then closed_at else null end,
      sat_table_id = case when ${tid} is null then sat_table_id else null end,
      sat_extra = case when ${tid} is null then sat_extra else null end,
      updated_at = datetime('now') where id = ${id} returning *`;
    if (tid !== r.table_id) await splitTables(r);        // the tables he leaves are no longer joined
    await logTableEvent(tid || r.table_id, id, tid ? "assign" : "free", me.role, null, r.name);
    return json({ ok: true, reservation: rows[0] });
  }

  /* --- arrival, seating, wait list --- */
  const action = String(b.action || "");

  /* « Qui est venu ? »: answered after the service. He came at his booked time as
     far as anyone knows; the hour of the tap says nothing about lateness. */
  if (action === "arrived" && b.after === true) {
    if (r.arrived_at) return json({ ok: true, reservation: r, unchanged: true });
    const rows = await sql`update reservations
      set status = 'arrived', arrived_at = datetime(res_date || ' ' || substr(res_time,1,5), '-1 hour'), late_minutes = null,
          updated_at = datetime('now')
      where id = ${id} returning *`;
    if (r.client_id) {
      await sql`update clients set on_time = on_time + 1, bookings_completed = bookings_completed + 1,
                last_visit = max(coalesce(last_visit,''), ${rows[0].arrived_at}) where id = ${r.client_id}`;
    }
    return json({ ok: true, reservation: rows[0] });
  }

  if (action === "arrived") {
    const late = Math.max(0, nowMinutesInTunis() - mins(r.res_time));
    /* the owner's rule: "Arrivé" means he came — the booking is honoured and he
       counts as on time. The minutes stay on the booking, for information only. */
    const onTime = true;
    const rows = await sql`update reservations
      set status = 'arrived', arrived_at = datetime('now'), late_minutes = ${late},
          updated_at = datetime('now')
      where id = ${id} returning *`;
    if (r.client_id && !r.arrived_at) {
      await sql`update clients set on_time = on_time + 1, bookings_completed = bookings_completed + 1,
                last_visit = datetime('now') where id = ${r.client_id}`;
    }
    return json({ ok: true, reservation: rows[0], late_minutes: late, on_time: onTime });
  }

  /* Cancel a mis-tapped arrival at ANY time (not just the 7 s undo window):
     the guest goes back to "accepted / non arrivé", the client's punctuality
     counter is reversed, and the correction is counted on the booking so the
     owner can see it was toggled by mistake. */
  if (action === "unarrive") {
    if (!r.arrived_at) return json({ ok: true, reservation: r, unchanged: true });
    if (r.client_id) {
      await sql`update clients set on_time = max(0, on_time - 1),
                bookings_completed = max(0, bookings_completed - 1) where id = ${r.client_id}`;
    }
    const rows = await sql`update reservations
      set status = 'accepted', arrived_at = null, seated_at = null, late_minutes = null,
          arrival_undos = coalesce(arrival_undos, 0) + 1, updated_at = datetime('now')
      where id = ${id} returning *`;
    try {
      await sql`insert into events (type, path, meta) values (
        'reservation', ${"reservation:" + id},
        ${JSON.stringify({ reservation_id: id, kind: "unarrive", by: me.role, guest: r.name })}
      )`;
    } catch (e) { /* history best-effort */ }
    return json({ ok: true, reservation: rows[0], corrections: rows[0].arrival_undos });
  }

  if (action === "seated") {
    const rows = await sql`update reservations
      set status = 'seated', seated_at = datetime('now'), waiting = 0, updated_at = datetime('now')
      where id = ${id} returning *`;
    /* already counted when he arrived — a seat alone never counts twice */
    if (r.client_id && !r.arrived_at) {
      await sql`update clients set bookings_completed = bookings_completed + 1,
                last_visit = datetime('now') where id = ${r.client_id}`;
    }
    return json({ ok: true, reservation: rows[0] });
  }

  /* Free a table by hand: the guest never showed, or turned up so late the
     table was given away. Always leaves a trace. */
  if (action === "free" || action === "close") {
    const freed = r.table_id;
    let split;      // the joined tables given back: « Annuler » joins them again
    if (action === "close" || inRoom(r)) split = await closeBooking(r);
    else {
      await sql`update reservations set table_id = null, updated_at = datetime('now') where id = ${id}`;
      split = await splitTables(r);
    }
    const rows = await sql`select * from reservations where id = ${id}`;
    await logTableEvent(freed, id, rows[0].closed_at ? "close" : "free", me.role, b.reason || null, r.name);
    return json({ ok: true, reservation: rows[0], freed_table: freed, closed: !!rows[0].closed_at, split });
  }

  /* « Annuler la clôture »: closed by mistake. He gets his table back, with the
     ones joined to it — except what someone else has taken since. */
  if (action === "reopen") {
    if (!r.closed_at) return json({ error: "Cette réservation n’est pas clôturée." }, 409);
    const past = (await sql`select date('now','-3 hours') as d`)[0].d > r.res_date;
    if (past) {          // a past night keeps its record of who had which table
      const rows = await sql`update reservations set closed_at = null, updated_at = datetime('now') where id = ${id} returning *`;
      await logTableEvent(r.sat_table_id, id, "reopen", me.role, null, r.name);
      return json({ ok: true, reservation: rows[0], taken: [] });
    }
    const wanted = [r.sat_table_id, ...String(r.sat_extra || "").split(",").map(Number)].filter(Boolean);
    const taken = [];
    let main = null;
    for (const tid of wanted) {
      const t = (await sql`select * from tables where id = ${tid}`)[0];
      if (!t) continue;
      const others = await sql`select res_time, status, arrived_at from reservations
        where table_id = ${tid} and res_date = ${r.res_date} and id != ${id} and status in ('accepted','arrived','seated')`;
      const held = others.some((o) => o.arrived_at || o.status === "seated" || Math.abs(mins(o.res_time) - mins(r.res_time)) < 120);
      const kids = main ? await sql`select id from tables where merged_into = ${tid}` : [];
      if (held || t.merged_into || t.active === 0 || kids.length) { taken.push(t.code); continue; }
      if (!main) main = tid;
      else await sql`update tables set merged_into = ${main}, merged_for = ${r.res_date} where id = ${tid}`;
    }
    const rows = await sql`update reservations set closed_at = null, table_id = ${main}, sat_table_id = null, sat_extra = null,
      updated_at = datetime('now') where id = ${id} returning *`;
    await logTableEvent(main, id, "reopen", me.role, null, r.name);
    return json({ ok: true, reservation: rows[0], taken });
  }

  /* plan de salle: « Retour aux réservations » for the guest on a table */
  if (action === "back") {
    await sendBack(id, true);          // the table stays theirs — only the arrival is undone
    const rows = await sql`select * from reservations where id = ${id}`;
    return json({ ok: true, reservation: rows[0] });
  }

  if (action === "wait") {
    const late = Math.max(0, nowMinutesInTunis() - mins(r.res_time));
    const rows = await sql`update reservations
      set waiting = 1, table_id = null, late_minutes = ${late}, updated_at = datetime('now')
      where id = ${id} returning *`;
    await splitTables(r);
    return json({ ok: true, reservation: rows[0] });
  }

  /* --- add a second (or third…) table to a booking (#8) ---
     Reuses the table-merge model: the extra table becomes a child of the
     booking's primary table, so the primary number never changes and the
     combined seats roll up. With no primary yet, it just becomes the primary. */
  if (action === "add_table") {
    const tid = parseInt(b.add_table_id, 10);
    if (!tid) return json({ error: "bad request" }, 400);
    const t = await sql`select * from tables where id = ${tid}`;
    if (!t.length) return json({ error: "Table introuvable." }, 404);
    if (t[0].active === 0) return json({ error: "Cette table est hors service." }, 400);

    // taken by someone else in the same 2h window?
    const clash = await sql`
      select name, res_time from reservations
      where table_id = ${tid} and res_date = ${r.res_date} and id != ${id}
        and status in ('accepted','arrived','seated')`;
    const ref = mins(r.res_time);
    const hit = clash.find((c) => Math.abs(mins(c.res_time) - ref) < 120);
    if (hit) return json({ error: `Table déjà prise par ${hit.name} à ${hit.res_time}.` }, 409);

    if (!r.table_id) {
      // no primary yet — this simply becomes the primary table
      const rows = await sql`update reservations set table_id = ${tid}, waiting = 0, sat_table_id = null, sat_extra = null,
        updated_at = datetime('now') where id = ${id} returning *`;
      await logTableEvent(tid, id, "assign", me.role, null, r.name);
      return json({ ok: true, reservation: rows[0] });
    }
    if (tid === r.table_id) return json({ error: "Cette table est déjà la table principale." }, 409);
    if (t[0].merged_into) return json({ error: "Cette table est déjà rattachée à une autre." }, 409);
    // don't nest joins: a table that already has children can't become a child
    const ownKids = await sql`select id from tables where merged_into = ${tid}`;
    if (ownKids.length) return json({ error: "Séparez d'abord les tables déjà jointes." }, 409);

    await sql`update tables set merged_into = ${r.table_id}, merged_for = ${r.res_date} where id = ${tid}`;
    await sql`update reservations set table_id = ${r.table_id} where table_id = ${tid} and res_date = ${r.res_date}`;
    await logTableEvent(r.table_id, id, "add_table", me.role, "+" + t[0].code, r.name);
    const seats = await sql`select coalesce(sum(seats),0) as n from tables where id = ${r.table_id} or merged_into = ${r.table_id}`;
    const rows = await sql`select * from reservations where id = ${id}`;
    return json({ ok: true, reservation: rows[0], added: t[0].code, merged_seats: seats[0].n });
  }

  /* Free ONE specific table of a booking that may hold several (#8): the owner
     releases each table on its own as guests leave.
     - a secondary (child) table  -> detached, becomes free; booking keeps the rest
     - the primary, with children -> a child is promoted to primary, the old
       primary is freed; the booking stays seated on the remaining tables
     - the primary, no children   -> booking goes to "Acceptées sans table" */
  if (action === "free_table") {
    const tid = parseInt(b.free_table_id, 10);
    if (!tid) return json({ error: "bad request" }, 400);
    const t = await sql`select * from tables where id = ${tid}`;
    if (!t.length) return json({ error: "Table introuvable." }, 404);
    const reason = String(b.reason || "").slice(0, 120) || "—";
    /* one of several tables given back while the guest is in the room: he did have it */
    const keepSat = () => inRoom(r)
      ? sql`update reservations set sat_extra = ${satList(r.sat_extra, [tid], null)} where id = ${id}` : null;

    if (tid === r.table_id) {
      const kids = await sql`select * from tables where merged_into = ${r.table_id}
                             and (merged_for is null or merged_for = ${r.res_date}) order by id`;
      if (kids.length) {
        const np = kids[0].id;                                   // promote first child to primary
        await sql`update tables set merged_into = null where id = ${np}`;
        await sql`update tables set merged_into = ${np} where merged_into = ${r.table_id}
                  and (merged_for is null or merged_for = ${r.res_date})`;
        await sql`update reservations set table_id = ${np} where id = ${id}`;
        await keepSat();
      } else if (inRoom(r)) {
        await closeBooking(r);                                   // his last table: he has left
      } else {
        await sql`update reservations set table_id = null, waiting = 0 where id = ${id}`;
      }
      await logTableEvent(r.table_id, id, "free", me.role, reason, r.name);
    } else if (t[0].merged_into === r.table_id) {
      await sql`update tables set merged_into = null where id = ${tid}`;         // detach child
      await keepSat();
      await logTableEvent(r.table_id, id, "free", me.role, "-" + t[0].code, r.name);
    } else {
      return json({ error: "Cette table n'appartient pas à cette réservation." }, 409);
    }
    const rows = await sql`select * from reservations where id = ${id}`;
    return json({ ok: true, reservation: rows[0], freed: t[0].code });
  }

  /* Detach a secondary table again (#8). Primary is untouched. */
  if (action === "remove_table") {
    const tid = parseInt(b.remove_table_id, 10);
    if (!tid) return json({ error: "bad request" }, 400);
    const t = await sql`select * from tables where id = ${tid}`;
    if (!t.length) return json({ error: "Table introuvable." }, 404);
    if (t[0].merged_into !== r.table_id) return json({ error: "Cette table n'est pas rattachée à cette réservation." }, 409);
    await sql`update tables set merged_into = null where id = ${tid}`;
    await logTableEvent(r.table_id, id, "remove_table", me.role, "-" + t[0].code, r.name);
    const rows = await sql`select * from reservations where id = ${id}`;
    return json({ ok: true, reservation: rows[0], removed: t[0].code });
  }

  return json({ error: "bad request" }, 400);
};
