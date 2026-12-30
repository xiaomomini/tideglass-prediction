// Live trading bot for predicted-predictions-week-01 (make.fun).
// Strategy: diversified near-certain favorite carry on prediction contracts only.
// Node 22+ ES module, standard library only (node:fs / node:path / node:url plus
// no third-party packages). Env: CT_API_KEY, RACE_COMMIT8 (required);
// PREDICTED_API_URL, STATE_DIR, TICK_SEC, ONCE, DRY_RUN, RACE_END, EDGE_MIN_ASK,
// EDGE_MIN_ASK_MAX, MAX_SPREAD, MIN_LIQUIDITY, MAX_EVENT_FRAC, MAX_EVENTS,
// MAX_INVESTED_FRAC, FIRST_BUY_FRAC, TICKET_FRAC, MAX_ORDER_FRAC, STOP_LOSS_MARK,
// MAX_DAILY_DD, DAILY_TARGET, NO_ENTRY_MIN, CLOSE_OUT_MIN, FLATTEN_AT_END.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const ASSET_CLASS = 'prediction';
const COMMIT8_RE = /^[0-9a-f]{8}$/;
const DEFAULT_RACE_END = '2027-01-02T23:47:00Z';
const TEN_MIN_MS = 10 * 60 * 1000;
const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;

// Unbuffered logging: stdout is a file under systemd and block-buffered by default,
// so every line goes through fs.writeSync(1, ...) immediately.
function log(line) {
  const text = `[${new Date().toISOString()}] ${line}\n`;
  try {
    fs.writeSync(1, text);
  } catch {
    try { process.stdout.write(text); } catch { /* nothing else to do */ }
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function envNum(name, dflt) {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) ? n : dflt;
}

function envInt(name, dflt) {
  const n = envNum(name, dflt);
  return Math.floor(n);
}

function toNum(value, dflt = 0) {
  if (value === null || value === undefined) return dflt;
  if (typeof value === 'object') {
    const inner = value.usd ?? value.value ?? value.amount ?? value.price;
    return toNum(inner, dflt);
  }
  const n = Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : dflt;
}

function parseTimeMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1000;
    return value;
  }
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 1e12) return n;
    if (n > 1e9) return n * 1000;
    return n;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

// ---------------------------------------------------------------------------
// Decimal-string helpers (BigInt-scaled, so comparisons/sums are exact for the
// decimal strings the venue returns; no float rounding at decision boundaries).
// ---------------------------------------------------------------------------

