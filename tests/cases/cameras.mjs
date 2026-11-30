/* the SalleVue camera box: reads the floor plan and today's bookings without the guest, nothing else */
import assert from "assert";
const { issueToken, codeToRole, verifyToken } = await import("../.tmp/_lib/auth.mjs");
const { answerWith, LOG } = await import("../.tmp/_lib/db.mjs");
const route = async (name) => (await import("../.tmp/" + name + ".mjs")).default;
const call = async (name, role, method, qs, body) => {
  const h = { "content-type": "application/json" };
  if (role) h.authorization = "Bearer " + issueToken(role);
  return (await route(name))(new Request("https://x/api/" + name + (qs || ""), { method, headers: h, body: method === "GET" ? undefined : JSON.stringify(body || {}) }));
};
const refused = (s) => s === 401 || s === 403;

answerWith((q) => {
  if (q.startsWith("select * from tables")) return [
    { id: 7, code: "21", zone: "terrace", seats: 4, x: 40, y: 50, active: 1, merged_into: null, note: "près du pilier", blocked: 1, blocked_note: "anniversaire" },
    { id: 9, code: "22", zone: "terrace", seats: 2, x: 45, y: 50, active: 1, merged_into: 7, note: null, blocked: 0, blocked_note: null },
  ];
  if (q.includes("from reservations")) return [{ id: 3, table_id: 7, name: "Invité", phone: "+21600000000", email: "invite@example.com", note: "allergie", res_time: "20:00", party_size: 6, status: "accepted", waiting: 0, source: "web" }];
});

/* the plan without notes, and today's bookings without the guest, even when a date is asked */
let r = await call("tables", "camera", "GET", "?date=2026-11-29&time=20:00");
assert.equal(r.status, 200);
let d = await r.json();
assert.equal(d.tables.length, 2);
assert.deepEqual(d.busy, {}, "camera gets no busy map (it holds names and phones)");
assert.ok(d.tables.every((t) => !("note" in t) && !("blocked_note" in t)), "camera sees no table note");
assert.deepEqual(d.tables[0].merged_with, ["22"], "joined tables are in the plan");
assert.equal(d.day, new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10), "the business day, changing at 4am");
assert.deepEqual(d.bookings, [{ id: 3, table_id: 7, time: "20:00", party: 6, waiting: false }], "table, time, party size, waiting only");
assert.ok(!/Invité|21600000000|invite@|allergie/.test(JSON.stringify(d)), "no guest data reaches the box");
const asked = LOG.filter((l) => l.q.includes("from reservations")).pop();
assert.ok(asked.args.includes(d.day) && !asked.args.includes("2026-11-29"), "today only, whatever date is asked");
/* the same call by staff still shows who holds the table (checks the stub above) */
d = await (await call("tables", "owner", "GET", "?date=2026-11-29&time=20:00")).json();
assert.equal(d.busy[7].name, "Invité");

/* never a change, never anything else */
assert.ok(refused((await call("tables", "camera", "POST", "", { code: "99" })).status), "camera cannot add a table");
assert.ok(refused((await call("tables", "camera", "POST", "", { tables: [{ id: 7, x: 1, y: 1 }] })).status), "camera cannot move tables");
assert.ok(refused((await call("tables", "camera", "DELETE", "?id=7")).status), "camera cannot delete a table");
for (const name of ["reservations", "clients", "debts", "stats", "waitlist", "history", "messages", "emails"])
  assert.ok(refused((await call(name, "camera", "GET")).status), `camera must not read ${name}`);
answerWith(null);

/* its code is the CAMERA_CODE secret only, and its login lasts a day */
delete process.env.CAMERA_CODE;
assert.equal(await codeToRole("cam-code-123456"), null, "no secret, no camera login");
process.env.CAMERA_CODE = "cam-code-123456";
assert.equal(await codeToRole("cam-code-123456"), "camera");
r = await (await route("auth"))(new Request("https://x/api/auth", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "cam-code-123456" }) }));
d = await r.json();
assert.equal(d.role, "camera");
const left = verifyToken(d.token).exp - Date.now();
assert.ok(left > 23 * 3600e3 && left <= 24 * 3600e3, "camera login lasts one day");
delete process.env.CAMERA_CODE;
console.log("OK cameras: plan (no notes) + today's bookings without the guest · no writes · CAMERA_CODE only · 1-day login");
