// Harbor Favorite Basket — prediction-market paper bot for
// make.fun predicted-predictions-week-01 on predicted.gg.
//
// Strategy (MPPM gamma=10 rewards steady, low-swing returns):
//  - Buy near-certain binary contracts priced 0.93..0.99 with tight spreads,
//    in small slices (<=1.5% of equity each, <=21% gross), diversified across
//    markets/themes so one upset cannot sink the week.
//  - Exit a position if its mark falls 0.07 below entry or under 0.80
//    (thesis broken), or take profit at >=0.995.
//  - Every order tagged mf1.<commit8>.<n>; seq persisted before posting.
//  - Paper trading only: predicted.gg agent account, no real funds.
//
// Env: CT_API_KEY, RACE_COMMIT8 (8 hex of submitted commit),
//      PREDICTED_API_URL (default https://api.predicted.gg),
//      POLL_INTERVAL_SEC (default 900), DRY_RUN=1, ONCE=1,
//      BOT_STATE_FILE (default bot-state.json), MAX_GROSS_FRAC (default 0.40)

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CFG_DEFAULTS = {
  minPrice: 0.93, maxPrice: 0.99, maxSpread: 0.02,
  sliceFrac: 0.015, maxGrossFrac: 0.21, maxPositions: 14,
  stopDrop: 0.07, stopFloor: 0.80, takeProfit: 0.995,
  minFillsTarget: 12,
};

export function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

// Defensive instrument parsing: field names vary by venue payload.
export function parseInstrument(raw) {
  const symbol = String(raw.symbol ?? raw.ticker ?? raw.id ?? '');
  if (!symbol) return null;
  const bid = num(raw.bid ?? raw.best_bid ?? raw.bid_price);
  const ask = num(raw.ask ?? raw.best_ask ?? raw.ask_price);
  const mark = num(raw.mark_price ?? raw.mark ?? raw.last_price ?? raw.last ?? raw.price);
  const price = ask ?? mark ?? bid;
  if (price == null || price <= 0 || price >= 1) return null;
  const spread = bid != null && ask != null ? ask - bid : null;
  const theme = symbol.split(/[-_.]/)[0].toUpperCase();
  return { symbol, bid, ask, mark: mark ?? price, price, spread, theme,
           eventId: raw.event_id ?? symbol, volume: raw.volume ?? 0,
           resolvesAt: raw.resolution_time ?? raw.resolves_at ?? raw.end_time ?? null };
}

export function themeOf(symbol) {
  for (const key of ['CUBA', 'BITCOIN', 'IRAN', 'TAIWAN', 'UKRAINE', 'RUSSIA']) {
    if (symbol.includes(key)) return key;
  }
  return symbol.split(/[-_.]/)[0].toUpperCase();
}

export function selectCandidates(instruments, heldSymbols, cfg = CFG_DEFAULTS) {
  const heldThemes = new Map();
  const heldEvents = new Set();
  for (const s of heldSymbols) {
    const t = themeOf(s);
    heldThemes.set(t, (heldThemes.get(t) ?? 0) + 1);
  }
  return instruments
    .filter((i) => i && !heldSymbols.has(i.symbol))
    .filter((i) => i.price >= cfg.minPrice && i.price <= cfg.maxPrice)
    .filter((i) => i.spread == null || i.spread <= cfg.maxSpread)
    // Liquid first; one contract per event and at most two per obvious theme,
    // so a single geopolitical/crypto shock cannot hit the whole basket.
    .sort((a, b) => (b.volume - a.volume) || (b.price - a.price))
    .filter((i) => {
      const event = i.eventId ?? i.symbol;
      if (heldEvents.has(event)) return false;
      const t = themeOf(i.symbol);
      const n = heldThemes.get(t) ?? 0;
      if (n >= 2) return false;
      heldEvents.add(event);
      heldThemes.set(t, n + 1);
      return true;
    });
}