function parseDecimalParts(value) {
  if (value === null || value === undefined) return null;
  let s = String(value).trim();
  if (s === '') return null;
  if (/[eE]/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    s = n.toFixed(12);
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  let sign = 1;
  if (s.startsWith('+')) s = s.slice(1);
  else if (s.startsWith('-')) { sign = -1; s = s.slice(1); }
  if (!/^\d*(\.\d*)?$/.test(s) || s.replace('.', '') === '') return null;
  const dot = s.indexOf('.');
  const intPart = dot === -1 ? s : (s.slice(0, dot) || '0');
  const fracPart = dot === -1 ? '' : s.slice(dot + 1);
  return { sign, intPart, fracPart };
}

function scaledBigInt(parts, scale) {
  const frac = parts.fracPart.length >= scale
    ? parts.fracPart.slice(0, scale)
    : parts.fracPart.padEnd(scale, '0');
  const digits = (parts.intPart + frac).replace(/^0+(?=\d)/, '');
  return BigInt(parts.sign) * BigInt(digits || '0');
}

function formatScaledDecimal(scaled, scale) {
  const negative = scaled < 0n;
  let digits = (negative ? -scaled : scaled).toString();
  if (scale > 0) digits = digits.padStart(scale + 1, '0');
  const intPart = scale > 0 ? digits.slice(0, digits.length - scale) : digits;
  let fracPart = scale > 0 ? digits.slice(digits.length - scale) : '';
  fracPart = fracPart.replace(/0+$/, '');
  const body = fracPart ? `${intPart}.${fracPart}` : intPart;
  if (body === '0') return '0';
  return negative ? `-${body}` : body;
}

// Returns -1, 0 or 1. Falls back to Number comparison for unparseable input.
function cmpDec(a, b) {
  const pa = parseDecimalParts(a);
  const pb = parseDecimalParts(b);
  if (!pa || !pb) {
    const na = toNum(a, 0);
    const nb = toNum(b, 0);
    if (na < nb) return -1;
    if (na > nb) return 1;
    return 0;
  }
  const scale = Math.max(pa.fracPart.length, pb.fracPart.length);
  const va = scaledBigInt(pa, scale);
  const vb = scaledBigInt(pb, scale);
  if (va < vb) return -1;
  if (va > vb) return 1;
  return 0;
}

function addDec(a, b) {
  const pa = parseDecimalParts(a);
  const pb = parseDecimalParts(b);
  if (!pa || !pb) return String(toNum(a) + toNum(b));
  const scale = Math.max(pa.fracPart.length, pb.fracPart.length);
  return formatScaledDecimal(scaledBigInt(pa, scale) + scaledBigInt(pb, scale), scale);
}

function subDec(a, b) {
  const pa = parseDecimalParts(a);
  const pb = parseDecimalParts(b);
  if (!pa || !pb) return String(toNum(a) - toNum(b));
  const scale = Math.max(pa.fracPart.length, pb.fracPart.length);
  return formatScaledDecimal(scaledBigInt(pa, scale) - scaledBigInt(pb, scale), scale);
}

function mulDec(a, b) {
  const pa = parseDecimalParts(a);
  const pb = parseDecimalParts(b);
  if (!pa || !pb) return String(toNum(a) * toNum(b));
  const scale = pa.fracPart.length + pb.fracPart.length;
  return formatScaledDecimal(scaledBigInt(pa, pa.fracPart.length) * scaledBigInt(pb, pb.fracPart.length), scale);
}

function sumDec(values) {
  let total = '0';
  for (const v of values) {
    if (v !== null && v !== undefined && String(v) !== '') total = addDec(total, String(v));
  }
  return total;
}

// Truncate a quantity DOWN to the instrument qty_increment (never round up a sell
// past what is held). Exact for decimal strings via BigInt scaling.
function floorToIncrement(qty, increment) {
  const pq = parseDecimalParts(qty);
  const pi = parseDecimalParts(increment);
  if (!pq || !pi) return String(qty ?? '0');
  if (pi.sign < 0) return String(qty ?? '0');
  const scale = Math.max(pq.fracPart.length, pi.fracPart.length);
  const q = scaledBigInt(pq, scale);
  const inc = scaledBigInt(pi, scale);
  if (inc === 0n) return String(qty ?? '0');
  if (q < 0n) return '0';
  const floored = (q / inc) * inc;
  return formatScaledDecimal(floored, scale);
}

function floorMoney(n) {
  return Math.floor(n * 100 + 1e-9) / 100;
}

// ---------------------------------------------------------------------------
// Persistent state: <STATE_DIR>/state.json, mode 0600, atomic tmp+rename.
// Holds seq (write-ahead), slug caches, last-buy-per-symbol, day-start equity.
// ---------------------------------------------------------------------------

function defaultPersistedState() {
  return {
    seq: 0,
    slugCache: {},
    slugBySymbol: {},
    lastBuy: {},
    dayKey: null,
    dayStartEquity: null,
    firstEquity: null,
  };
}

function sanitizeState(raw) {
  const state = defaultPersistedState();
  if (!raw || typeof raw !== 'object') return state;
  const seq = Math.floor(toNum(raw.seq, 0));
  if (seq > 0) state.seq = seq;
  if (raw.slugCache && typeof raw.slugCache === 'object') {
    for (const [k, v] of Object.entries(raw.slugCache)) {
      if (typeof v === 'string' && v) state.slugCache[String(k)] = v;
    }
  }
  if (raw.slugBySymbol && typeof raw.slugBySymbol === 'object') {
    for (const [k, v] of Object.entries(raw.slugBySymbol)) {
      if (typeof v === 'string' && v) state.slugBySymbol[String(k)] = v;
    }
  }
  if (raw.lastBuy && typeof raw.lastBuy === 'object') {
    for (const [k, v] of Object.entries(raw.lastBuy)) {
      if (v !== null && v !== undefined && String(v) !== '') state.lastBuy[String(k)] = String(v);
    }
  }
  if (typeof raw.dayKey === 'string' && raw.dayKey) state.dayKey = raw.dayKey;
  if (raw.dayStartEquity !== null && raw.dayStartEquity !== undefined) state.dayStartEquity = String(raw.dayStartEquity);
  if (raw.firstEquity !== null && raw.firstEquity !== undefined) state.firstEquity = String(raw.firstEquity);
  return state;
}

function loadState(stateDir) {
  const stateFile = path.join(stateDir, 'state.json');
  if (!fs.existsSync(stateFile)) return defaultPersistedState();
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return sanitizeState(parsed);
  } catch (err) {
    log(`warning: could not read state file ${stateFile} (${err.message}); starting from defaults, seq recovered from orders`);
    return defaultPersistedState();
  }
}

// Atomic write: write a temp file in the same directory, fsync-free rename over
// state.json, then tighten permissions to 0600. Called BEFORE every POST (write-ahead).
function saveState(cfg) {
  const persist = {
    seq: cfg.state.seq,
    slugCache: cfg.state.slugCache,
    slugBySymbol: cfg.state.slugBySymbol,
    lastBuy: cfg.state.lastBuy,
    dayKey: cfg.state.dayKey,
    dayStartEquity: cfg.state.dayStartEquity,
    firstEquity: cfg.state.firstEquity,
  };
  const tmp = path.join(cfg.stateDir, `state.json.tmp.${process.pid}.${Date.now()}`);
  fs.writeFileSync(tmp, `${JSON.stringify(persist, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, cfg.stateFile);
  try { fs.chmodSync(cfg.stateFile, 0o600); } catch { /* best effort */ }
}

function saveStateSafe(cfg, context) {
  try {
    saveState(cfg);
  } catch (err) {
    log(`warning: state save failed (${context}): ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// API client: 30s timeouts, 2 retries with small delay on 429/5xx/network.
// A 4xx (including a refused POST /v1/orders) is never retried with the same id.
// ---------------------------------------------------------------------------

async function apiRequest(cfg, pth, opts = {}) {
  const method = opts.method || 'GET';
  const url = cfg.baseUrl.replace(/\/+$/, '') + pth;
  const headers = { accept: 'application/json' };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.auth !== false && cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  // Never retry an order POST: on a timeout the venue may already have
  // accepted it; a duplicate client_order_id can be refused 409. One attempt
  // only, on any error log and let placeOrder return failure.
  const isOrderPost = method === 'POST' && pth === '/v1/orders';
  const maxRetries = isOrderPost ? 0 : 2;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(30000),
      });
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        const delay = 1000 * (attempt + 1);
        log(`api ${method} ${pth} failed (${err.message}); retry ${attempt + 1}/${maxRetries} in ${delay}ms`);
        await sleep(delay);
        continue;
      }
      throw err;
    }
    const text = await res.text().catch(() => '');
    if (res.ok) {
      if (!text) return {};
      try { return JSON.parse(text); } catch { return { raw: text }; }
    }
    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      const delay = 1000 * (attempt + 1);
      log(`api ${method} ${pth} -> HTTP ${res.status}; retry ${attempt + 1}/${maxRetries} in ${delay}ms`);
      await sleep(delay);
      continue;
    }
    throw new Error(`HTTP ${res.status} ${pth}: ${text.slice(0, 400)}`);
  }
  throw lastErr || new Error(`api ${method} ${pth} failed`);
}

