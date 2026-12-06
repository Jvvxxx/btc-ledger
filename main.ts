// BTC Ledger bot: slow multi-horizon momentum with drawdown control.
//
// Idea: the score is final BTC x (1 - worst drawdown), so the bot wants to be
// invested through sustained uptrends and flat through sustained downtrends,
// while trading rarely (a 0.3% fee per fill plus the 20% minimum trade size
// punishes churn) and never riding a deep drawdown. Short-horizon signals are
// avoided on purpose: 15-minute candle-to-candle returns are slightly
// mean-reverting, so a bot that chases single candles whipsaws itself to
// death (the kit's momentum baseline scores ~0.62 for exactly this reason).
// Instead the bot reads slow momentum (returns over several hours), enters
// only when the trend and the broad market agree, sizes each asset to a fixed
// share of total holdings, and cuts everything when its own equity falls too
// far from its peak.
//
// The bot keeps an exact shadow ledger (BigInt, the same integer math as the
// rules: floor divisions, 0.3% fee, fills at the next candle's open) so it
// always knows its BTC balance, its positions, and what is still waiting to
// fill. Signals are computed from log closes as floats; only the ledger is
// exact, and only the ledger affects sizing. No randomness anywhere: two runs
// on the same candles give identical decisions.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// exactly one JSON decision per line on stdout, nothing else on either
// stream. A decision is {"action":"hold"} or {"action":"buy","pct":N} /
// {"action":"sell","pct":N} with N a whole number 20..100 (percent of total
// holdings). Orders fill at the asset's next candle open; an order on the
// last step never fills.

// ---- tunable parameters (swept locally on the practice window) ----
const P = {
  LB1: 8, // short lookback, steps (2h)
  LB2: 48, // long lookback, steps (12h)
  BUY: 0.01, // enter when mean log return over the lookbacks exceeds this
  SELL: -0.02, // exit when the long log return falls below this
  TARGET: 33, // target share of total holdings per asset, percent
  DD_GUARD: 0.02, // liquidate everything if equity falls this far from peak
  PAUSE: 24, // steps to stay flat after the guard trips
  STOP: 0.05, // per-asset trailing stop: exit if close falls this far below its peak since entry
  COOLDOWN: 8, // steps to wait after trading an asset before trading it again
  W2: 0.5, // weight of the long lookback in the signal (1 = long only)
  NO_BUY_AFTER: 276, // stop opening new positions this many steps in
  REGIME: -0.005, // broad-market gate: mean long return across assets must exceed this to buy
};

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START = PBTC;
const HOLD = '{"action":"hold"}\n';

const value = (q: bigint, p: bigint): bigint => (q * p) / (10n ** 12n);
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // buy: spend in pBTC; sell: quantity in 1e-12 units
  t: number; // t of the line the order was decided on
}

interface AssetState {
  closes: number[]; // log closes, one per step seen
  qty: bigint;
  pending: Pending | null;
  peakSinceEntry: number; // highest log close while holding, -Infinity when flat
  lastTradeStep: number;
}

const assets = new Map<string, AssetState>();
let btc = START; // shadow BTC balance (pBTC)
let reservedBuy = 0n; // spend of buy orders still waiting to fill
let lastT = -1;
let stepIdx = -1;
let peakEquity = 1; // peak of shadow equity, in BTC (float)
let guardUntilStep = -1;

function assetState(a: string): AssetState {
  let s = assets.get(a);
  if (s === undefined) {
    s = { closes: [], qty: 0n, pending: null, peakSinceEntry: -Infinity, lastTradeStep: -1000 };
    assets.set(a, s);
  }
  return s;
}

/** Shadow total holdings E as a float (BTC), for sizing and the guard. */
function equityFloat(latest: Map<string, bigint>): number {
  let e = Number(btc) / 1e12;
  for (const [a, s] of assets) {
    if (s.qty > 0n) e += Number(value(s.qty, latest.get(a) ?? 0n)) / 1e12;
  }
  return e;
}

/** Exact shadow total holdings E in pBTC (BigInt), for pct math. */
function equityExact(latest: Map<string, bigint>): bigint {
  let e = btc;
  for (const [a, s] of assets) {
    if (s.qty > 0n) e += value(s.qty, latest.get(a) ?? 0n);
  }
  return e;
}

