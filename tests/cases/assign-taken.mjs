/* a taken table: refused with the guest's name · "replace" sends them to Sans table · "swap" trades tables */
import assert from "assert";
const { issueToken } = await import("../.tmp/_lib/auth.mjs");
const { LOG, answerWith } = await import("../.tmp/_lib/db.mjs");
const assign = (await import("../.tmp/assign.mjs")).default;
const call = async (body) => {
  const r = await assign(new Request("https://x/api/assign", { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + issueToken("reception") }, body: JSON.stringify(body) }));
  return { status: r.status, data: await r.json() };
};
/* X (id 1, table 7 or none) wants table 12, held by Z (id 2) at the same time */
const setup = (xTable, otherOnOld) => answerWith((t) => {
  if (/select \* from reservations where id/.test(t)) return [{ id: 1, name: "X", res_date: "2026-12-05", res_time: "20:00", table_id: xTable }];
  if (/select \* from tables where id/.test(t)) return [{ id: 12, code: "12", active: 1 }];
  if (/where table_id = \? and res_date = \? and id != \?/.test(t)) return [{ id: 2, name: "Z", res_time: "20:30" }];
  if (/id not in/.test(t)) return otherOnOld ? [{ id: 3, res_time: "20:15" }] : [];
  if (/returning/.test(t)) return [{ id: 1, table_id: 12 }];
  return undefined;
});
const moves = () => LOG.filter((l) => /update reservations set table_id = \? , updated_at|update reservations set table_id = \?, updated_at/.test(String(l.q).replace(/\s+/g, " ")));

setup(null);
let r = await call({ id: 1, table_id: 12 });
assert.equal(r.status, 409); assert.equal(r.data.code, "taken"); assert.equal(r.data.taken_by.name, "Z");

let n = moves().length;
r = await call({ id: 1, table_id: 12, mode: "replace" });
assert.equal(r.status, 200);
let m = moves().slice(n); assert.deepEqual(m[0].args, [null, 2], "Z goes to Sans table");

setup(7);
n = moves().length;
r = await call({ id: 1, table_id: 12, mode: "swap" });
assert.equal(r.status, 200, JSON.stringify(r.data));
m = moves().slice(n); assert.deepEqual(m[0].args, [7, 2], "Z takes X's old table 7");

setup(null); n = moves().length;
r = await call({ id: 1, table_id: 12, mode: "swap" });
assert.equal(r.status, 200); assert.deepEqual(moves().slice(n)[0].args, [null, 2], "no old table: swap = replace");

setup(7, true); n = moves().length;
r = await call({ id: 1, table_id: 12, mode: "swap" });
assert.equal(r.status, 409, "old table taken at Z's time: no swap"); assert.equal(moves().length, n, "nothing moved");
setup(7); n = LOG.length;
r = await call({ id: 1, table_id: 12, mode: "back" });
assert.equal(r.status, 200, JSON.stringify(r.data));
const back = LOG.slice(n).find((l) => /status = 'accepted', arrived_at = null/.test(String(l.q).replace(/\s+/g, " ")));
assert.ok(back, "Z goes back to the reservations, not arrived"); assert.deepEqual(back.args, [2]);
setup(7); n = LOG.length;
r = await call({ id: 1, action: "back" });
assert.equal(r.status, 200, JSON.stringify(r.data));
const back2 = LOG.slice(n).find((l) => /status = 'accepted', arrived_at = null/.test(String(l.q).replace(/\s+/g, " ")));
assert.ok(back2 && back2.args[0] === 1, "plan: the guest on the table goes back to the reservations");
assert.ok(!/table_id = null/.test(String(back2.q)), "plan: going back keeps the table");
answerWith(null);
console.log("OK taken table: named · replace -> sans table · swap trades tables · swap refused if old table busy · back -> not arrived");