// ---------------------------------------------------------------------------
// Venue data fetching
// ---------------------------------------------------------------------------

async function fetchPositions(cfg) {
  const data = await apiRequest(cfg, '/v1/positions');
  const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
  const positions = new Map();
  for (const p of items) {
    const symbol = p?.symbol ? String(p.symbol) : '';
    if (!symbol) continue;
    const qtyStr = String(p.qty ?? p.quantity ?? '0');
    const avgCostStr = (p.avg_cost ?? p.avgCost) != null ? String(p.avg_cost ?? p.avgCost) : null;
    const markPriceStr = (p.mark_price ?? p.markPrice ?? p.price) != null
      ? String(p.mark_price ?? p.markPrice ?? p.price) : null;
    const marketValueStr = (p.market_value ?? p.marketValue) != null
      ? String(p.market_value ?? p.marketValue) : null;
    positions.set(symbol, {
      symbol,
      qtyStr,
      qty: toNum(qtyStr),
      avgCostStr,
      avgCost: avgCostStr !== null ? toNum(avgCostStr) : 0,
      markPriceStr,
      markPrice: markPriceStr !== null ? toNum(markPriceStr) : 0,
      marketValueStr,
      marketValue: marketValueStr !== null ? toNum(marketValueStr) : toNum(qtyStr) * (markPriceStr !== null ? toNum(markPriceStr) : 0),
      eventId: (p.event_id ?? p.eventId) != null ? String(p.event_id ?? p.eventId) : null,
      outcomeSide: (p.outcome_side ?? p.outcomeSide ?? '') ? String(p.outcome_side ?? p.outcomeSide) : '',
    });
  }
  return positions;
}

async function fetchInstruments(cfg) {
  const items = [];
  let cursor = null;
  const seenCursors = new Set();
  for (let page = 0; page < 20; page += 1) {
    let pth = `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500`;
    if (cursor) pth += `&cursor=${encodeURIComponent(cursor)}`;
    const data = await apiRequest(cfg, pth);
    const arr = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
    for (const it of arr) items.push(it);
    const next = data && !Array.isArray(data) && data.has_more ? (data.next_cursor ?? null) : null;
    if (!next || seenCursors.has(String(next))) break;
    seenCursors.add(String(next));
    cursor = String(next);
  }
  // tradable && !close_only && resolution_status === "open" (the query already
  // asks for open prediction instruments; filter again defensively, tolerating
  // only exact-shape fields the venue documents).
  return items.filter((inst) => {
    if (!inst || typeof inst !== 'object' || !inst.symbol) return false;
    const tradable = inst.tradable === true || inst.tradable === 'true';
    const closeOnly = inst.close_only === true || inst.close_only === 'true';
    if (!tradable || closeOnly) return false;
    if (inst.resolution_status != null && String(inst.resolution_status) !== 'open') return false;
    if (inst.asset_class != null && String(inst.asset_class) !== ASSET_CLASS) return false;
    return true;
  });
}

function instrumentEventKey(inst) {
  const raw = inst.event_id ?? inst.eventId ?? null;
  if (raw !== null && raw !== undefined && String(raw) !== '') return String(raw);
  const fallback = inst.market_slug ?? inst.slug ?? inst.name ?? inst.symbol;
  return String(fallback ?? inst.symbol);
}

function buildInstrumentMaps(instruments) {
  const bySymbol = new Map();
  const events = new Map(); // eventKey -> instruments[]
  for (const inst of instruments) {
    const symbol = String(inst.symbol);
    bySymbol.set(symbol, inst);
    const key = instrumentEventKey(inst);
    if (!events.has(key)) events.set(key, []);
    events.get(key).push(inst);
  }
  return { bySymbol, events };
}

// Scan /v1/orders?status=all for the largest mf1.<prefix>.<n> ever used (any
// prefix), so a restart never reuses a client_order_id (venue refuses with 409).
async function scanMaxSeq(cfg) {
  let maxSeen = 0;
  let cursor = null;
  const seenCursors = new Set();
  for (let page = 0; page < 10; page += 1) {
    let pth = `/v1/orders?status=all&limit=200`;
    if (cursor) pth += `&cursor=${encodeURIComponent(cursor)}`;
    const data = await apiRequest(cfg, pth);
    const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
    for (const order of items) {
      const cid = order?.client_order_id ? String(order.client_order_id) : '';
      const m = cid.match(/^mf1\.[^.]+\.(\d+)$/);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > maxSeen) maxSeen = n;
      }
    }
    const next = data && !Array.isArray(data) && data.has_more ? (data.next_cursor ?? null) : null;
    if (!next || seenCursors.has(String(next))) break;
    seenCursors.add(String(next));
    cursor = String(next);
  }
  return maxSeen;
}