const latestClose = new Map<string, bigint>();

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const tt = t as number;
  const o = BigInt(open as string);
  const k = BigInt(close as string);
  const s = assetState(a);

  // New step when t advances (lines arrive ETH, SOL, RAY per step).
  if (tt !== lastT) {
    lastT = tt;
    stepIdx += 1;
  }

  // Apply (or drop) this asset's pending order: it filled at this candle's
  // open when this is the very next step; a later line means it was
  // rejected (no candle at the next step) and nothing changed.
  if (s.pending !== null) {
    if (tt === s.pending.t + STEP_MS) {
      if (s.pending.side === 'buy') {
        const q = (afterFee(s.pending.amount) * (10n ** 12n)) / o;
        if (q > 0n) {
          btc -= s.pending.amount;
          reservedBuy -= s.pending.amount;
          s.qty += q;
          s.peakSinceEntry = Math.log(Number(k));
        } else {
          reservedBuy -= s.pending.amount; // zero-qty fill: rejected, takes no BTC
        }
      } else {
        const gross = value(s.pending.amount, o);
        btc += afterFee(gross);
        s.qty -= s.pending.amount;
        if (s.qty === 0n) s.peakSinceEntry = -Infinity;
      }
    } else {
      // Stale pending order: it never filled.
      if (s.pending.side === 'buy') reservedBuy -= s.pending.amount;
    }
    s.pending = null;
  }

  latestClose.set(a, k);
  const logClose = Math.log(Number(k));
  s.closes.push(logClose);
  if (s.qty > 0n && logClose > s.peakSinceEntry) s.peakSinceEntry = logClose;

  const n = s.closes.length;
  if (n <= P.LB2) return HOLD; // warm-up: need the full long lookback

  const ret = (lb: number): number => s.closes[n - 1] - s.closes[n - 1 - lb];
  const r1 = ret(P.LB1);
  const r2 = ret(P.LB2);
  const sig = (1 - P.W2) * r1 + P.W2 * r2;

  // Broad-market regime: mean long return across assets with enough history.
  let regimeSum = 0;
  let regimeN = 0;
  for (const [, o2] of assets) {
    if (o2.closes.length > P.LB2) {
      regimeSum += o2.closes[o2.closes.length - 1] - o2.closes[o2.closes.length - 1 - P.LB2];
      regimeN += 1;
    }
  }
  const regime = regimeN > 0 ? regimeSum / regimeN : 0;

  const E = equityExact(latestClose);
  const Ef = equityFloat(latestClose);
  if (Ef > peakEquity) peakEquity = Ef;
  const dd = 1 - Ef / peakEquity;
  // The guard is edge-triggered: once it trips, liquidate, pause, and reset
  // the peak to the post-liquidation level. (Measuring the drawdown against
  // the all-time peak forever would re-trip every step while flat, since
  // flat equity can never climb back to the old peak.)
  const guardTripped = dd > P.DD_GUARD || stepIdx <= guardUntilStep;

  const posValue = s.qty > 0n ? value(s.qty, k) : 0n;
  const posShare = E > 0n ? Number((posValue * 10000n) / E) / 100 : 0; // percent of E

  // Target share for this asset.
  let target = posShare; // default: hold
  const stopHit = s.qty > 0n && s.peakSinceEntry > -Infinity && logClose < s.peakSinceEntry + Math.log(1 - P.STOP);
  // Exit on a long-trend reversal only: short pullbacks (r1 dipping while
  // r2 stays positive) must not shake the bot out of a rally.
  if (guardTripped) {
    target = 0;
    if (dd > P.DD_GUARD && stepIdx > guardUntilStep) {
      guardUntilStep = stepIdx + P.PAUSE;
      peakEquity = Ef; // re-base the guard at the post-liquidation level
    }
  } else if (r2 < P.SELL || stopHit) {
    target = 0;
  } else if (sig > P.BUY && r1 > 0 && r2 > 0 && regime > P.REGIME && stepIdx < P.NO_BUY_AFTER) {
    // Entry needs both horizons to agree: the short move and the long trend.
    target = P.TARGET;
  }

  // Execute toward the target, in whole percent of E, min 20.
  if (target > posShare + 5) {
    // Buys wait out the cooldown after any trade on this asset (no top-up churn).
    if (stepIdx - s.lastTradeStep < P.COOLDOWN) return HOLD;
    // Buy: spend is capped by BTC actually available (balance less buys waiting).
    const avail = btc - reservedBuy;
    let pct = Math.round(target - posShare);
    if (pct < 20) pct = 20;
    if (pct > 100) pct = 100;
    const spend = (E * BigInt(pct)) / 100n;
    if (spend > avail) {
      pct = Number((avail * 100n) / E);
      if (pct < 20) return HOLD;
    }
    s.pending = { side: 'buy', amount: (E * BigInt(pct)) / 100n, t: tt };
    reservedBuy += s.pending.amount;
    s.lastTradeStep = stepIdx;
    return `{"action":"buy","pct":${pct}}\n`;
  }
  if (target < posShare - 5 && s.qty > 0n) {
    let pct = Math.round(posShare - target);
    if (pct < 20) pct = 20; // selling more than held closes the whole position
    if (pct > 100) pct = 100;
    const want = (E * BigInt(pct)) / 100n;
    let q = (want * (10n ** 12n)) / k;
    if (q === 0n) return HOLD;
    if (q > s.qty) q = s.qty;
    s.pending = { side: 'sell', amount: q, t: tt };
    s.lastTradeStep = stepIdx;
    return `{"action":"sell","pct":${pct}}\n`;
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
