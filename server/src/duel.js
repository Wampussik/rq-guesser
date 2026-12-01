// Комната дуэли — Durable Object на каждую комнату (имя = код приглашения).
//
// Сервер ведёт всю партию: выбирает раунды, держит общий таймер, принимает догадки, считает очки и решает,
// кто выиграл. Клиенты только показывают состояние, которое комната рассылает после каждого изменения
// ({ t: 'state', ... } — полный снимок, поэтому переподключение или перезагрузка страницы ничего не ломают).
//
// Фазы: lobby → (load → play → reveal) × раунды → end.
//  - load: оба грузят локацию и шлют loaded; кто не успел за LOAD_MAX — раунд начинается без него;
//  - play: таймер settings.time секунд; как только один ответил, второму остаётся не больше AFTER_FIRST;
//  - reveal: результаты раунда; дальше — когда оба нажали «Дальше» или через REVEAL_MAX;
//  - end: итог, запись в D1, изменение рейтинга (Эло, только если оба не гости). «Реванш» от обоих — новая партия.
// Отметка, поставленная, но не отправленная к концу таймера, отправляется клиентом сама (как в GeoGuessr).
//
// WebSocket Hibernation: пока игроки думают, объект может выгружаться из памяти, поэтому состояние лежит
// в хранилище объекта (ctx.storage) и читается заново после пробуждения; таймеры — через alarm.

import { DurableObject } from 'cloudflare:workers';
import { poolFor, pickRounds, judge, cleanGuess, cleanSettings, elo, flagged } from './game.js';
import { now, veil } from './util.js';

const LOAD_MAX = 120_000, AFTER_FIRST = 15_000, REVEAL_MAX = 25_000, GRACE = 1500, IDLE = 2 * 3600_000;
const PAIR_DAY = 3;   // рейтинговых дуэлей одной пары за сутки (record)