// Map an event to its asset slug: cached forever (persisted), else search
// GET /v1/assets?class=prediction&q=<first 4-5 words of the instrument name>
// and match on the returned symbols intersecting this event's instruments.
async function resolveSlug(cfg, eventKey, insts) {
  const cached = cfg.state.slugCache[eventKey];
  if (cached) return cached;
  for (const inst of insts) {
    const bySym = cfg.state.slugBySymbol[String(inst.symbol)];
    if (bySym) {
      cfg.state.slugCache[eventKey] = bySym;
      return bySym;
    }
  }
  const lastMiss = cfg.slugMissAt.get(eventKey) || 0;
  if (Date.now() - lastMiss < TEN_MIN_MS) return null;

  const nameSource = String(insts[0]?.name ?? insts[0]?.event_name ?? insts[0]?.symbol ?? eventKey);
  const words = nameSource.split(/\s+/).filter(Boolean);
  const queries = [];
  const q5 = words.slice(0, 5).join(' ');
  const q4 = words.slice(0, 4).join(' ');
  if (q5) queries.push(q5);
  if (q4 && q4 !== q5) queries.push(q4);
  const wanted = new Set(insts.map((i) => String(i.symbol)));

  for (const q of queries) {
    let data;
    try {
      data = await apiRequest(cfg, `/v1/assets?class=prediction&q=${encodeURIComponent(q)}&limit=20`);
    } catch (err) {
      log(`slug search failed event=${eventKey} q="${q}": ${err.message}`);
      continue;
    }
    const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
    for (const item of items) {
      const slug = item?.slug ? String(item.slug) : '';
      if (!slug) continue;
      const syms = Array.isArray(item.symbols)
        ? item.symbols.map((s) => String(typeof s === 'object' && s !== null ? (s.symbol ?? '') : s))
        : [];
      if (syms.some((s) => wanted.has(s))) {
        cfg.state.slugCache[eventKey] = slug;
        for (const s of syms) if (wanted.has(s)) cfg.state.slugBySymbol[s] = slug;
        saveStateSafe(cfg, 'slug resolved');
        return slug;
      }
    }
  }
  cfg.slugMissAt.set(eventKey, Date.now());
  return null;
}

// YES-side oracle quote. No auth needed (works with or without the key).
async function fetchMarket(cfg, slug) {
  const data = await apiRequest(cfg, `/v1/assets/prediction/${encodeURIComponent(slug)}/market`, { auth: false });
  if (!data || typeof data !== 'object') return null;
  const bidRaw = data.bid ?? data.yes_bid ?? data.yesBid;
  const askRaw = data.ask ?? data.yes_ask ?? data.yesAsk;
  if (bidRaw == null || askRaw == null) return null;
  return {
    yesBidStr: String(bidRaw),
    yesAskStr: String(askRaw),
    yesBid: toNum(bidRaw),
    yesAsk: toNum(askRaw),
    liquidity: toNum(data.liquidity ?? data.liquidity_usd ?? 0),
    endsAtMs: parseTimeMs(data.ends_at ?? data.endsAt ?? data.end_date ?? data.endDate),
    asOfMs: parseTimeMs(data.as_of ?? data.asOf ?? data.timestamp),
  };
}

// Per-contract bid/ask from the YES quote: YES as-is; NO is the complement
// (bid = 1 - yesAsk, ask = 1 - yesBid), computed with exact decimal subtraction.
function contractQuote(inst, market) {
  const symbol = String(inst.symbol);
  let sideRaw = String(inst.outcome_side ?? inst.outcomeSide ?? inst.side ?? '').toLowerCase();
  let side = null;
  if (sideRaw === 'yes' || sideRaw === 'y') side = 'yes';
  else if (sideRaw === 'no' || sideRaw === 'n') side = 'no';
  else if (/_YES(\.|$)/i.test(symbol)) side = 'yes';
  else if (/_NO(\.|$)/i.test(symbol)) side = 'no';
  if (!side) return null;
  let bidStr;
  let askStr;
  if (side === 'yes') {
    bidStr = market.yesBidStr;
    askStr = market.yesAskStr;
  } else {
    bidStr = subDec('1', market.yesAskStr);
    askStr = subDec('1', market.yesBidStr);
  }
  if (!parseDecimalParts(bidStr) || !parseDecimalParts(askStr)) return null;
  return {
    side,
    symbol,
    bidStr,
    askStr,
    bid: toNum(bidStr),
    ask: toNum(askStr),
    spreadStr: subDec(askStr, bidStr),
    inst,
  };
}

// ---------------------------------------------------------------------------
// Order placement. Every real order: fresh seq incremented and persisted
// (write-ahead) BEFORE the POST; a rejected order still burns its seq.
// DRY_RUN=1 only logs (candidate id shown, seq not persisted/burned) and never POSTs.
// asset_class is ALWAYS "prediction" — out-of-class fills must stay zero.
// ---------------------------------------------------------------------------

