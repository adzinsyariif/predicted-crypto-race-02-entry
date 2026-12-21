// Live bot for predicted-crypto-race-02 — vol-targeted long-only momentum.
//
// Race: 2026-12-21T21:15:00Z -> 2026-12-22T21:15:00Z, scored by MPPM(gamma=10)
// over the two UTC day splits, top 25 paid, must beat the cash par (MPPM > 0),
// >= 10 crypto fills, >= 80% of accepted orders tagged mf1.<commit8>.<n>.
// Gamma=10 punishes variance hard, so this bot trades small on purpose:
// max gross exposure 12% of equity, max 5% in any single symbol, long only,
// and only while momentum is actually positive. Cash is the default position.
//
// Market data: Kraken public REST (no key needed) — Ticker for the live mark,
// OHLC (15m bars) for momentum and realized volatility.
//   BTC-USD -> XBTUSD, ETH-USD -> ETHUSD, SOL-USD -> SOLUSD
// Orders: POST {PREDICTED_API_URL}/v1/orders with asset_class="crypto",
// time_in_force="gtc", and client_order_id "mf1.<commit8>.<n>" on every order
// (100% tagged, comfortably above the 80% gate). Entries are tranched so a
// position is built over several fills instead of one lump.
//
// Environment:
//   CT_API_KEY          predicted.gg API key (required unless DRY_RUN=1)
//   RACE_COMMIT8        first 8 hex chars of the submitted commit (required
//                       unless DRY_RUN=1, where it defaults to "00000000")
//   PREDICTED_API_URL   API base URL (default https://api.predicted.gg)
//   DRY_RUN=1           print intended orders, send nothing, need no key
//   POLL_INTERVAL_SEC   seconds between ticks (default 240)
//   ONCE=1              run a single tick and exit
//   DRY_EQUITY          assumed equity in dry-run (default 10000)
//   KRAKEN_API_URL      Kraken base URL override (default https://api.kraken.com)
//   STATE_FILE          peak/cooldown/sequence state path
//                       (default: .bot-state.json next to this script)
//
// Never commit a real API key. Node 22+, standard library only.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

const RACE_START = Date.parse('2026-12-21T21:15:00Z');
const RACE_END = Date.parse('2026-12-22T21:15:00Z');

const SYMBOLS = [
  { symbol: 'BTC-USD', krakenPair: 'XBTUSD', krakenKeys: ['XXBTZUSD', 'XBTUSD'] },
  { symbol: 'ETH-USD', krakenPair: 'ETHUSD', krakenKeys: ['XETHZUSD', 'ETHUSD'] },
  { symbol: 'SOL-USD', krakenPair: 'SOLUSD', krakenKeys: ['SOLUSD'] },
];

// Risk budget, tuned for MPPM(gamma=10): variance is the enemy, size stays low.
const MAX_GROSS_FRAC = 0.12; // never more than 12% of equity deployed in total
const MAX_SYMBOL_FRAC = 0.05; // never more than 5% of equity in one symbol
const TARGET_BAR_VOL = 0.0025; // 15m-bar vol the sizing formula aims at
const MOMENTUM_ENTRY = 0.0015; // fast/slow gap needed to open a long (+0.15%)
const MOMENTUM_EXIT = -0.0005; // fast/slow gap that forces an exit (-0.05%)
const MIN_TRADE_FRAC = 0.002; // ignore rebalances smaller than 0.2% of equity
const MIN_NOTIONAL_USD = 10; // ignore dust orders below this notional
const TRANCHE_FRAC = 0.004; // each entry tranche is at least 0.4% of equity
const STOP_COOLDOWN_MS = 30 * 60 * 1000; // sit out 30m after a trailing stop
const OHLC_INTERVAL_MIN = 15;
const FAST_BARS = 6; // 1.5h fast mean
const SLOW_BARS = 24; // 6h slow mean
const VOL_BARS = 48; // 12h realized-vol window

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((acc, x) => acc + (x - m) ** 2, 0) / (xs.length - 1));
}

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

// ---------------------------------------------------------------------------
// Kraken public market data
// ---------------------------------------------------------------------------

async function krakenJson(baseUrl, path) {
  const res = await fetch(`${baseUrl}${path}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status} for ${path}`);
  const doc = await res.json();
  if (Array.isArray(doc?.error) && doc.error.length > 0) {
    throw new Error(`Kraken error for ${path}: ${doc.error.join('; ')}`);
  }
  return doc?.result ?? {};
}