export class DuelRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.S = (await ctx.storage.get('room')) || null; });
  }

  // когда сработать будильнику: в play — с запасом GRACE, чтобы успела дойти отметка, досланная клиентом по таймеру
  due() { const S = this.S; return S.deadline ? S.deadline + (S.phase === 'play' ? GRACE : 0) : 0; }
  async save(touch = true) { if (touch) this.S.touched = now(); await this.ctx.storage.put('room', this.S); await this.ctx.storage.setAlarm(this.due() || now() + IDLE); }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/init') {
      if (this.S) return new Response('exists', { status: 409 });
      const b = await req.json();
      this.S = { code: b.code, created: now(), host: b.player.id, settings: cleanSettings(b.settings), players: [b.player],
        phase: 'lobby', rounds: [], i: 0, loaded: {}, guesses: {}, next: {}, rematch: {}, results: [], totals: {}, deadline: 0, winner: null, rating: null };
      await this.save();
      return new Response('ok');
    }
    if (url.pathname === '/info') return Response.json(this.S ? { phase: this.S.phase, players: this.S.players.map(p => p.name), settings: this.S.settings } : null);
    if (url.pathname === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('нужен WebSocket', { status: 426 });
      const pl = JSON.parse(req.headers.get('X-Player'));
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [String(pl.id)]);
      server.serializeAttachment({ pid: pl.id });
      if (!this.S) { server.send(JSON.stringify({ t: 'error', code: 'gone', msg: 'Комната не найдена или уже закрыта' })); server.close(4404, 'gone'); return new Response(null, { status: 101, webSocket: client }); }
      // вторая вкладка того же игрока вытесняет первую
      for (const ws of this.ctx.getWebSockets(String(pl.id))) if (ws !== server) { try { ws.send(JSON.stringify({ t: 'error', code: 'replaced', msg: 'Игра открыта в другой вкладке' })); ws.close(4409, 'replaced'); } catch { } }
      const S = this.S, mine = S.players.find(p => p.id === pl.id);
      if (mine) Object.assign(mine, { name: pl.name, guest: pl.guest, rating: pl.rating });
      else if (S.phase === 'lobby' && S.players.length < 2) { S.players.push(pl); if (!S.players.some(p => p.id === S.host)) S.host = S.players[0].id; }
      else { server.send(JSON.stringify({ t: 'error', code: 'full', msg: 'В этой дуэли уже двое игроков' })); server.close(4403, 'full'); return new Response(null, { status: 101, webSocket: client }); }
      await this.save();
      this.broadcast();
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('нет такого адреса', { status: 404 });
  }

  async webSocketMessage(ws, raw) {
    const S = this.S; if (!S) return;
    const { pid } = ws.deserializeAttachment() || {};
    if (!S.players.some(p => p.id === pid)) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    const t = now(), host = pid === S.host, all = o => S.players.every(p => o[p.id]);
    switch (m.t) {
      case 'ping': ws.send(JSON.stringify({ t: 'pong', now: t })); return;
      case 'settings':
        if (!host || S.phase !== 'lobby') return;
        S.settings = cleanSettings({ ...S.settings, ...m.settings });
        break;
      case 'start':
        if (!host || S.phase !== 'lobby' || S.players.length < 2) return;
        if (!this.begin()) { ws.send(JSON.stringify({ t: 'error', code: 'empty', msg: 'Под эти настройки не подходит ни одна локация' })); return; }
        break;
      case 'leave':
        if (S.phase !== 'lobby') return;
        S.players = S.players.filter(p => p.id !== pid);
        if (host) S.host = S.players[0]?.id ?? null;
        try { ws.close(1000, 'left'); } catch { }
        break;
      case 'loaded':
        if (S.phase !== 'load' || m.i !== S.i) return;
        S.loaded[pid] = true;
        if (all(S.loaded)) this.toPlay();
        break;
      case 'guess': {
        if (S.phase !== 'play' || m.i !== S.i || S.guesses[pid] || t > S.deadline + GRACE) return;
        const g = cleanGuess(m.guess); if (!g) return;
        S.guesses[pid] = g; (S.ms ||= {})[pid] = t - (S.started || t);
        if (all(S.guesses)) this.toReveal();
        else S.deadline = Math.min(S.deadline, t + AFTER_FIRST);
        break;
      }
      case 'next':
        if (S.phase !== 'reveal' || m.i !== S.i) return;
        S.next[pid] = true;
        if (all(S.next)) await this.afterReveal();
        break;
      case 'rematch':
        if (S.phase !== 'end' || S.players.length < 2) return;
        S.rematch[pid] = true;
        if (all(S.rematch)) this.begin();
        break;
      default: return;
    }
    await this.save();
    this.broadcast();
  }

  async webSocketClose(ws) { try { ws.close(); } catch { } this.broadcast(ws); }
  async webSocketError(ws) { this.broadcast(ws); }

  async alarm() {
    const S = this.S; if (!S) return;
    const t = now();
    if (S.phase === 'lobby' || S.phase === 'end') {
      // комната без игроков долго — удалить
      if (!this.ctx.getWebSockets().length && t - (S.touched || S.created) > IDLE) { await this.ctx.storage.deleteAll(); this.S = null; return; }
      S.deadline = 0;
    } else if (t + 50 < this.due()) { await this.ctx.storage.setAlarm(this.due()); return; }
    else if (S.phase === 'load') this.toPlay();
    else if (S.phase === 'play') this.toReveal();
    else if (S.phase === 'reveal') await this.afterReveal();
    await this.save(false);
    this.broadcast();
  }

  // ---------- переходы ----------
  begin() {
    const S = this.S, pool = poolFor(S.settings);
    if (!pool.length) return false;
    Object.assign(S, { rounds: pickRounds(pool, S.settings.rounds, Math.random), i: 0, results: [], winner: null, rating: null, review: false, unrated: null, rematch: {},
      totals: Object.fromEntries(S.players.map(p => [p.id, 0])) });
    this.toLoad();
    return true;
  }
  toLoad() { Object.assign(this.S, { phase: 'load', loaded: {}, guesses: {}, next: {}, deadline: now() + LOAD_MAX }); }
  toPlay() { Object.assign(this.S, { phase: 'play', guesses: {}, ms: {}, deadline: now() + this.S.settings.time * 1000, started: now() }); }
  toReveal() {
    const S = this.S, rd = S.rounds[S.i], by = {};
    for (const p of S.players) {
      const g = S.guesses[p.id] || null, r = judge(rd, g);
      by[p.id] = { guess: g, pts: r.pts, d: r.d, ms: g ? S.ms?.[p.id] ?? null : null };
      S.totals[p.id] = (S.totals[p.id] || 0) + r.pts;
    }
    S.results.push({ loc: rd.loc, spot: rd.spot, by });
    Object.assign(S, { phase: 'reveal', next: {}, deadline: now() + REVEAL_MAX });
  }
  async afterReveal() {
    const S = this.S;
    if (S.i + 1 < S.rounds.length) { S.i++; this.toLoad(); return; }
    Object.assign(S, { phase: 'end', deadline: 0 });
    const [a, b] = S.players, ta = S.totals[a.id] || 0, tb = b ? S.totals[b.id] || 0 : 0;
    S.winner = !b ? a.id : ta > tb ? a.id : tb > ta ? b.id : 0;
    if (b) await this.record(a, b, ta, tb).catch(e => console.error('запись дуэли', e));
  }
  // итог в D1; рейтинг меняется, только если оба — постоянные игроки.
  // Если у кого-то из двоих ответы похожи на списанные (game.js, flagged), рейтинговая дуэль уходит на проверку:
  // счёт и победа записываются, а рейтинг — только когда её засчитают в /api/admin.
  // Одна и та же пара за сутки играет не больше PAIR_DAY рейтинговых дуэлей, дальше — без рейтинга: иначе рейтинг
  // накручивается вторым своим аккаунтом, который раз за разом сливает партии (такой «проигрыш» проверка не ловит).
  async record(a, b, ta, tb) {
    const S = this.S, db = this.env.DB;
    const [pa, pb] = await Promise.all([a, b].map(p => db.prepare('SELECT id, rating, guest FROM players WHERE id = ?').bind(p.id).first()));
    if (!pa || !pb) return;
    const both = !pa.guest && !pb.guest;
    const pair = both && await db.prepare(`SELECT COUNT(*) AS n FROM duels WHERE rated = 1 AND finished > ? AND ((a = ? AND b = ?) OR (a = ? AND b = ?))`)
      .bind(now() - 86400_000, a.id, b.id, b.id, a.id).first();
    if (pair && pair.n >= PAIR_DAY) S.unrated = 'pair';
    const rated = both && !S.unrated, sa = ta > tb ? 1 : ta < tb ? 0 : 0.5;
    const review = rated && [a, b].some(p => flagged(S.results.map(r => r.by[p.id]).filter(Boolean)));
    const [ra, rb] = rated ? elo(pa.rating, pb.rating, sa) : [pa.rating, pb.rating];
    if (review) S.review = true;
    else if (rated) S.rating = { [a.id]: { before: pa.rating, after: ra }, [b.id]: { before: pb.rating, after: rb } };
    const apply = rated && !review;
    // рейтинг меняется на разницу, а не записывается целиком: иначе две дуэли одного игрока, закончившиеся
    // одновременно в разных комнатах, затрут изменение друг друга
    const upd = (id, delta, win) => db.prepare('UPDATE players SET rating = rating + ?, duels = duels + 1, rated_duels = rated_duels + ?, wins = wins + ? WHERE id = ?')
      .bind(apply ? delta : 0, apply ? 1 : 0, win ? 1 : 0, id);
    await db.batch([
      upd(a.id, ra - pa.rating, S.winner === a.id), upd(b.id, rb - pb.rating, S.winner === b.id),
      db.prepare(`INSERT INTO duels (code, a, b, score_a, score_b, winner, rated, settings, log, finished, ra_before, rb_before, ra_after, rb_after, review)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(S.code, a.id, b.id, ta, tb, S.winner || null, rated ? 1 : 0,
        JSON.stringify(S.settings), JSON.stringify(S.results), now(), pa.rating, pb.rating, ra, rb, review ? 'pending' : null),
    ]);
  }

  // ---------- рассылка ----------
  // снимок для игрока: точка текущего раунда — под вуалью (util.js, veil; по ней ставится камера),
  // чужая догадка и время ответов — только после раунда
  view(pid, online) {
    const S = this.S, live = ['load', 'play', 'reveal'].includes(S.phase), rd = live ? S.rounds[S.i] : null;
    return {
      t: 'state', now: now(), me: pid, code: S.code, host: S.host, phase: S.phase, settings: S.settings,
      ids: poolFor(S.settings).map(l => l.id),
      players: S.players.map(p => ({ id: p.id, name: p.name, guest: !!p.guest, rating: p.rating, online: online.has(p.id),
        total: S.totals[p.id] || 0, loaded: !!S.loaded[p.id], guessed: !!S.guesses[p.id], next: !!S.next[p.id], rematch: !!S.rematch[p.id] })),
      i: S.i, of: S.rounds.length || S.settings.rounds,
      round: rd && { v: veil({ loc: rd.loc, spot: rd.spot }) }, deadline: S.deadline,
      mine: S.phase === 'play' ? S.guesses[pid] || null : null,
      results: S.results, winner: S.winner, rating: S.rating, review: !!S.review, unrated: S.unrated || null,
    };
  }
  broadcast(skip) {
    if (!this.S) return;
    const socks = this.ctx.getWebSockets().filter(ws => ws !== skip && ws.readyState === 1);
    const online = new Set(socks.map(ws => ws.deserializeAttachment()?.pid));
    for (const ws of socks) { try { ws.send(JSON.stringify(this.view(ws.deserializeAttachment()?.pid, online))); } catch { } }
  }
}
