// solana-paper-sprint: a deterministic paper-trading bot for make.fun's
// `solana-bars-1h` template (protocol agent-fun/bars-replay/v1, bars-forward-72h,
// ranked by net_pnl). Paper money only; no real funds are traded.
//
// Strategy — trend-filtered cross-sectional momentum with a stop-loss:
//   * Every 4 bars it re-ranks the universe by trailing 12-bar return and
//     holds the top 3 symbols whose latest close sits above their 48-bar
//     simple moving average (a trend filter that keeps it out of falling
//     names) and whose trailing return is positive — in a broad sell-off it
//     would rather hold cash than chase the least-bad loser. A symbol with
//     no 12-bar history or no 48-bar average is not ranked. Ties keep
//     universe order (Array.prototype.sort is stable).
//   * The short 12-bar lookback and 4-bar rebalance catch the fast rotations
//     a 72-bar final window actually contains; a 24-bar lookback reacts a
//     full day late on a 3-day window.
//   * It sells every held symbol that leaves the target, in full. Because a
//     sell's proceeds only land at the next bar's open and never fund a buy
//     in the same reply, the buys for a rebalance that sold anything are sent
//     on the next batch, once the cash is actually there.
//   * Buys split the cash evenly over the symbols entering, each capped at
//     caps.max_weight_bps of equity, and skipped below the minimum notional.
//   * Every batch it also checks a stop-loss: a position whose current value
//     has fallen to 92% or less of its cost (fees included) is sold in full.
//     The stop is what keeps a bad rotation from eating the account, and it
//     also guarantees trade flow toward the 8-trade minimum.
//   * Nothing here reads the clock, the environment or an unseeded random:
//     the same bars always produce the same orders, so the two graded runs
//     agree byte for byte. All money math is bigint; closes are compared
//     exactly by cross-multiplication, never by float division.
//
// The wire protocol is spoken directly (no vendored SDK): one JSON line per
// message on stdin, exactly one reply line per batch on stdout, diagnostics
// on stderr only.

import { createInterface } from "node:readline";

// ---- protocol types (agent-fun/bars-replay/v1) ---------------------------

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: "hello";
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: {
    fee_bps: number;
    slippage_bps: number;
    min_notional_quote_units: string;
  };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

interface Done {
  type: "done";
  seq: number;
  reason: string;
  account: Account;
}

type BuyOrder = {
  side: "buy";
  client_id: string;
  symbol: string;
  notional_quote_units: string;
  max_slippage_bps: number;
};

type SellOrder = {
  side: "sell";
  client_id: string;
  symbol: string;
  qty: string;
  max_slippage_bps: number;
};

type Order = BuyOrder | SellOrder;

// ---- strategy parameters -------------------------------------------------

const LOOKBACK_BARS = 12; // trailing-return window
const TREND_BARS = 48; // simple-moving-average window for the trend filter
const REBALANCE_EVERY = 4; // bars between rebalances
const TOP_N = 3; // symbols held at most
const STOP_LOSS_NUM = 92; // sell when value <= 92% of cost
const STOP_LOSS_DEN = 100;
const MAX_SLIPPAGE_BPS = 500; // 5%: wide enough for 1h memecoin gaps, tight enough to skip wild opens
const BPS = 10_000n;

// ---- state ---------------------------------------------------------------

let hello: Hello | null = null;
let warmupBars = 0;
let seq = -1;
let cash = 0n;
let equity = 0n;
/** Held positions by symbol: quantity at the symbol's qty_scale and cost incl. fees. */
const positions = new Map<string, { qty: bigint; cost: bigint }>();
/** Each universe symbol's latest close as of every batch so far (null before its first bar). */
const history = new Map<string, (bigint | null)[]>();
let nextRebalance = TREND_BARS;
/** Symbols to buy on this batch, chosen on the rebalance bar before it (whose sells have now filled). */
let entering: string[] | null = null;
let nextClientId = 1;
let buysSent = 0;
let sellsSent = 0;

function clientId(): string {
  return `o${nextClientId++}`;
}

function symbolInfo(symbol: string): HelloSymbol {
  return hello!.symbols.find((s) => s.symbol === symbol)!;
}

function closeOf(symbol: string): bigint | null {
  const closes = history.get(symbol);
  if (!closes || closes.length === 0) return null;
  return closes[closes.length - 1];
}

/** What `qty` of the symbol is worth at its latest close, in quote units. */
function valueOf(symbol: string, qty: bigint): bigint {
  const price = closeOf(symbol);
  if (price === null) return 0n;
  const info = symbolInfo(symbol);
  return (
    (qty * price * 10n ** BigInt(hello!.capital.quote_scale)) /
    10n ** BigInt(info.qty_scale + info.price_scale)
  );
}

