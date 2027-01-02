-- Plan de salle des jours passés : la table donnée à chaque client est gardée (2027-01)
alter table reservations add column sat_table_id integer;
alter table reservations add column sat_extra text;