// Pure planner: given equity, positions [{symbol,qty,mark,entry}], candidates,
// returns orders [{side,symbol,notional|qty,reason}].
export function planOrders({ equity, positions, candidates, cfg = CFG_DEFAULTS, fillsSeen = 0 }) {
  const orders = [];
  let gross = positions.reduce((a, p) => a + Math.abs(p.qty) * (p.mark ?? 0), 0);
  for (const p of positions) {
    if (p.qty <= 0 || p.mark == null) continue;
    const entry = p.entry ?? p.mark;
    if (p.mark >= cfg.takeProfit) orders.push({ side: 'sell', symbol: p.symbol, qty: p.qty, reason: 'take-profit' });
    else if (p.mark <= cfg.stopFloor || p.mark <= entry - cfg.stopDrop) {
      orders.push({ side: 'sell', symbol: p.symbol, qty: p.qty, reason: 'stop' });
    }
  }
  const held = new Set(positions.filter((p) => p.qty > 0).map((p) => p.symbol));
  const room = Math.max(0, cfg.maxGrossFrac * equity - gross);
  const slice = cfg.sliceFrac * equity;
  let slots = Math.min(cfg.maxPositions - held.size, Math.floor(room / slice));
  // Fill-gate urgency: if fills are short, allow smaller slices to reach >=10.
  const urgent = fillsSeen < cfg.minFillsTarget;
  for (const c of candidates) {
    if (slots <= 0) break;
    const notional = urgent ? Math.min(slice, Math.max(equity * 0.01, slice / 2)) : slice;
    if (notional < 1) break;
    orders.push({ side: 'buy', symbol: c.symbol, notional, price: c.price, reason: 'favorite' });
    slots -= 1;
  }
  // Fill gate: if the liquid favorite list is short, top up held favorites in
  // half-slices on later ticks instead of reaching for illiquid contracts.
  if (urgent && orders.filter((o) => o.side === 'buy').length + fillsSeen < cfg.minFillsTarget) {
    let roomLeft = room - orders.filter((o) => o.side === 'buy')
      .reduce((a, o) => a + o.notional, 0);
    const heldSorted = positions
      .filter((p) => p.qty > 0 && p.mark >= cfg.minPrice && p.mark <= cfg.maxPrice)
      .sort((a, b) => b.mark - a.mark);
    for (const p of heldSorted) {
      if (roomLeft < equity * 0.005) break;
      if (orders.filter((o) => o.side === 'buy').length + fillsSeen >= cfg.minFillsTarget) break;
      const notional = Math.min(slice / 2, roomLeft);
      orders.push({ side: 'buy', symbol: p.symbol, notional, price: p.mark, reason: 'top-up' });
      roomLeft -= notional;
    }
  }
  return orders;
}

export function mppm(dailyReturns, gamma = 10) {
  if (!dailyReturns.length) return 0;
  const mean = dailyReturns.reduce((a, r) => a + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  return (365 / (1 - gamma)) * Math.log(mean);
}

// ---------- IO ----------
function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}
async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json',
               authorization: `Bearer ${apiKey}` },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}
function loadState(file) {
  if (existsSync(file)) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { /* fresh */ } }
  return { seq: 0, ordersPlaced: 0, fillsSeen: 0, entries: {}, tokens: {}, tokenMeta: {}, nextLookup: 0 };
}
function saveState(file, state) { writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8'); }


async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// predicted.gg sends no prices. Map its symbols to Polymarket tokens the
// same deterministic way the official starter does, then read public books.
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

async function findContracts(wanted, state) {
  const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < 500 && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) {
          found.set(symbol, { token: tokens[i], volume: Number(m.volume24hr) || 0, endsAt: m.endDate });
        }
      }
    }
    if (markets.length < 100) break;
  }
  state.tokens = { ...(state.tokens ?? {}), ...Object.fromEntries([...found].map(([k, v]) => [k, v.token])) };
  state.tokenMeta = { ...(state.tokenMeta ?? {}), ...Object.fromEntries(found) };
  state.nextLookup = Date.now() + 6 * 3600 * 1000;
  return found;
}

async function fetchBooks(tokens) {
  const books = new Map();
  if (!tokens.length) return books;
  const docs = await fetchJson('https://clob.polymarket.com/books', {
    method: 'POST', body: JSON.stringify(tokens.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs) {
    const bid = Math.max(...(doc.bids ?? []).map((l) => Number(l.price)));
    const ask = Math.min(...(doc.asks ?? []).map((l) => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask)) books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 });
  }
  return books;
}

