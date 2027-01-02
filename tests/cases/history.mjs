/* Plan de salle d'un jour passé : chaque client garde la table qu'il avait, tables ajoutées et deux services compris */
import assert from "assert";
const { issueToken } = await import("../.tmp/_lib/auth.mjs");
const { LOG, answerWith } = await import("../.tmp/_lib/db.mjs");
const tables = (await import("../.tmp/tables.mjs")).default;
const assign = (await import("../.tmp/assign.mjs")).default;
const H = { "content-type": "application/json", authorization: "Bearer " + issueToken("owner") };
const T = [{ id: 1, code: "12", seats: 4, merged_into: null }, { id: 3, code: "14", seats: 4, merged_into: 1, merged_for: null }];
answerWith((t) => {
  if (/select \* from tables/.test(t)) return T.map((x) => ({ ...x }));
  if (/coalesce\(table_id, sat_table_id\)/.test(t)) return [
    { id: 8, tid: 1, sat_table_id: 1, sat_extra: "3", name: "Midi", res_time: "12:30", party_size: 8, status: "arrived", arrived_at: "x", closed_at: "x" },
    { id: 9, tid: 1, sat_table_id: 1, sat_extra: null, name: "Soir", res_time: "20:00", party_size: 2, status: "expired" }];
  if (/select \* from reservations where id/.test(t)) return [{ id: 8, res_date: "2026-01-02", table_id: 1, arrived_at: "x", status: "arrived" }];
  if (/select id from tables where merged_into/.test(t)) return [{ id: 3 }];
});
const get = async (q) => (await tables(new Request("https://x/api/tables?" + q, { headers: H }))).json();
let d = await get("date=2026-01-02");
assert.equal(d.past, true);
assert.deepEqual(d.history.map((h) => [h.table_id, h.extra]), [[1, [3]], [1, []]]);
assert.equal(d.busy[1].n, 2, "two services on one table are both kept");
assert.equal(d.busy[3].reservation_id, 8, "the added table is his too");
assert.ok(d.tables.every((t) => !t.merged_into), "today's joins do not show on a past night");
assert.ok(!(await get("date=2026-01-02&time=20:00")).past, "the picker is unchanged");
assert.ok(!(await get("date=2099-01-02")).past, "a coming night is not history");

answerWith((t) => {
  if (/select \* from tables/.test(t)) return T.map((x) => ({ ...x }));
  if (/sat_table_id as tid/.test(t)) return [{ id: 8, tid: 1, sat_table_id: 1, sat_extra: "3", name: "Parti", res_time: "19:00", party_size: 4, status: "arrived", arrived_at: "x", closed_at: "y" }];
  if (/select \* from reservations where id/.test(t)) return [{ id: 8, res_date: "2026-01-02", table_id: 1, arrived_at: "x", status: "arrived" }];
  if (/select id from tables where merged_into/.test(t)) return [{ id: 3 }];
});
d = await get("date=2099-01-02");
assert.deepEqual([d.closed[0].table_id, d.closed[0].extra, Object.keys(d.busy)], [1, [3], []], "a closed guest is listed, his table is free");

const n = LOG.length;
await assign(new Request("https://x/api/assign", { method: "POST", headers: H, body: JSON.stringify({ id: 8, action: "close" }) }));
const w = LOG.slice(n).find((l) => /sat_table_id = coalesce\(table_id, sat_table_id\)/.test(String(l.q)));
assert.equal(w && w.args[0], "3", "Clôturer writes down his table and the added one");
console.log("OK history: past plan keeps every guest's tables · Clôturer writes them down");
