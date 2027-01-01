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

console.log("OK close: arrived guest freed -> closed · not arrived -> sans table · Clôturer closes");
