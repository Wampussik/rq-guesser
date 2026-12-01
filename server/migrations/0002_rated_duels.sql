-- Отдельный счётчик рейтинговых дуэлей: в рейтинг (/api/top) попадают только те, кто сыграл хотя бы одну.
-- Для уже сыгранных партий считаем по таблице duels.
ALTER TABLE players ADD COLUMN rated_duels INTEGER NOT NULL DEFAULT 0;
UPDATE players SET rated_duels = (SELECT COUNT(*) FROM duels d WHERE d.rated = 1 AND (d.a = players.id OR d.b = players.id));
