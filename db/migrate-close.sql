-- Clôturer (client parti) + tables jointes à l'avance (2027-01)
alter table reservations add column closed_at text;
alter table tables add column merged_for text;
