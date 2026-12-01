-- Вход через бота Telegram (src/tgbot.js): одноразовые заявки на вход.
-- code — параметр ссылки t.me/<бот>?start=<code>; poll_hash — SHA-256 секрета, по которому сайт ждёт подтверждения
-- (сам секрет есть только у вкладки, открывшей вход); status: wait → ok | no; tg_id, tg_name — кто подтвердил.
CREATE TABLE tg_logins (
  code TEXT PRIMARY KEY,
  poll_hash TEXT NOT NULL UNIQUE,
  link_player INTEGER,
  status TEXT NOT NULL DEFAULT 'wait',
  tg_id TEXT,
  tg_name TEXT,
  created INTEGER NOT NULL
);