function pickKrakenEntry(result, keys) {
  for (const key of keys) {
    if (result[key] !== undefined) return result[key];
  }
  // Fallback: Kraken occasionally renames result keys; match by base asset.
  const wanted = keys[0].replace(/^X/, '').slice(0, 3);
  for (const [key, value] of Object.entries(result)) {
    if (key !== 'last' && key.includes(wanted)) return value;
  }
  return undefined;
}

/** Live last-trade marks for every symbol, one Ticker call. */
async function fetchMarks(krakenUrl) {
  const pairs = SYMBOLS.map((s) => s.krakenPair).join(',');
  const result = await krakenJson(krakenUrl, `/0/public/Ticker?pair=${pairs}`);
  const marks = new Map();
  for (const { symbol, krakenKeys } of SYMBOLS) {
    const entry = pickKrakenEntry(result, krakenKeys);
    const last = Number(entry?.c?.[0]);
    if (Number.isFinite(last) && last > 0) marks.set(symbol, last);
  }
  return marks;
}

/** Recent 15m closes for one symbol from Kraken OHLC. */
async function fetchCloses(krakenUrl, { krakenPair, krakenKeys }) {
  const result = await krakenJson(
    krakenUrl,
    `/0/public/OHLC?pair=${krakenPair}&interval=${OHLC_INTERVAL_MIN}`,
  );
  const rows = pickKrakenEntry(result, krakenKeys);
  if (!Array.isArray(rows)) return [];
  // Row shape: [time, open, high, low, close, vwap, volume, count]
  return rows.map((r) => Number(r[4])).filter((n) => Number.isFinite(n) && n > 0);
}

// ---------------------------------------------------------------------------
// Signal: fast/slow momentum + realized volatility
// ---------------------------------------------------------------------------

function analyse(closes, mark) {
  const series = mark ? [...closes, mark] : closes;
  if (series.length < SLOW_BARS + 2) return null;

  const fast = mean(series.slice(-FAST_BARS));
  const slow = mean(series.slice(-SLOW_BARS));
  const momentum = fast / slow - 1;

  const window = series.slice(-(VOL_BARS + 1));
  const logReturns = [];
  for (let i = 1; i < window.length; i += 1) {
    logReturns.push(Math.log(window[i] / window[i - 1]));
  }
  const barVol = Math.max(stdev(logReturns), 1e-5);

  // Momentum in units of recent noise: a +0.3% gap means little when bars
  // routinely move 0.6%, and a lot when they move 0.1%.
  const momentumZ = momentum / (barVol * Math.sqrt(FAST_BARS));

  return { momentum, barVol, momentumZ };
}

/**
 * Vol-targeted target weight for one symbol (fraction of equity).
 * Stronger, quieter momentum earns more size; loud tape earns less.
 * Returns 0 unless momentum clears the entry bar — long only, cash otherwise.
 */
function targetWeight(signal) {
  if (!signal || signal.momentum <= MOMENTUM_ENTRY || signal.momentumZ <= 0.35) return 0;
  const strength = clamp(signal.momentumZ / 1.5, 0.3, 1);
  const volScale = clamp(TARGET_BAR_VOL / signal.barVol, 0.35, 1.2);
  return Math.min(MAX_SYMBOL_FRAC, MAX_SYMBOL_FRAC * strength * volScale);
}

/** Scale a set of target weights down proportionally if gross exceeds the cap. */
function capGross(weights) {
  const gross = [...weights.values()].reduce((a, b) => a + b, 0);
  if (gross <= MAX_GROSS_FRAC || gross === 0) return weights;
  const scale = MAX_GROSS_FRAC / gross;
  return new Map([...weights].map(([k, v]) => [k, v * scale]));
}

// ---------------------------------------------------------------------------
// predicted.gg account / positions / orders
// ---------------------------------------------------------------------------

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return body ? JSON.parse(body) : {};
}

