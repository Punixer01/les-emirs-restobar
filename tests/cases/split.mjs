/* joined tables (40 +41) come apart when the booking is cancelled, refused or a no-show · never otherwise */
import assert from "assert";
const { issueToken } = await import("../.tmp/_lib/auth.mjs");
const { LOG, answerWith } = await import("../.tmp/_lib/db.mjs");
const status = (await import("../.tmp/reservation-status.mjs")).default;
const row = (s) => ({ id: 1, name: "X", res_date: "2099-12-05", res_time: "20:00", party_size: 8, table_id: 40, status: s });
const splits = async (s) => {
  answerWith((t) => /reservations/.test(t) && /(returning|select)/.test(t) ? [row(s)] : undefined);
  const n = LOG.length;
  const r = await status(new Request("https://x/api/reservation-status", { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + issueToken("reception") }, body: JSON.stringify({ id: 1, status: s, notify: "none" }) }));
  assert.equal(r.status, 200);
  return LOG.slice(n).filter((l) => /merged_into = null, merged_for = null where merged_into/.test(l.q) && l.args[0] === 40).length;
};
for (const s of ["cancelled", "declined", "no_show"]) assert.equal(await splits(s), 1, s + " separates the tables");
for (const s of ["accepted", "arrived"]) assert.equal(await splits(s), 0, s + " keeps them joined");
answerWith(null);
console.log("OK split: cancelled / refused / no-show -> joined tables separated · accepted, arrived keep them");
