// BTC Ledger — guarded trend with a profit ratchet.
//
// The market: 1 BTC of paper money, three alts (ETH, SOL, RAY) quoted in BTC on 15-minute candles, 0.3% a
// side, every order at least 20% of total holdings. The score is F x (1 - D): the final BTC times one minus
// the worst drawdown of the equity curve, measured from the running peak, which never resets.
//
// What the data says, measured on the kit's practice window and on 23 further windows (the same alts' real
// recorded paths crossed with real and reversed BTC paths, plus block resamples and reshapes of the
// practice window): the ratio alt/BTC has no persistent drift between 15 minutes and 12 hours; its
// 15-minute reversal is worth about 12 bps against a 60 bps round trip; and every alt's +7-10% over the
// practice window was BTC's own -11% dollar move, not an alt trend. So the default state is cash, the entry
// bar is a trend confirmed on a 12-hour span, and one position is held at the market's smallest size: a
// wrong call costs the book under 1%. A ratchet stops the bot for the rest of the window once the book has
// given back more than 0.8% from its peak, which caps the drawdown the score multiplies by. An entry needs
// one filled trade of its own to be ranked at all, so if nothing has filled by the last third of the window
// the bot takes a 20% position for one step and closes it.
//
// The bot is told no balance, so it keeps a book that mirrors the market rules exactly:
//   - a buy of N% spends floor(E * N / 100) at the next candle's open of that asset, less 0.3%
//   - a sell of N% sells floor(E * N / 100) worth at the latest close, capped at the position
//   - an order whose asset has no candle at the next step, or decided on the last step, never fills
//   - a buy's spend may not exceed the BTC balance less the spends of buys still waiting
// Fills land before the next step's first line, so a pending order is applied provisionally when the next
// step starts (at the asset's last close) and corrected with the true open when that asset's line arrives,
// or rolled back when the line never comes. No randomness anywhere: two runs give the same answers.

const QTY = 10n ** 12n;
const FEE = 9970n;
const BPS = 10000n;
const STEP = 900000;
const U = ['ETH', 'SOL', 'RAY'];
const START = 1000000000000n;

const afterFee = (x) => (x * FEE) / BPS;
const value = (q, p) => (q * p) / QTY;

const HOLD = '{"action":"hold"}';

// --- parameters ---
const P = {
  fast: 6,          // fast EMA span, in 15-minute steps (90 minutes)
  slow: 48,         // slow EMA span (12 hours)
  zIn: 0.3,         // open when the basket's trend z reaches this ...
  zFull: 1.5,       // ... and take the largest size when it reaches this
  zOut: -0.5,       // leave when the basket's trend z falls below this
  sizeMin: 20,      // the smallest order the market takes
  sizeMax: 20,      // one position at the market's minimum
  trail: 0.03,      // trailing stop from the highest close since the fill
  ratchet: 0.008,   // stop trading for good once the book gives back this much from its peak
  cool: 4,          // steps between orders on one asset
  minSteps: 144,    // no entry before this many candles are read (36 hours of history)
  forceStep: 284,   // by this step, make sure the entry has a filled trade of its own
};

// --- the mirrored book ---
const book = {
  btc: START,
  qty: new Map(U.map((a) => [a, 0n])),
  last: new Map(),
  peak: START,
  dead: false,
};
const ind = new Map(U.map((a) => [a, { fast: null, slow: null, variance: 0, prev: null, n: 0, cool: 0, high: 0 }]));
const orders = [];    // decided at this step, not yet applied
const applied = [];   // applied provisionally at this step's start, awaiting the true open
let stepT = null;
let stepNo = 0;
let traded = false;
let forcedAt = -1;

function applyFill(order, open) {
  order.before = { btc: book.btc, qty: book.qty.get(order.asset) };
  const s = ind.get(order.asset);
  if (order.side === 'buy') {
    const q = (afterFee(order.amount) * QTY) / open;
    if (q === 0n) { order.before = null; return false; }
    book.btc -= order.amount;
    book.qty.set(order.asset, book.qty.get(order.asset) + q);
    s.high = Number(open) / 1e12;
  } else {
    book.btc += afterFee(value(order.amount, open));
    book.qty.set(order.asset, book.qty.get(order.asset) - order.amount);
    if (book.qty.get(order.asset) === 0n) s.high = 0;
  }
  return true;
}

function rollback(order) {
  if (!order.before) return;
  book.btc = order.before.btc;
  book.qty.set(order.asset, order.before.qty);
  if (order.side === 'buy' && book.qty.get(order.asset) === 0n) ind.get(order.asset).high = 0;
  order.before = null;
}

function equity() {
  let e = book.btc;
  for (const a of U) {
    const q = book.qty.get(a);
    if (q > 0n) e += value(q, book.last.get(a));
  }
  return e;
}

