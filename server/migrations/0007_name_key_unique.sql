-- Уникальный индекс имён — после того как tools/backfill_names.mjs заполнил name_key у старых игроков (см. 0006).
-- NULL (автоматические имена) повторяться могут.
CREATE UNIQUE INDEX players_name_key ON players(name_key);