function parseEquity(account) {
  const candidates = [
    account?.equity,
    account?.total_equity,
    account?.account?.equity,
    account?.balance?.equity,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const cash = Number(account?.cash ?? account?.cash_balance);
  return Number.isFinite(cash) && cash > 0 ? cash : null;
}

function parsePositions(doc) {
  const rows = Array.isArray(doc) ? doc : (doc?.items ?? doc?.positions ?? []);
  const positions = new Map();
  for (const row of rows) {
    const symbol = String(row?.symbol ?? '');
    const qty = Number(row?.qty ?? row?.quantity ?? 0);
    if (symbol && Number.isFinite(qty)) positions.set(symbol, qty);
  }
  return positions;
}

// ---------------------------------------------------------------------------
// Persistent state: order sequence, trailing-stop peaks, stop cooldowns.
// Survives restarts so client_order_id values never repeat and a stopped-out
// symbol is not immediately re-bought.
// ---------------------------------------------------------------------------

function loadState(path) {
  const fresh = { seq: 0, peaks: {}, cooldownUntil: {} };
  try {
    if (existsSync(path)) return { ...fresh, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    log(`state file unreadable, starting fresh: ${path}`);
  }
  return fresh;
}

function saveState(path, state) {
  try {
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
  } catch (err) {
    log(`could not save state file: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// One strategy tick
// ---------------------------------------------------------------------------

async function tick(cfg, state) {
  const now = Date.now();
  const inWindow = now >= RACE_START && now <= RACE_END;
  if (!inWindow && !cfg.dryRun) {
    log('outside race window 2026-12-21T21:15Z..2026-12-22T21:15Z — no orders');
    return;
  }
  if (!inWindow && cfg.dryRun) {
    log('dry-run outside race window — showing intended orders anyway');
  }

  const marks = await fetchMarks(cfg.krakenUrl);
  const signals = new Map();
  for (const entry of SYMBOLS) {
    const closes = await fetchCloses(cfg.krakenUrl, entry);
    const signal = analyse(closes, marks.get(entry.symbol));
    signals.set(entry.symbol, signal);
    const mark = marks.get(entry.symbol);
    log(
      `${entry.symbol} mark=${mark ?? 'n/a'} ` +
        (signal
          ? `momentum=${(signal.momentum * 100).toFixed(3)}% barVol=${(signal.barVol * 100).toFixed(3)}% z=${signal.momentumZ.toFixed(2)}`
          : 'insufficient OHLC history'),
    );
  }

  let equity;
  let positions;
  if (cfg.dryRun) {
    equity = cfg.dryEquity;
    positions = new Map(SYMBOLS.map((s) => [s.symbol, 0]));
  } else {
    const [account, positionDoc] = await Promise.all([
      apiJson(cfg.apiUrl, cfg.apiKey, '/v1/account'),
      apiJson(cfg.apiUrl, cfg.apiKey, '/v1/positions'),
    ]);
    equity = parseEquity(account);
    if (equity === null) throw new Error('account equity unavailable or non-positive');
    positions = parsePositions(positionDoc);
  }
  log(`equity=${equity.toFixed(2)} grossCap=${(MAX_GROSS_FRAC * 100).toFixed(0)}% perSymbolCap=${(MAX_SYMBOL_FRAC * 100).toFixed(0)}%`);

  // Raw targets from the signal, then enforce the gross cap across symbols.
  let weights = new Map(SYMBOLS.map(({ symbol }) => [symbol, targetWeight(signals.get(symbol))]));
  weights = capGross(weights);

  // End-of-race de-risk: the second UTC split closes at the deadline, so a
  // fresh position opened minutes before the end carries full variance into
  // the final MPPM print with no time to recover. Halve targets in the last
  // 45 minutes and open nothing new in the last 20 (exits still run).
  const msToEnd = RACE_END - now;
  if (inWindow && msToEnd < 45 * 60 * 1000) {
    if (msToEnd < 20 * 60 * 1000) {
      // No new risk, but do not force-sell either: cap each target at the
      // weight already held so only stops/flips can trigger an exit.
      weights = new Map(
        [...weights].map(([symbol, w]) => {
          const held = ((positions.get(symbol) ?? 0) * (marks.get(symbol) ?? 0)) / equity;
          return [symbol, Math.min(w, Math.max(held, 0))];
        }),
      );
      log(`end-of-race de-risk: no new entries (${Math.round(msToEnd / 60000)}m to deadline)`);
    } else {
      weights = new Map([...weights].map(([k, v]) => [k, v * 0.5]));
      log(`end-of-race de-risk: target weights halved (${Math.round(msToEnd / 60000)}m to deadline)`);
    }
  }

  for (const { symbol } of SYMBOLS) {
    const mark = marks.get(symbol);
    const signal = signals.get(symbol);
    if (!mark || !signal) continue;

    const qty = positions.get(symbol) ?? 0;
    const currentNotional = qty * mark;
    let targetNotional = (weights.get(symbol) ?? 0) * equity;
    let reason = 'rebalance';

    // Trailing stop: track the best mark seen while holding; exit fully if
    // price falls a vol-scaled distance below that peak.
    if (qty > 0) {
      state.peaks[symbol] = Math.max(state.peaks[symbol] ?? mark, mark);
      const stopDistance = clamp(3 * signal.barVol, 0.008, 0.03);
      if (mark < state.peaks[symbol] * (1 - stopDistance)) {
        targetNotional = 0;
        reason = `trailing-stop peak=${state.peaks[symbol]} dist=${(stopDistance * 100).toFixed(2)}%`;
        state.cooldownUntil[symbol] = now + STOP_COOLDOWN_MS;
        delete state.peaks[symbol];
      } else if (signal.momentum < MOMENTUM_EXIT) {
        targetNotional = 0;
        reason = 'momentum-flip exit';
        delete state.peaks[symbol];
      }
    } else {
      delete state.peaks[symbol];
    }

    // After a stop, do not chase the same symbol straight back in.
    if (qty === 0 && (state.cooldownUntil[symbol] ?? 0) > now && targetNotional > 0) {
      log(`${symbol} in post-stop cooldown — skipping entry`);
      continue;
    }

    const delta = targetNotional - currentNotional;
    const minTrade = Math.max(MIN_NOTIONAL_USD, equity * MIN_TRADE_FRAC);
    if (Math.abs(delta) < minTrade) {
      log(`${symbol} hold qty=${qty} notional=${currentNotional.toFixed(2)} target=${targetNotional.toFixed(2)}`);
      continue;
    }

    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    let order;
    if (delta > 0) {
      // Tranche in: at most a third of the remaining gap per tick (with a
      // floor), so entries spread over several fills and ticks.
      const tranche = Math.min(delta, Math.max(equity * TRANCHE_FRAC, delta / 3));
      order = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'crypto',
        side: 'buy',
        type: 'market',
        notional: tranche.toFixed(2),
        time_in_force: 'gtc',
      };
      reason = `tranche-entry target=${targetNotional.toFixed(2)}`;
    } else {
      // Exits and trims sell quantity; a full exit sells the whole position.
      const sellQty = targetNotional === 0 ? qty : Math.min(qty, Math.abs(delta) / mark);
      if (!(sellQty > 0)) continue;
      order = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'crypto',
        side: 'sell',
        type: 'market',
        qty: sellQty.toFixed(6),
        time_in_force: 'gtc',
      };
    }

    if (cfg.dryRun) {
      log(`DRY_RUN intended order (${reason}): ${JSON.stringify(order)}`);
      continue;
    }

    const accepted = await apiJson(cfg.apiUrl, cfg.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(order),
    });
    const status = accepted?.order?.status ?? accepted?.status ?? 'accepted';
    const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? accepted?.id ?? '';
    log(`order sent (${reason}): ${JSON.stringify(order)} -> status=${status} order_id=${orderId}`);
  }

  if (!cfg.dryRun) saveState(cfg.stateFile, state);
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const apiKey = process.env.CT_API_KEY?.trim() ?? '';
  if (!dryRun && !apiKey) {
    throw new Error('CT_API_KEY is required (or set DRY_RUN=1 to preview orders)');
  }

  const commit8 = (process.env.RACE_COMMIT8?.trim() || (dryRun ? '00000000' : '')).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }

  const cfg = {
    dryRun,
    apiKey,
    commit8,
    apiUrl: process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg',
    krakenUrl: (process.env.KRAKEN_API_URL?.trim() || 'https://api.kraken.com').replace(/\/+$/, ''),
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '240') || 240),
    dryEquity: Number(process.env.DRY_EQUITY ?? '10000') || 10000,
    stateFile: process.env.STATE_FILE?.trim() || join(SCRIPT_DIR, '.bot-state.json'),
  };
  const once = process.env.ONCE === '1' || dryRun;

  const state = loadState(cfg.stateFile);
  log(
    `predicted-crypto-race-02 bot start dryRun=${dryRun} api=${cfg.apiUrl} ` +
      `commit8=${commit8} symbols=${SYMBOLS.map((s) => s.symbol).join(',')} poll=${cfg.pollSec}s`,
  );

  for (;;) {
    try {
      await tick(cfg, state);
    } catch (err) {
      log(`tick error: ${err.message}`);
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