async function listInstruments(cfg) {
  const items = [];
  let cursor = '';
  do {
    const page = await apiJson(cfg.baseUrl, cfg.apiKey,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    items.push(...(page.items ?? []));
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return items.filter((i) => i.tradable && !i.close_only);
}

async function tick(cfg, state) {
  const [account, posList, listed] = await Promise.all([
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
    listInstruments(cfg),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');
  const wanted = new Set(listed.map((i) => i.symbol));
  const unknown = [...wanted].filter((s) => !state.tokens?.[s]);
  if (unknown.length && Date.now() >= (state.nextLookup ?? 0)) {
    await findContracts(wanted, state);
    saveState(cfg.stateFile, state);
  }
  const known = listed.filter((i) => state.tokens?.[i.symbol]);
  const books = await fetchBooks(known.map((i) => state.tokens[i.symbol]));
  const instruments = known.map((i) => {
    const book = books.get(state.tokens[i.symbol]);
    if (!book) return null;
    const meta = state.tokenMeta?.[i.symbol] ?? {};
    return parseInstrument({ ...i, bid: book.bid, ask: book.ask, mark_price: book.mid,
      volume: meta.volume ?? 0, resolution_time: meta.endsAt ?? null });
  }).filter(Boolean);
  const markBySymbol = new Map(instruments.map((i) => [i.symbol, i.mark]));
  const positions = (posList.items ?? posList.positions ?? []).map((p) => ({
    symbol: String(p.symbol), qty: Number(p.qty ?? 0),
    mark: markBySymbol.get(String(p.symbol)) ??
      (p.mark_price != null ? Number(p.mark_price) : null),
    entry: state.entries[String(p.symbol)] ??
      (p.avg_price != null ? Number(p.avg_price) : null),
  })).filter((p) => p.qty > 0);
  const held = new Set(positions.map((p) => p.symbol));
  const candidates = selectCandidates(instruments, held, cfg.params);
  const planned = planOrders({ equity, positions, candidates, cfg: cfg.params, fillsSeen: state.fillsSeen });
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} held=${held.size} ` +
    `instruments=${instruments.length} candidates=${candidates.length} planned=${planned.length} ` +
    `ordersPlaced=${state.ordersPlaced} fillsSeen=${state.fillsSeen}`);
  for (const order of planned) {
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    const request = order.side === 'buy'
      ? { client_order_id: clientOrderId, symbol: order.symbol, asset_class: 'prediction',
          side: 'buy', type: 'market', notional: order.notional.toFixed(2), time_in_force: 'gtc' }
      : { client_order_id: clientOrderId, symbol: order.symbol, asset_class: 'prediction',
          side: 'sell', type: 'market', qty: String(order.qty), time_in_force: 'gtc' };
    if (cfg.dryRun) { console.log(`[DRY_RUN] ${JSON.stringify(request)} (${order.reason})`); continue; }
    saveState(cfg.stateFile, state); // persist seq before posting: never reuse an id
    let accepted;
    try {
      accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders',
        { method: 'POST', body: JSON.stringify(request) });
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${order.side} ${order.symbol} refused: ${err.message}`);
      continue;
    }
    state.ordersPlaced += 1;
    const filledQty = Number(accepted.order?.filled_qty ?? 0);
    const status = accepted.order?.status ?? 'accepted';
    if (filledQty > 0 || status === 'filled' || status === 'partially_filled') {
      state.fillsSeen += 1;
      if (order.side === 'buy' && order.price) state.entries[order.symbol] = order.price;
      if (order.side === 'sell') delete state.entries[order.symbol];
    }
    saveState(cfg.stateFile, state);
    console.log(`[${new Date().toISOString()}] ${order.side} ${order.symbol} id=${clientOrderId} ` +
      `status=${status} filled_qty=${filledQty} (${order.reason})`);
  }
}

