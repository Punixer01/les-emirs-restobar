/* « Qui est venu ? » après le service, et l'alerte « doublon » */
import assert from "assert";
const { issueToken } = await import("../.tmp/_lib/auth.mjs");
const { LOG, answerWith } = await import("../.tmp/_lib/db.mjs");
const { sameGuest } = await import("../.tmp/_lib/util.mjs");
const book = (await import("../.tmp/reservations.mjs")).default;
const assign = (await import("../.tmp/assign.mjs")).default;
const H = { "content-type": "application/json", authorization: "Bearer " + issueToken("owner") };
const post = async (fn, body, h = H) => { const r = await fn(new Request("https://x/api/x", { method: "POST", headers: h, body: JSON.stringify(body) })); return [r.status, await r.json()]; };

assert.ok(sameGuest({ phone: "+216 20 000 001" }, { phone: "20000001" }), "same number, typed two ways");
assert.ok(sameGuest({ name: "Élodie  Test" }, { name: "test elodie" }), "same full name");
assert.ok(!sameGuest({ name: "Sami" }, { name: "Sami" }), "a first name alone proves nothing");
assert.ok(!sameGuest({ name: "A B", phone: "" }, { name: "C D", phone: "" }), "two empty numbers are not the same guest");

const there = { id: 5, name: "Élodie Test", phone: "", res_date: "2099-01-05", res_time: "19:30", party_size: 5, status: "accepted", table_code: "34" };
answerWith((t) => {
  if (/t\.code as table_code from reservations r left join tables t/.test(t)) return [there];
  if (/^select r\.\*/.test(t)) return [{ ...there, id: 6, table_id: null }, { ...there, id: 7, name: "Autre Client" }];
});
const neu = { name: "Elodie Test", date: "2099-01-05", time: "20:00", party: 2, seating: "inside" };
const inserts = () => LOG.filter((l) => /insert into reservations/.test(l.q)).length;
let n = inserts(), [st, d] = await post(book, neu);
assert.deepEqual([st, d.code, d.existing[0].table, inserts() - n], [409, "duplicate", "34", 0], "the staff are warned, nothing is saved");
[st] = await post(book, { ...neu, force: true });
assert.deepEqual([st, inserts() - n], [200, 1], "« Ajouter quand même » saves it");
n = inserts();
[st, d] = await post(book, { ...neu, phone: "20000001", email: "a@b.co" }, { "content-type": "application/json" });
assert.deepEqual([st, d.code, inserts() - n], [200, undefined, 1], "the public site never reveals another booking");
const rows = (await (await book(new Request("https://x/api/reservations?date=2099-01-05", { headers: H }))).json()).reservations;
assert.deepEqual(rows.map((r) => (r.dups || []).map((x) => x.id)), [[5], []], "only the double is flagged");

answerWith((t) => {
  if (/select \* from reservations where id/.test(t)) return [{ id: 1, client_id: 3, res_date: "2026-01-02", res_time: "20:00", status: "expired", arrived_at: null }];
  if (/update reservations/.test(t)) return [{ id: 1, arrived_at: "2026-01-02 19:00:00" }];
});
const from = LOG.length;
[st] = await post(assign, { id: 1, action: "arrived", after: true });
const q = LOG.slice(from).map((l) => l.q).join("\n");
assert.equal(st, 200);
assert.ok(/late_minutes = null/.test(q) && /bookings_completed \+ 1/.test(q), "came: counted, never a false lateness");
console.log("OK unanswered: « Venu » après coup sans faux retard · doublon signalé au personnel, jamais au public");
