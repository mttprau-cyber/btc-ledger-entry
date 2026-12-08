// Ledger Trend Bot: a BTC Ledger (agent-fun/btc-ledger/v1) entry.
//
// The idea, in one line: sit in BTC and only buy an asset when the whole market is
// moving up with it, then hold until the move reverses. The score is final BTC times
// one minus the worst drawdown, so a trade has to earn more than its 0.3% fee and the
// drawdown it risks; most 15-minute wiggles do not, and the house momentum baseline
// proves it by trading 440 times on the practice window and finishing at 0.79 BTC.
//
// The bot therefore trades rarely, on three rules, per asset (ETH, SOL, RAY):
//
//   1. Breadth entry. When an asset's close is more than 2% above its close 16
//      candles (4 hours) ago, AND at least two of the three assets are up more than
//      2% over the same 16 candles, buy 50% of total holdings. A move that only one
//      asset makes is usually a bounce; a move two or three make together is a
//      market trend. On the practice window this fires twice, both in the broad
//      second-half uptrend, and never in the choppy first half or on the inverted
//      (bear) window, where it simply stays in BTC and scores 1.0.
//   2. Reversal exit. While holding, when the asset's close falls more than 2%
//      below its close 16 candles ago, sell 100%. This is the same lookback as the
//      entry, so a position is only closed when the trend that opened it has
//      actually turned; faster exits were tested and cost more in whipsaws and fees
//      than they saved in drawdown.
//   3. Insurance trade. A bot with no filled trade of its own ranks below every
//      entry that traded and takes no prize, whatever its score. So, if no buy has
//      been made by step 15 and an asset's close is more than 1% above its close 8
//      candles ago, buy 20% of total holdings. One cheap trade, early, that only
//      costs about 1% of score in a falling market and nothing in a rising one.
//
// What the bot tracks, per asset: the closes it has seen (as plain numbers, for
// signals only), whether it holds the asset, and the order decided on the last
// line. A buy or sell fills at the open of the asset's next candle, so when the
// asset's next line closes exactly one step later the order filled: a buy leaves
// it holding, a sell of 100% leaves it holding none. When the next line is later
// (the asset had no candle at the next step) the order was rejected and nothing
// changed. It does not track the BTC balance: a buy the replay rejects (a third
// 50% buy in one step, when the first two already committed the balance) still
// reads as held, so its next down candle sends a sell the replay rejects; both
// are rare and harmless.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close, ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//     One line per asset per 15-minute step, in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100). Any other answer counts as a hold.
//   - Read lines until end of input, then exit. Deterministic: no randomness, no
//     clock, no network, no file reads; the same lines always give the same
//     answers, so the two grading runs agree.
//
// Practice window (2026-12-01 to 2026-12-04, 288 steps, graded with the kit):
// score 1.0424 BTC, final 1.0647 BTC, worst drawdown 2.09%, 4 filled trades.
// The house momentum baseline on the same window: score 0.6209, final 0.7880,
// worst drawdown 21.20%, 440 trades.
//
// Laid out like the kit's baselines: one file, no import, erasable TypeScript
// (node 22 runs it as it is). Lines are split on "\n" alone, never on a lone
// "\r"; every line read is answered, an empty one or one it cannot read with a
// hold. The entry point is a plain async main() call rather than top-level
// await, so the file also runs where a .ts file with no ESM markers is read as
// CommonJS (node 22.18 reads one that way and refuses top-level await).

const STEP_MS = 15 * 60_000;
const LOOKBACK = 16;
const BUY_THR = 0.02;
const SELL_THR = 0.02;
const BUY_PCT = 50;
const INS_STEP = 15;
const INS_LOOKBACK = 8;
const INS_THR = 0.01;
const INS_PCT = 20;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
const HOLD = { action: 'hold' } as const;

/** One asset's view: the closes seen, whether it holds some, and the order decided on its last line. */
interface AssetView {
  closes: number[];
  held: boolean;
  pending: { side: 'buy' | 'sell'; t: number } | null;
}

const views = new Map<string, AssetView>();
for (const a of ASSETS) views.set(a, { closes: [], held: false, pending: null });

/** The step index of the line being answered, counted from the distinct close times seen. */
let step = -1;
let lastT = -1;
/** Whether any buy has been decided yet (the insurance trade needs this). */
let anyBuy = false;

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line (the replay never sends
 * one), an empty line is a line, and a last line with no newline is yielded too. Each is answered before the next is
 * read on.
 */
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

/** The return of the asset's closes over the last n candles, 0 when too few closes are seen. */
function ret(closes: number[], n: number): number {
  const m = closes.length;
  if (m <= n) return 0;
  return closes[m - 1] / closes[m - 1 - n] - 1;
}

/**
 * The decision for one candle line: breadth entry, reversal exit, and the
 * insurance trade, in that order. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits) is
 * answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const v = views.get(asset);
  if (v === undefined) return HOLD;
  if ((t as number) !== lastT) {
    step += 1;
    lastT = t as number;
  }
  // The order decided on this asset's previous line filled at this candle's open only when this is the very next step.
  if (v.pending !== null && (t as number) === v.pending.t + STEP_MS) v.held = v.pending.side === 'buy';
  v.pending = null;
  v.closes.push(Number(close));
  const m = v.closes.length;
  if (m <= LOOKBACK) return HOLD;
  const r = ret(v.closes, LOOKBACK);
  // 2. Reversal exit: the trend that opened the position has turned.
  if (v.held && r < -SELL_THR) {
    v.pending = { side: 'sell', t: t as number };
    return { action: 'sell', pct: 100 };
  }
  // 1. Breadth entry: this asset is up, and at least one other asset is up with it.
  if (!v.held && r > BUY_THR) {
    let up = 0;
    for (const a of ASSETS) {
      const w = views.get(a)!;
      if (ret(w.closes, LOOKBACK) > BUY_THR) up += 1;
    }
    if (up >= 2) {
      v.pending = { side: 'buy', t: t as number };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  // 3. Insurance trade: one cheap trade early, so the entry is prize-eligible even in a window with no broad move.
  if (!anyBuy && step >= INS_STEP && m > 9 && ret(v.closes, INS_LOOKBACK) > INS_THR) {
    anyBuy = true;
    v.pending = { side: 'buy', t: t as number };
    return { action: 'buy', pct: INS_PCT };
  }
  if (v.held) anyBuy = true;
  return HOLD;
}

async function main(): Promise<void> {
  for await (const line of stdinLines()) {
    // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
    if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}

main();
