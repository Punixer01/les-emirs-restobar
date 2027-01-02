import { sql } from "./db.mjs";

/* A booking that leaves its table (freed, moved, cancelled, refused, no-show)
   gives its joined tables back: 40 +41 is 40 and 41 again. Only that night's
   joins, and not while another booking of the same night still holds the
   joined table. `r` is the booking as it was, with the table it leaves.
   Returns the ids of the tables given back, for the « Annuler » of a mis-tap. */
export async function splitTables(r) {
  if (!r.table_id) return [];
  const back = await sql`update tables set merged_into = null, merged_for = null where merged_into = ${r.table_id}
              and (merged_for = ${r.res_date} or (merged_for is null and ${r.res_date} = date('now','-3 hours')))
              and not exists (select 1 from reservations where table_id = ${r.table_id} and res_date = ${r.res_date}
                              and id != ${r.id} and status in ('accepted','arrived','seated','expired')) returning id`;
  return back.map((t) => t.id);
}