async function placeOrder(cfg, spec) {
  const sizeDesc = spec.notionalStr ? `notional=$${spec.notionalStr}` : `qty=${spec.qtyStr}`;
  if (cfg.dryRun) {
    cfg.drySeq = (cfg.drySeq ?? cfg.state.seq) + 1;
    const clientOrderId = 'mf1.' + cfg.commit8 + '.' + cfg.drySeq;
    log(`dry-run would ${spec.side} ${sizeDesc} ${spec.symbol} client_order_id=${clientOrderId} type=market position_effect=${spec.positionEffect} (${spec.note || 'order'})`);
    return { ok: true, dry: true, client_order_id: clientOrderId };
  }
  cfg.state.seq += 1;
  const clientOrderId = 'mf1.' + cfg.commit8 + '.' + cfg.state.seq;
  try {
    saveState(cfg); // write-ahead: seq is durable before the order hits the venue
  } catch (err) {
    log(`state persist failed before order for ${spec.symbol}; order aborted: ${err.message}`);
    return { ok: false, error: err.message, client_order_id: clientOrderId };
  }
  const body = {
    client_order_id: clientOrderId,
    symbol: spec.symbol,
    asset_class: ASSET_CLASS,
    side: spec.side,
    type: 'market',
    time_in_force: 'gtc',
    position_effect: spec.positionEffect,
  };
  if (spec.notionalStr) body.notional = spec.notionalStr;
  if (spec.qtyStr) body.qty = spec.qtyStr;
  try {
    const resp = await apiRequest(cfg, '/v1/orders', { method: 'POST', body });
    const orderId = resp?.receipt?.order_id ?? resp?.order?.id ?? '';
    const status = resp?.order?.status ?? resp?.receipt?.status ?? 'accepted';
    log(`order accepted ${spec.side} ${sizeDesc} ${spec.symbol} client_order_id=${clientOrderId} order_id=${orderId} status=${status} (${spec.note || 'order'})`);
    return { ok: true, client_order_id: clientOrderId, response: resp };
  } catch (err) {
    // 4xx: dropped, never retried with the same id (apiRequest does not retry
    // 4xx). 429/5xx/network were already retried inside apiRequest with this id.
    log(`order failed ${spec.side} ${sizeDesc} ${spec.symbol} client_order_id=${clientOrderId}: ${err.message}`);
    return { ok: false, error: err.message, client_order_id: clientOrderId };
  }
}

// ---------------------------------------------------------------------------
// One strategy cycle. Throws only on account/positions/instruments failure
// (caught by main as "cycle error: ..."); per-event/per-order failures are
// logged and skipped so one bad contract never kills the cycle.
// ---------------------------------------------------------------------------

