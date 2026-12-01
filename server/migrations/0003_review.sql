-- Проверка на списывание (game.js, suspicious):
--  round_at — когда выдан текущий раунд задания дня (по нему считается время ответа);
--  review   — NULL: обычная партия; 'pending': на проверке (не в таблице, рейтинг не начислен);
--             'ok': проверена и засчитана; 'annulled': аннулирована.
ALTER TABLE daily_runs ADD COLUMN round_at INTEGER;
ALTER TABLE daily_runs ADD COLUMN review TEXT;
ALTER TABLE duels ADD COLUMN review TEXT;