/** The top TOP_N symbols by trailing 12-bar return among those above their 48-bar SMA. */
function targetSymbols(currentSeq: number): string[] {
  const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const { symbol } of hello!.symbols) {
    const closes = history.get(symbol)!;
    const now = closes[currentSeq];
    const then = closes[currentSeq - LOOKBACK_BARS];
    if (now === null || now === undefined || then === null || then === undefined) continue;
    // Trend filter: latest close above its 48-bar simple moving average.
    let sum = 0n;
    let count = 0;
    for (let i = currentSeq - TREND_BARS + 1; i <= currentSeq; i++) {
      const c = closes[i];
      if (c === null || c === undefined) break;
      sum += c;
      count++;
    }
    if (count < TREND_BARS) continue;
    if (now * BigInt(TREND_BARS) <= sum) continue;
    // Positive-momentum gate: no entry when even the best names are falling.
    if (now <= then) continue;
    ranked.push({ symbol, now, then });
  }
  // now_a / then_a > now_b / then_b, exactly; stable sort keeps universe order on ties.
  ranked.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  return ranked.slice(0, TOP_N).map((x) => x.symbol);
}

function buyOrders(symbols: readonly string[]): BuyOrder[] {
  const { caps, fees } = hello!;
  const room = TOP_N - positions.size;
  const coming = symbols
    .filter((s) => !positions.has(s) && closeOf(s) !== null)
    .slice(0, room > 0 ? room : 0);
  if (coming.length === 0) return [];
  const even = cash / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice <= 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({
    side: "buy" as const,
    client_id: clientId(),
    symbol,
    notional_quote_units: slice.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

/** Full-quantity sells for every held symbol whose value has fallen to the stop level. */
function stopLossOrders(): SellOrder[] {
  const orders: SellOrder[] = [];
  for (const [symbol, p] of positions) {
    if (p.cost <= 0n) continue;
    const value = valueOf(symbol, p.qty);
    if (value * BigInt(STOP_LOSS_DEN) <= p.cost * BigInt(STOP_LOSS_NUM)) {
      orders.push({
        side: "sell",
        client_id: clientId(),
        symbol,
        qty: p.qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function onBatch(batch: Batch): Order[] {
  // Record this batch's closes first: every decision below reads them.
  for (const { symbol } of hello!.symbols) {
    const closes = history.get(symbol) ?? [];
    const bar = batch.bars.find((b) => b.symbol === symbol);
    closes.push(bar ? BigInt(bar.c) : null);
    history.set(symbol, closes);
  }
  seq = batch.seq;
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions.clear();
  for (const p of batch.account.positions) {
    positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  }

  // Warm-up batches build history only; any order decided on one is rejected.
  if (warmupBars > 0 && seq < warmupBars) return [];

  // Stop-loss first: it fires on any batch, rebalance or not.
  const stops = stopLossOrders();
  if (stops.length > 0) {
    sellsSent += stops.length;
    return stops;
  }

  // Buys deferred from the previous batch's rebalance sells: the proceeds
  // have now landed in cash.
  if (entering !== null) {
    const orders = buyOrders(entering);
    entering = null;
    buysSent += orders.length;
    return orders;
  }

  if (seq < nextRebalance) return [];
  nextRebalance = seq + REBALANCE_EVERY;

  const want = targetSymbols(seq);
  const sells: SellOrder[] = [...positions]
    .filter(([symbol]) => !want.includes(symbol))
    .map(([symbol, p]) => ({
      side: "sell" as const,
      client_id: clientId(),
      symbol,
      qty: p.qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }));
  if (sells.length === 0) {
    const orders = buyOrders(want);
    buysSent += orders.length;
    return orders;
  }
  // Sells go out now; the buys for the same target wait one batch so they
  // can be funded by the proceeds.
  entering = want;
  sellsSent += sells.length;
  return sells;
}

// ---- wire loop -----------------------------------------------------------

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on("line", (line: string) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line) as Hello | Batch | Done;
  if (msg.type === "hello") {
    hello = msg;
    warmupBars = msg.warmup_bars ?? 0;
    nextRebalance = Math.max(TREND_BARS, warmupBars);
    for (const { symbol } of msg.symbols) history.set(symbol, []);
    return;
  }
  if (msg.type === "batch") {
    const orders = onBatch(msg);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
    return;
  }
  if (msg.type === "done") {
    const start = BigInt(hello!.capital.quote_units);
    const end = BigInt(msg.account.equity_quote_units);
    const pnl = end - start;
    process.stderr.write(
      `done: batches=${msg.seq} buys=${buysSent} sells=${sellsSent} ` +
        `start=${start} end=${end} pnl=${pnl}\n`,
    );
    rl.close();
  }
});