/** One candle line in, one decision line out. Never throws: an unreadable line is answered with a hold. */
function decide(line) {
  let c;
  try { c = JSON.parse(line); } catch { return HOLD; }
  if (c === null || typeof c !== 'object') return HOLD;
  const asset = c.asset;
  const t = c.t;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || !U.includes(asset)) return HOLD;
  let open, close;
  try { open = BigInt(c.open); close = BigInt(c.close); } catch { return HOLD; }
  if (open <= 0n || close <= 0n) return HOLD;

  // a new step: every order decided at the previous one fills at this step's opens, before any line of this step
  if (t !== stepT) {
    for (const o of applied) rollback(o);   // its asset's line never came: the replay rejected that order
    applied.length = 0;
    stepT = t;
    stepNo += 1;
    for (const o of orders) {
      const px = book.last.get(o.asset);
      if (px === undefined) continue;
      if (applyFill(o, px)) applied.push(o);
    }
    orders.length = 0;
  }
  // this asset's own pending fill: correct it with the true open, or roll it back
  for (let i = applied.length - 1; i >= 0; i--) {
    if (applied[i].asset !== asset) continue;
    const o = applied[i];
    applied.splice(i, 1);
    if (t === o.t + STEP) { rollback(o); if (applyFill(o, open)) traded = true; } else rollback(o);
  }

  book.last.set(asset, close);

  // --- trend on this asset's close series ---
  const s = ind.get(asset);
  const px = Number(close) / 1e12;
  if (s.prev !== null) {
    const r = Math.log(px / s.prev);
    s.variance = s.variance === 0 ? r * r : 0.94 * s.variance + 0.06 * r * r;
    s.fast = s.fast === null ? px : s.fast + (2 / (P.fast + 1)) * (px - s.fast);
    s.slow = s.slow === null ? px : s.slow + (2 / (P.slow + 1)) * (px - s.slow);
  } else {
    s.fast = px;
    s.slow = px;
  }
  s.prev = px;
  s.n += 1;
  if (s.cool > 0) s.cool -= 1;
  if (s.high > 0 && px > s.high) s.high = px;

  // --- the book's own equity and its ratchet ---
  const e = equity();
  if (e > book.peak) book.peak = e;
  if (Number(book.peak - e) / Number(book.peak) > P.ratchet) book.dead = true;

  // --- each asset's trend strength, averaged into the basket's ---
  const z = {};
  let basket = 0;
  let ready = true;
  for (const a of U) {
    const x = ind.get(a);
    const warmed = x.n >= P.slow && x.variance > 0 && x.fast !== null && x.slow !== null;
    if (!warmed) ready = false;
    z[a] = warmed ? Math.log(x.fast / x.slow) / (Math.sqrt(x.variance) * Math.sqrt(P.slow)) : 0;
    basket += z[a] / U.length;
  }
  let leader = U[0];
  for (const a of U) if (z[a] > z[leader]) leader = a;

  const held = book.qty.get(asset);
  const cur = held > 0n ? value(held, close) : 0n;
  const heldPct = (Number(cur) / Number(e)) * 100;

  let target = 0;
  let targetAsset = asset;
  if (held > 0n) {
    const stopped = s.high > 0 && px < s.high * (1 - P.trail);
    if (book.dead || stopped || !ready || basket < P.zOut) {
      target = 0;
    } else {
      target = Math.min(P.sizeMax, Math.max(P.sizeMin, Math.round(heldPct / 20) * 20));
      targetAsset = asset;
    }
  } else if (ready && !book.dead && stepNo >= P.minSteps && basket >= P.zIn && leader === asset) {
    const want = Math.min(1, (basket - P.zIn) / (P.zFull - P.zIn));
    target = Math.min(P.sizeMax, Math.max(P.sizeMin, Math.round((want * 100) / 20) * 20));
    targetAsset = asset;
  }

  // --- an entry with no filled trade of its own ranks below every entry that traded ---
  // stepNo is 1-based (k + 1): an order decided at stepNo 287 fills at step 288's opens, one decided at 288 never fills
  if (!traded && stepNo >= P.forceStep && stepNo <= 286 && held === 0n) {
    const spend = (e * 20n) / 100n;
    if (spend > 0n && spend <= book.btc) {
      orders.push({ asset, side: 'buy', amount: spend, t });
      forcedAt = stepNo;
      return '{"action":"buy","pct":20}';
    }
  }
  if (forcedAt >= 0 && stepNo === forcedAt + 1 && held > 0n) {
    orders.push({ asset, side: 'sell', amount: held, t });
    forcedAt = -1;
    return '{"action":"sell","pct":100}';
  }

  if (s.cool > 0) return HOLD;
  if (orders.some((o) => o.asset === asset)) return HOLD;

  // a position the target has dropped must always be closed: the market sells the whole position when a sell
  // asks for more than it holds, so a shrunk position can always be exited (a gap gate alone would strand it)
  if (target === 0 && held > 0n) {
    orders.push({ asset, side: 'sell', amount: held, t });
    s.cool = P.cool;
    return '{"action":"sell","pct":100}';
  }

  const gap = targetAsset === asset ? (target - heldPct) / 100 : 0;

  if (gap >= 0.19) {
    const waiting = orders.reduce((acc, o) => (o.side === 'buy' ? acc + o.amount : acc), 0n);
    const avail = book.btc - waiting;
    let pct = Math.min(100, Math.max(P.sizeMin, Math.round(gap * 100)));
    pct = Math.min(pct, Math.floor((Number(avail) / Number(e)) * 100));
    if (pct < P.sizeMin) return HOLD;
    const spend = (e * BigInt(pct)) / 100n;
    if (spend === 0n || spend > avail) return HOLD;
    orders.push({ asset, side: 'buy', amount: spend, t });
    s.cool = P.cool;
    return `{"action":"buy","pct":${pct}}`;
  }
  if (gap <= -0.19 && held > 0n) {
    const pct = Math.min(100, Math.max(P.sizeMin, Math.round(-gap * 100)));
    const want = (e * BigInt(pct)) / 100n;
    const q = (want * QTY) / close;
    if (q === 0n) return HOLD;
    orders.push({ asset, side: 'sell', amount: q >= held ? held : q, t });
    s.cool = P.cool;
    return `{"action":"sell","pct":${pct}}`;
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line (the replay
 * never sends one), an empty line is a line, and a last line with no newline is yielded too. Each is
 * answered before the next is read on, in lockstep.
 */
async function* stdinLines() {
  let rest = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // wait for the pipe to take the answer before reading on: one line out per line in, in lockstep
  if (!process.stdout.write(`${decide(line)}\n`)) await new Promise((resolve) => process.stdout.once('drain', resolve));
}
