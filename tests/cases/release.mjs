/* A guest gives his table back: every way of joining tables × every way of leaving them, on a real database.
   Nothing may stay joined afterwards, except for another guest of the same night who still holds the joined table. */
import assert from "assert";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";
const { issueToken } = await import("../.tmp/_lib/auth.mjs");
const { answerWith } = await import("../.tmp/_lib/db.mjs");
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const db = new DatabaseSync(":memory:");
db.exec(fs.readFileSync(path.join(ROOT, "db", "schema-d1.sql"), "utf8"));
for (const m of fs.readFileSync(path.join(ROOT, "netlify", "functions", "setup.mjs"), "utf8").matchAll(/^alter table .*?;/gm))
  try { db.exec(m[0]); } catch (e) { /* column already in the schema */ }
db.exec("delete from tables");
for (const [id, code] of [[40, "40"], [41, "41"], [42, "42"], [50, "50"]])
  db.prepare("insert into tables (id, code, zone, seats, x, y) values (?, ?, 'inside', 4, ?, 10)").run(id, code, id);
answerWith((q, a) => db.prepare(q).all(...a.map((v) => (v === undefined ? null : typeof v === "boolean" ? +v : v))));

const call = async (route, body) => {
  const fn = (await import(`../.tmp/${route}.mjs`)).default;
  const r = await fn(new Request("https://x/api/" + route, { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + issueToken("owner") }, body: JSON.stringify(body) }));
  const d = await r.json();
  assert.equal(r.status, 200, route + " " + JSON.stringify(body) + " -> " + JSON.stringify(d));
  return d;
};
const DAY = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10), LATER = "2099-12-05";
let n = 0;
const book = (day, table, time = "20:00", status = "accepted", source = "owner") => {
  const r = db.prepare(`insert into reservations (reference, name, phone, res_date, res_time, party_size, status, table_id, source, arrived_at)
    values (?, 'X', '', ?, ?, 8, ?, ?, ?, ?) returning id`).get("T" + ++n, day, time, status, table, source, status === "accepted" ? null : "2026-12-05 19:00:00");
  return r.id;
};
const joined = () => db.prepare("select id, merged_into as p from tables where merged_into is not null order by id").all().map((t) => t.p + "+" + t.id).join(" ");
const places = () => JSON.stringify(db.prepare("select id, x, y from tables order by id").all());
const before = places();

const JOIN = {
  "joindre": async (id, day) => call("tables", { action: "merge", parent: 40, children: [41, 42], date: day }),
  "joindre sans date": async () => call("tables", { action: "merge", parent: 40, children: [41, 42] }),
  "+ table": async (id) => { for (const t of [41, 42]) await call("assign", { id, action: "add_table", add_table_id: t }); },
};
const LEAVE = {
  "plan": (id, here) => call("assign", { id, action: here ? "close" : "free" }),
  "clôturer": (id) => call("assign", { id, action: "close" }),
  "libérer": (id) => call("assign", { id, action: "free" }),
  "libérer une à une": async (id) => { for (const t of [40, 41, 42]) await call("assign", { id, action: "free_table", free_table_id: t }); },
  "changer de table": (id) => call("assign", { id, table_id: 50 }),
  "sans table": (id) => call("assign", { id, table_id: null }),
  "en attente": (id) => call("assign", { id, action: "wait" }),
  "annuler": (id) => call("reservation-status", { id, status: "cancelled", notify: "none" }),
  "no-show": (id) => call("reservation-status", { id, status: "no_show" }),
};
const failed = [];
for (const day of [DAY, LATER]) for (const [who, status, source] of [["accepté", "accepted", "owner"], ["arrivé", "arrived", "owner"], ["sans réservation", "seated", "walkin"]])
  for (const j in JOIN) for (const l in LEAVE) {
    db.exec("delete from reservations; update tables set merged_into = null, merged_for = null");
    if (j === "joindre sans date" && day !== DAY) continue;      // an old-style join is tonight's
    const id = book(day, 40, "20:00", status, source);
    await JOIN[j](id, day);
    assert.equal(joined(), "40+41 40+42");
    await LEAVE[l](id, status !== "accepted");
    if (joined()) failed.push([day === DAY ? "ce soir" : "plus tard", who, j, l, "encore " + joined()].join(" · "));
  }
assert.deepEqual(failed, [], "tables still joined:\n" + failed.join("\n"));

/* kept: a second booking of the same night holds the joined table */
for (const l of ["libérer", "changer de table", "annuler"]) {
  db.exec("delete from reservations; update tables set merged_into = null, merged_for = null");
  const a = book(DAY, 40, "12:00"), b = book(DAY, 40, "21:00");
  await JOIN.joindre(a, DAY);
  await LEAVE[l](a);
  assert.equal(joined(), "40+41 40+42", l + ": the evening guest keeps the joined tables");
  await LEAVE[l](b);
  assert.equal(joined(), "", l + ": last guest gone, tables separated");
}
/* a mis-tap: the answer names the tables given back, so « Annuler » can join them again */
for (const action of ["free", "close"]) {
  db.exec("delete from reservations; update tables set merged_into = null, merged_for = null");
  const id = book(DAY, 40);
  await JOIN.joindre(id, DAY);
  const r = await call("assign", { id, action });
  assert.deepEqual([...r.split].sort(), [41, 42], action + " names the tables given back");
  await call("assign", { id, table_id: 40 });
  for (const t of r.split) await call("assign", { id, action: "add_table", add_table_id: t });
  assert.equal(joined(), "40+41 40+42", action + " undone: joined again");
}
/* two guests swap tables: the joined ones follow the table, not lost */
db.exec("delete from reservations; update tables set merged_into = null, merged_for = null");
const a = book(DAY, 40), c = book(DAY, 50);
await JOIN.joindre(a, DAY);
await call("assign", { id: a, table_id: 50, mode: "swap" });
assert.equal(joined(), "40+41 40+42", "swap keeps the joined table for the other guest");
assert.equal(places(), before, "each table kept its own place on the plan");
answerWith(null);
console.log("OK release: freed, closed, moved, cancelled -> joined tables separated, each at its place · kept for another guest of the night");