async function cycle(cfg) {
  const nowMs = Date.now();
  const account = await apiRequest(cfg, '/v1/account');
  const equityStr = String(account?.equity ?? account?.cash ?? '0');
  const equity = toNum(equityStr);
  if (!(equity > 0)) throw new Error('Account equity unavailable or non-positive');
  const cash = account?.cash != null ? toNum(account.cash) : equity;

  // Day-start / first-equity bookkeeping (persisted) + daily brakes/floors.
  const todayKey = new Date(nowMs).toISOString().slice(0, 10);
  let stateChanged = false;
  if (cfg.state.firstEquity === null) { cfg.state.firstEquity = equityStr; stateChanged = true; }
  if (cfg.state.dayKey !== todayKey || cfg.state.dayStartEquity === null) {
    cfg.state.dayKey = todayKey;
    cfg.state.dayStartEquity = equityStr;
    stateChanged = true;
  }
  if (stateChanged) saveStateSafe(cfg, 'day-start equity');
  const dayStartStr = cfg.state.dayStartEquity || equityStr;
  const ddThresholdStr = mulDec(dayStartStr, subDec('1', cfg.maxDailyDdStr));
  const profitLockThresholdStr = mulDec(dayStartStr, addDec('1', cfg.dailyTargetStr));
  const drawdownBrake = cmpDec(equityStr, ddThresholdStr) <= 0; // rest of UTC day: exits only
  const profitLock = cmpDec(equityStr, profitLockThresholdStr) >= 0; // rest of UTC day: exits only
  const capitalFloor = cfg.state.firstEquity !== null
    && cmpDec(equityStr, mulDec(cfg.state.firstEquity, '0.5')) < 0;
  const noEntryWindow = nowMs >= cfg.raceEndMs - cfg.noEntryMin * 60000;
  const canEnter = !drawdownBrake && !profitLock && !capitalFloor && !noEntryWindow;

  const positions = await fetchPositions(cfg);
  cfg.positionsBySymbol = positions;

  const instruments = await fetchInstruments(cfg);
  const { bySymbol: instBySymbol, events } = buildInstrumentMaps(instruments);
  cfg.instBySymbol = instBySymbol;
  cfg.eventMeta = new Map();
  for (const [eventKey, insts] of events) {
    cfg.eventMeta.set(eventKey, {
      eventId: eventKey,
      name: String(insts[0]?.name ?? ''),
      symbols: insts.map((i) => String(i.symbol)),
    });
  }

  const eventKeyForPosition = (pos) => {
    if (pos.eventId) return pos.eventId;
    const inst = instBySymbol.get(pos.symbol);
    return inst ? instrumentEventKey(inst) : pos.symbol;
  };

  // Quotes for every open event (YES bid/ask + liquidity from the market oracle).
  const quotesByEvent = new Map();
  let quotesSeen = 0;
  for (const [eventKey, insts] of events) {
    const slug = await resolveSlug(cfg, eventKey, insts);
    if (!slug) continue;
    let market = null;
    try {
      market = await fetchMarket(cfg, slug);
    } catch (err) {
      log(`market quote failed event=${eventKey} slug=${slug}: ${err.message}`);
      continue;
    }
    if (!market) continue;
    quotesByEvent.set(eventKey, market);
    quotesSeen += 1;
  }

  // ---- Exits: disaster stop (and optional flatten at the end).--------------
  let investedNum = 0;
  const eventValueByEvent = new Map();
  for (const pos of positions.values()) {
    if (!(pos.qty > 0)) continue;
    investedNum += pos.marketValue;
    const key = eventKeyForPosition(pos);
    eventValueByEvent.set(key, (eventValueByEvent.get(key) || 0) + pos.marketValue);
  }

  const flattenNow = cfg.flattenAtEnd && nowMs >= cfg.raceEndMs - cfg.closeOutMin * 60000;
  const soldSymbols = new Set();
  const soldEvents = new Set();
  let ordersPlaced = 0;
  let exitsAttempted = 0;

  for (const pos of positions.values()) {
    if (!(pos.qty > 0)) continue;
    const inst = instBySymbol.get(pos.symbol);
    const eventKey = eventKeyForPosition(pos);
    let contractBidStr = null;
    const market = quotesByEvent.get(eventKey);
    if (market && inst) {
      const q = contractQuote(inst, market);
      if (q) contractBidStr = q.bidStr;
    }
    const reasons = [];
    if (pos.avgCostStr !== null && pos.markPriceStr !== null
      && cmpDec(pos.markPriceStr, mulDec(cfg.stopLossMarkStr, pos.avgCostStr)) < 0) {
      reasons.push(`mark ${pos.markPriceStr} < STOP_LOSS_MARK*avg_cost ${mulDec(cfg.stopLossMarkStr, pos.avgCostStr)}`);
    }
    if (contractBidStr !== null && cmpDec(contractBidStr, cfg.stopLossMarkStr) < 0) {
      reasons.push(`contract bid ${contractBidStr} < STOP_LOSS_MARK ${cfg.stopLossMarkStr}`);
    }
    if (flattenNow) reasons.push('flatten at end');
    if (reasons.length === 0) continue; // hold to settlement otherwise

    let qtyIncrementStr = inst?.qty_increment != null ? String(inst.qty_increment) : null;
    if (!qtyIncrementStr) {
      try {
        const single = await apiRequest(cfg, `/v1/instruments/${encodeURIComponent(pos.symbol)}`);
        const obj = single?.instrument && typeof single.instrument === 'object' ? single.instrument : single;
        if (obj?.qty_increment != null) qtyIncrementStr = String(obj.qty_increment);
      } catch { /* fall back to 0.01 below */ }
    }
    if (!qtyIncrementStr) qtyIncrementStr = '0.01';
    const sellQtyStr = floorToIncrement(pos.qtyStr, qtyIncrementStr);
    if (!(toNum(sellQtyStr) > 0) || cmpDec(sellQtyStr, '0') <= 0) {
      log(`disaster stop skipped for ${pos.symbol}: floored sell qty is zero (held ${pos.qtyStr}, increment ${qtyIncrementStr})`);
      continue;
    }
    const minQtyStr = inst?.min_qty != null ? String(inst.min_qty) : '5';
    if (cmpDec(sellQtyStr, minQtyStr) < 0) {
      log(`disaster stop for ${pos.symbol}: sell qty ${sellQtyStr} below min_qty ${minQtyStr}; sending anyway (close order)`);
    }
    exitsAttempted += 1;
    const res = await placeOrder(cfg, {
      symbol: pos.symbol,
      side: 'sell',
      qtyStr: sellQtyStr,
      positionEffect: 'close',
      note: `disaster stop: ${reasons.join('; ')}`,
    });
    if (res.ok) {
      ordersPlaced += 1;
      soldSymbols.add(pos.symbol);
      soldEvents.add(eventKey);
      investedNum -= pos.marketValue;
      eventValueByEvent.set(eventKey, Math.max(0, (eventValueByEvent.get(eventKey) || 0) - pos.marketValue));
    }
  }

  if (!canEnter) {
    const why = drawdownBrake ? 'daily drawdown brake' : profitLock ? 'daily profit lock'
      : capitalFloor ? 'capital floor' : 'no-entry window before race end';
    log(`tick equity=${equityStr} cash=${cash} positions=${positions.size} invested=${investedNum.toFixed(2)} quotes=${quotesSeen} ordersPlaced=${ordersPlaced} entriesBlocked=${why} dayStart=${dayStartStr}`);
    return { ok: true };
  }

  // ---- Entries: favourite side per event. ----------------------------------
  const heldEvents = new Set();
  for (const pos of positions.values()) {
    if (pos.qty > 0 && !soldSymbols.has(pos.symbol)) heldEvents.add(eventKeyForPosition(pos));
  }

  const candidates = [];
  for (const [eventKey, insts] of events) {
    if (soldEvents.has(eventKey)) continue;
    const market = quotesByEvent.get(eventKey);
    if (!market) continue;
    let favourite = null;
    for (const inst of insts) {
      const q = contractQuote(inst, market);
      if (!q) continue;
      if (cmpDec(q.askStr, cfg.edgeMinAskStr) >= 0 && cmpDec(q.askStr, cfg.edgeMaxAskStr) <= 0) {
        favourite = q;
        break;
      }
    }
    if (!favourite) continue;
    if (cmpDec(favourite.spreadStr, cfg.maxSpreadStr) > 0) continue;
    if (market.liquidity < cfg.minLiquidity) continue;
    if (market.asOfMs !== null && Number.isFinite(market.asOfMs) && nowMs - market.asOfMs > TEN_MIN_MS) continue; // stale quote
    const endsSoon = market.endsAtMs !== null && Number.isFinite(market.endsAtMs)
      && market.endsAtMs >= nowMs && market.endsAtMs <= nowMs + TEN_DAYS_MS;
    candidates.push({ eventKey, favourite, market, endsSoon });
  }
  // Prefer events resolving within 10 days, then best edge (lowest favourite
  // ask), then deepest liquidity. Far-dated open events are still allowed.
  candidates.sort((a, b) => {
    if (a.endsSoon !== b.endsSoon) return a.endsSoon ? -1 : 1;
    if (a.favourite.ask !== b.favourite.ask) return a.favourite.ask - b.favourite.ask;
    return b.market.liquidity - a.market.liquidity;
  });

  let entriesAttempted = 0;
  for (const cand of candidates) {
    const { eventKey, favourite, market } = cand;
    const symbol = favourite.symbol;
    const alreadyHeldEvent = heldEvents.has(eventKey);
    if (!alreadyHeldEvent && heldEvents.size >= cfg.maxEvents) continue;

    const existing = positions.get(symbol);
    const existingQty = existing && !soldSymbols.has(symbol) ? existing.qty : 0;
    if (alreadyHeldEvent && !(existingQty > 0)) continue; // held event, other side: do not flip

    const eventValue = eventValueByEvent.get(eventKey) || 0;
    const eventRoom = equity * cfg.maxEventFrac - eventValue;
    const investedRoom = equity * cfg.maxInvestedFrac - investedNum;
    const orderCap = equity * cfg.maxOrderFrac;
    if (!(eventRoom > 0) || !(investedRoom > 0) || !(orderCap > 0)) continue;

    const isFirstEntry = !alreadyHeldEvent;
    if (!isFirstEntry) {
      const lastBuyStr = (existing && existing.avgCostStr !== null && toNum(existing.avgCostStr) > 0)
        ? existing.avgCostStr
        : (cfg.state.lastBuy[symbol] || null);
      if (lastBuyStr && cmpDec(favourite.askStr, addDec(lastBuyStr, '0.005')) > 0) continue; // do not chase
    }

    const desired = equity * (isFirstEntry ? cfg.firstBuyFrac : cfg.ticketFrac);
    const cashGuard = cash * 0.95;
    let notional = Math.min(desired, eventRoom, investedRoom, orderCap, cashGuard);
    notional = floorMoney(notional);
    const minQty = toNum(favourite.inst.min_qty ?? favourite.inst.minQty, 5) || 5;
    const minNotional = favourite.ask * minQty;
    if (!(notional > 0) || notional < minNotional - 1e-9) continue;

    entriesAttempted += 1;
    const prevLastBuy = cfg.state.lastBuy[symbol] || null;
    cfg.state.lastBuy[symbol] = favourite.askStr; // persisted write-ahead on a real order
    const res = await placeOrder(cfg, {
      symbol,
      side: 'buy',
      notionalStr: notional.toFixed(2),
      positionEffect: 'open',
      note: isFirstEntry ? 'first buy favourite carry' : 'top-up favourite carry',
    });
    if (res.ok) {
      ordersPlaced += 1;
      heldEvents.add(eventKey);
      investedNum += notional;
      eventValueByEvent.set(eventKey, eventValue + notional);
      void market;
    } else if (!cfg.dryRun) {
      // Rejected buy burned its seq; do not keep a phantom last-buy marker.
      if (prevLastBuy === null) delete cfg.state.lastBuy[symbol];
      else cfg.state.lastBuy[symbol] = prevLastBuy;
      saveStateSafe(cfg, 'revert lastBuy after rejected buy');
    }
  }

  saveStateSafe(cfg, 'end of cycle');
  log(`tick equity=${equityStr} cash=${cash} positions=${positions.size} invested=${investedNum.toFixed(2)} quotes=${quotesSeen} candidates=${candidates.length} entriesAttempted=${entriesAttempted} exitsAttempted=${exitsAttempted} ordersPlaced=${ordersPlaced} dayStart=${dayStartStr} canEnter=true`);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Startup + main loop
// ---------------------------------------------------------------------------

function buildConfig() {
  const apiKey = process.env.CT_API_KEY?.trim() || '';
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
  const commit8 = (process.env.RACE_COMMIT8?.trim() || '').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg');
  const home = process.env.HOME?.trim() || '.';
  const stateDirRaw = process.env.STATE_DIR?.trim()
    || path.join(home, '.local', 'state', 'tideglass-prediction');
  const stateDir = path.resolve(stateDirRaw);
  const raceEndRaw = process.env.RACE_END?.trim() || DEFAULT_RACE_END;
  const raceEndMs = Date.parse(raceEndRaw);
  if (!Number.isFinite(raceEndMs)) throw new Error(`RACE_END is not a valid timestamp: ${raceEndRaw}`);

  const edgeMaxRaw = process.env.EDGE_MIN_ASK_MAX?.trim() || process.env.EDGE_MAX_ASK?.trim() || '';
  const edgeMinAsk = envNum('EDGE_MIN_ASK', 0.92);
  const edgeMaxAsk = edgeMaxRaw ? Number(edgeMaxRaw) : 0.99;

  return {
    apiKey,
    commit8,
    baseUrl,
    stateDir,
    stateFile: path.join(stateDir, 'state.json'),
    state: null, // loaded in main
    dryRun: process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true',
    once: process.env.ONCE === '1' || process.env.ONCE === 'true',
    tickSec: Math.max(15, envInt('TICK_SEC', 120)),
    raceEndMs,
    raceEndRaw,
    edgeMinAskStr: String(Number.isFinite(edgeMinAsk) ? edgeMinAsk : 0.92),
    edgeMaxAskStr: String(Number.isFinite(edgeMaxAsk) ? edgeMaxAsk : 0.99),
    maxSpreadStr: String(envNum('MAX_SPREAD', 0.02)),
    minLiquidity: envNum('MIN_LIQUIDITY', 5000),
    maxEventFrac: envNum('MAX_EVENT_FRAC', 0.05),
    maxEvents: Math.max(1, envInt('MAX_EVENTS', 24)),
    maxInvestedFrac: envNum('MAX_INVESTED_FRAC', 0.85),
    firstBuyFrac: envNum('FIRST_BUY_FRAC', 0.02),
    ticketFrac: envNum('TICKET_FRAC', 0.005),
    // Hard venue rule is 25% per order; stay at or below 24% of equity per order.
    maxOrderFrac: Math.min(0.24, Math.max(0.001, envNum('MAX_ORDER_FRAC', 0.24))),
    stopLossMarkStr: String(envNum('STOP_LOSS_MARK', 0.85)),
    maxDailyDdStr: String(envNum('MAX_DAILY_DD', 0.006)),
    dailyTargetStr: String(envNum('DAILY_TARGET', 0.01)),
    noEntryMin: envNum('NO_ENTRY_MIN', 30),
    closeOutMin: envNum('CLOSE_OUT_MIN', 10),
    flattenAtEnd: process.env.FLATTEN_AT_END === '1',
    // runtime (not persisted)
    drySeq: 0,
    slugMissAt: new Map(),
    positionsBySymbol: new Map(),
    instBySymbol: new Map(),
    eventMeta: new Map(),
  };
}

async function main() {
  const cfg = buildConfig();
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  cfg.state = loadState(cfg.stateDir);
  cfg.drySeq = cfg.state.seq;

  log(`starting predicted-predictions-week-01 bot commit8=${cfg.commit8} asset_class=${ASSET_CLASS} tickSec=${cfg.tickSec} once=${cfg.once} dryRun=${cfg.dryRun} raceEnd=${cfg.raceEndRaw} stateDir=${cfg.stateDir} seqLoaded=${cfg.state.seq}`);

  if (Date.now() >= cfg.raceEndMs) {
    log('race window ended');
    return 0;
  }

  // Recover seq: max(state.seq, maxSeenInOrders, 100) so a restart never reuses an id.
  let maxSeen = 0;
  try {
    maxSeen = await scanMaxSeq(cfg);
  } catch (err) {
    log(`warning: order seq scan failed (${err.message}); continuing with persisted seq`);
  }
  cfg.state.seq = Math.max(Math.floor(toNum(cfg.state.seq, 0)) || 0, maxSeen, 100);
  cfg.drySeq = cfg.state.seq;
  saveStateSafe(cfg, 'startup seq recovery');
  log(`seq recovered: state.seq=${cfg.state.seq} maxSeenInOrders=${maxSeen}`);

  // Recover positions by symbol (avg_cost / qty / mark_price from the venue).
  try {
    const positions = await fetchPositions(cfg);
    cfg.positionsBySymbol = positions;
    log(`recovered ${positions.size} positions`);
    for (const pos of positions.values()) {
      if (pos.qty > 0) log(`held ${pos.symbol} qty=${pos.qtyStr} avg_cost=${pos.avgCostStr ?? '?'} mark_price=${pos.markPriceStr ?? '?'}`);
    }
  } catch (err) {
    log(`warning: position recovery failed (${err.message}); continuing with empty local positions`);
  }

  // Rebuild event meta from the instrument list.
  try {
    const instruments = await fetchInstruments(cfg);
    const { bySymbol, events } = buildInstrumentMaps(instruments);
    cfg.instBySymbol = bySymbol;
    cfg.eventMeta = new Map();
    for (const [eventKey, insts] of events) {
      cfg.eventMeta.set(eventKey, {
        eventId: eventKey,
        name: String(insts[0]?.name ?? ''),
        symbols: insts.map((i) => String(i.symbol)),
      });
    }
    log(`recovered ${instruments.length} open instruments across ${events.size} events`);
  } catch (err) {
    log(`warning: instrument recovery failed (${err.message}); first cycle will retry`);
  }

  while (true) {
    if (Date.now() >= cfg.raceEndMs) {
      log('race window ended');
      break;
    }
    try {
      await cycle(cfg);
    } catch (err) {
      log(`cycle error: ${err.message || String(err)}`);
    }
    if (cfg.once) break;
    const nowAfter = Date.now();
    if (nowAfter >= cfg.raceEndMs) {
      log('race window ended');
      break;
    }
    let sleepMs = cfg.tickSec * 1000;
    const untilEnd = cfg.raceEndMs - nowAfter;
    if (untilEnd > 0 && untilEnd < sleepMs) sleepMs = untilEnd;
    await sleep(sleepMs);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
    .then((code) => { process.exit(typeof code === 'number' ? code : 0); })
    .catch((err) => {
      log(`fatal: ${err.message || String(err)}`);
      process.exit(1);
    });
}