// ---------- selftest: deterministic mock simulation, no network ----------
function selftest() {
  const cfg = CFG_DEFAULTS;
  const equity = 100000;
  const mk = (symbol, price, spread = 0.01) =>
    parseInstrument({ symbol, bid: price - spread / 2, ask: price + spread / 2, mark_price: price });
  const instruments = [
    mk('BTCUP_YES.POLY', 0.96), mk('BTCUP_NO.POLY', 0.05), mk('ELEC_YES.POLY', 0.965),
    mk('ELEC_NO.POLY', 0.08), mk('GAME_YES.POLY', 0.98, 0.05), mk('GAME_NO.POLY', 0.97),
    mk('WEATHER_YES.POLY', 0.955), mk('WEATHER_NO.POLY', 0.96), mk('SPORT_YES.POLY', 0.95),
    mk('SPORT_NO.POLY', 0.97), mk('ECON_YES.POLY', 0.95), mk('ECON_NO.POLY', 0.89),
    mk('TECH_YES.POLY', 0.97), mk('TECH_NO.POLY', 0.96), mk('ART_YES.POLY', 0.97),
    mk('ART_NO.POLY', 0.965),
  ];
  const candidates = selectCandidates(instruments, new Set(), cfg);
  const orders = planOrders({ equity, positions: [], candidates, cfg, fillsSeen: 0 });
  const buys = orders.filter((o) => o.side === 'buy');
  const gross = buys.reduce((a, o) => a + o.notional, 0);
  // Simulate: favorites settle at 1 except one upset to 0; check MPPM stays sane.
  const pnl = buys.reduce((a, o, i) => a + o.notional * ((i === 0 ? 0 : 1) / o.price - 1), 0);
  const daily = [0, 0, 0, pnl / equity / 2, pnl / equity / 2, 0, 0, 0];
  const result = { candidates: candidates.length, buys: buys.length,
    grossPct: +(gross / equity * 100).toFixed(1), simPnl: +pnl.toFixed(2),
    mppmGamma10: +mppm(daily).toFixed(4) };
  console.log(JSON.stringify(result, null, 2));
  if (buys.length < 10) throw new Error(`selftest: only ${buys.length} buys (<10 fill gate path)`);
  if (gross > cfg.maxGrossFrac * equity + 1) throw new Error('selftest: gross over cap');
  if (buys.some((o) => o.price < cfg.minPrice || o.price > cfg.maxPrice)) throw new Error('selftest: price band violated');
  // Stop / take-profit planner checks.
  const exits = planOrders({ equity, cfg, fillsSeen: 20, candidates: [], positions: [
    { symbol: 'A_YES.POLY', qty: 100, mark: 0.996, entry: 0.95 },
    { symbol: 'B_YES.POLY', qty: 100, mark: 0.85, entry: 0.95 },
    { symbol: 'C_YES.POLY', qty: 100, mark: 0.95, entry: 0.97 },
  ] });
  if (exits.length !== 2) throw new Error(`selftest: expected 2 exits, got ${exits.length}`);
  console.log('SELFTEST PASS');
}

async function main() {
  if (process.argv.includes('--selftest')) { selftest(); return; }
  const dryRun = process.env.DRY_RUN === '1';
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: requiredEnv('CT_API_KEY'),
    commit8: requiredEnv('RACE_COMMIT8').toLowerCase(),
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? '900')),
    stateFile: resolve(process.env.BOT_STATE_FILE?.trim() || 'bot-state.json'),
    params: { ...CFG_DEFAULTS,
      maxGrossFrac: Math.min(0.6, Math.max(0.05, Number(process.env.MAX_GROSS_FRAC ?? '0.21'))) },
    dryRun,
  };
  if (!/^[0-9a-f]{8}$/.test(cfg.commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = loadState(cfg.stateFile);
  state.seq = Math.max(state.seq ?? 0, Math.floor(Date.now() / 1000));
  state.entries ??= {}; state.tokens ??= {}; state.tokenMeta ??= {};
  console.log(`Starting predictions bot dryRun=${dryRun} commit8=${cfg.commit8} poll=${cfg.pollSec}s`);
  while (true) {
    try { await tick(cfg, state); }
    catch (err) { console.error(`[${new Date().toISOString()}] tick error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
