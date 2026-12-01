-- Игроки, входы, сессии, задание дня, дуэли. Время — миллисекунды Unix.

CREATE TABLE players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  guest INTEGER NOT NULL DEFAULT 0,        -- 1: гость (без привязанного входа), в таблицы не попадает
  rating INTEGER NOT NULL DEFAULT 1000,    -- Эло по дуэлям
  duels INTEGER NOT NULL DEFAULT 0,        -- рейтинговых и нерейтинговых
  wins INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);

-- способы входа профиля: telegram / vk / dev (тестовый вход по нику)
CREATE TABLE identities (
  provider TEXT NOT NULL,
  sub TEXT NOT NULL,                       -- ID у провайдера
  player_id INTEGER NOT NULL REFERENCES players(id),
  name TEXT,
  created INTEGER NOT NULL,
  PRIMARY KEY (provider, sub)
);
CREATE INDEX identities_player ON identities(player_id);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,             -- SHA-256 токена, сам токен не хранится
  player_id INTEGER NOT NULL REFERENCES players(id),
  created INTEGER NOT NULL
);
CREATE INDEX sessions_player ON sessions(player_id);

-- VK ID: state и code_verifier на время входа (10 минут)
CREATE TABLE oauth_states (
  state TEXT PRIMARY KEY,
  verifier TEXT NOT NULL,
  return_to TEXT NOT NULL,
  link_player INTEGER,
  created INTEGER NOT NULL
);

CREATE TABLE daily_runs (
  date TEXT NOT NULL,                      -- YYYY-MM-DD по Москве
  player_id INTEGER NOT NULL REFERENCES players(id),
  round INTEGER NOT NULL,                  -- номер следующего раунда
  total INTEGER NOT NULL,
  log TEXT NOT NULL,                       -- JSON: [{loc, spot, guess, pts, d}]
  started INTEGER NOT NULL,
  finished INTEGER,
  PRIMARY KEY (date, player_id)
);
CREATE INDEX daily_board ON daily_runs(date, total DESC);

CREATE TABLE duels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  a INTEGER NOT NULL, b INTEGER NOT NULL,
  score_a INTEGER NOT NULL, score_b INTEGER NOT NULL,
  winner INTEGER,                          -- NULL: ничья
  rated INTEGER NOT NULL,
  settings TEXT NOT NULL, log TEXT NOT NULL,
  finished INTEGER NOT NULL,
  ra_before INTEGER, rb_before INTEGER, ra_after INTEGER, rb_after INTEGER
);
CREATE INDEX duels_a ON duels(a);
CREATE INDEX duels_b ON duels(b);
