/* Clôturer: a guest in the room who leaves is closed, never sent to « Sans table » · a guest not yet arrived still is */
import assert from "assert";
const { issueToken } = await import("../.tmp/_lib/auth.mjs");
const { LOG, answerWith } = await import("../.tmp/_lib/db.mjs");
const assign = (await import("../.tmp/assign.mjs")).default;
const call = async (body) => {
  const r = await assign(new Request("https://x/api/assign", { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + issueToken("reception") }, body: JSON.stringify(body) }));
  return { status: r.status, data: await r.json() };
};
const guest = (arrived) => answerWith((t) => {
  if (/select \* from reservations where id/.test(t))
    return [{ id: 1, name: "X", res_date: "2026-12-05", res_time: "20:00", table_id: 7, status: arrived ? "arrived" : "accepted", arrived_at: arrived ? "2026-12-05 19:05:00" : null }];
  return undefined;
});
const closes = (from) => LOG.slice(from).filter((l) => /closed_at = datetime\('now'\)/.test(String(l.q)));

guest(true);
let n = LOG.length;
assert.equal((await call({ id: 1, action: "free", reason: "départ" })).status, 200);
assert.equal(closes(n).length, 1, "arrived guest freed from his table is closed");
assert.ok(LOG.slice(n).some((l) => /merged_into = null, merged_for = null where merged_into/.test(String(l.q))), "his added tables are freed too");

guest(false);
n = LOG.length;
assert.equal((await call({ id: 1, action: "free", reason: "départ" })).status, 200);
assert.equal(closes(n).length, 0, "guest not arrived yet goes back to Sans table");

guest(false);
n = LOG.length;
assert.equal((await call({ id: 1, action: "close" })).status, 200);
assert.equal(closes(n).length, 1, "Clôturer always closes");

/* Annuler la clôture : his tables come back, except one taken since */
const reopen = async (busyId) => {
  answerWith((t, args) => {
    if (/select \* from reservations where id/.test(t)) return [{ id: 1, name: "X", res_date: "2099-12-05", res_time: "20:00", status: "arrived", arrived_at: "x", closed_at: "y", table_id: null, sat_table_id: 7, sat_extra: "8" }];
    if (/select date\(/.test(t)) return [{ d: "2099-12-05" }];
    if (/select \* from tables where id/.test(t)) return [{ id: args[0], code: "T" + args[0], active: 1, merged_into: null }];
    if (/select res_time, status/.test(t)) return args[0] === busyId ? [{ res_time: "23:30", status: "arrived", arrived_at: "z" }] : [];
    if (/update reservations set closed_at = null/.test(t)) return [{ id: 1, table_id: args[0] }];
  });
  n = LOG.length;
  const d = (await call({ id: 1, action: "reopen" })).data;
  return [d.reservation.table_id, d.taken, LOG.slice(n).filter((l) => /set merged_into = \?/.test(String(l.q))).length];
};
assert.deepEqual(await reopen(0), [7, [], 1], "table and joined table come back");
assert.deepEqual(await reopen(8), [7, ["T8"], 0], "a joined table taken since stays with the new guest");
assert.deepEqual(await reopen(7), [8, ["T7"], 0], "main table taken: he keeps the other one");

console.log("OK close: arrived guest freed -> closed · not arrived -> sans table · Clôturer closes");
