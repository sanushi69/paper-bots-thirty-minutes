// Two Dollars, One Replay: Paper Bots, Thirty Minutes
//
// A pump.fun bonding-curve replay bot (agent-fun/replay/v2, TypeScript, stdlib only).
// 10 SOL paper capital, max 5 open positions, no shorts/leverage, deterministic:
// no clock, no environment, no Math.random — every decision comes from the batch
// stream, so the two grading executions produce byte-identical action logs.
//
// Strategy (mode A, the entry): RIDE THE RUNNER.
// Dev-window data (24h, ~150 tradeable mints) shows the multi-x coins
// (13x, 7.4x, 5.1x, 3x) all suffer deep dips en route (median worst drawdown
// -68% after entry), so a tight stop-loss is what kills winners: this bot
// enters SMALL (0.1 SOL) on aged momentum (age >= 200 slots, accelerating net
// inflow, several distinct buyers, price near the window high), exits only on
// flow fade / a big sell / a trailing stop armed at +100%, never on a cost
// stop, and pyramids into new highs up to 1.5 SOL per coin. Losers cost 0.1
// SOL each; winners pay 5-13x on a pyramided stake. The dev window's 3
// completions are single-slot instant migrations no bot can enter, so dev PnL
// (-1.76 SOL) is a diagnostic, not a forecast: the prize is decided on the
// fresh 6-hour final window.
// FINAL (v2 won the pairwise gate; v3 patient exits and the v4 hybrid both
// scored worse on dev: v3 -1.86, v4 -2.55 vs v2 -1.76 SOL).
// Modes B (momentum pyramid) and C (early spray + completion ride) are kept in
// this file as the pairwise-gate candidates; MODE selects the one submitted.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

const MODE: "A" | "B" | "C" = "A";

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback
const BPS = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  adds: number;
}

interface Params {
  window: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  accel: number;
  nearHigh: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  initialSol: number;
  addSol: number;
  maxStakeSol: number;
  buySlipBps: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  fadeWindow: number;
  fadeNetSol: number;
  bigSellSol: number;
  maxHold: number;
  cooldown: number;
  maxEntries: number;
  pyramid: boolean;
  addRqSteps: number[]; // mode A: add as real reserves cross these levels
  addStep: number;
  sprayAge: number; // mode C: earliest age (slots) for a spray entry
  sprayMinBuys: number;
  sprayMinNet: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
}

const PARAMS: Record<"A" | "B" | "C", Params> = {
  A: {
    // Ride the runner (v2): the dev window's multi-x coins (13x, 7.4x, 5.1x, 3x)
    // all suffer deep dips en route (median worst drawdown -68% after entry),
    // so a tight stop-loss is what kills winners. Enter SMALL (0.1 SOL) on aged
    // momentum (age >= 200 slots, accelerating inflow, price near window high),
    // exit only on flow fade / a big sell / max hold — never on a cost stop —
    // and pyramid into new highs up to 1.5 SOL per coin. Losers cost 0.1 SOL
    // each; winners pay 5-13x on a pyramided stake.
    window: 30, minNetSol: 1, minBuys: 3, minBuyers: 5,
    minPriceUp: 0.05, maxPriceUp: 2.0, accel: 1, nearHigh: 0.95,
    minRqSol: 2, maxRqSol: 60, minAge: 200,
    initialSol: 0.1, addSol: 0.2, maxStakeSol: 1.5, buySlipBps: 1500,
    stopLoss: 0.9, trail: 0.5, trailArm: 1.0,
    fadeWindow: 30, fadeNetSol: 3, bigSellSol: 3,
    maxHold: 30000, cooldown: 150, maxEntries: 2, pyramid: true,
    addRqSteps: [], addStep: 0.5,
    sprayAge: 0, sprayMinBuys: 0, sprayMinNet: 0, holdIfUp: 0.5,
  },
  B: {
    window: 30, minNetSol: 1, minBuys: 3, minBuyers: 5,
    minPriceUp: 0.05, maxPriceUp: 1.5, accel: 1, nearHigh: 0.95,
    minRqSol: 2, maxRqSol: 60, minAge: 500,
    initialSol: 0.05, addSol: 0.2, maxStakeSol: 2.0, buySlipBps: 1500,
    stopLoss: 0.2, trail: 0.3, trailArm: 0.05,
    fadeWindow: 15, fadeNetSol: 1000, bigSellSol: 1000,
    maxHold: 1500, cooldown: 150, maxEntries: 2, pyramid: true,
    addRqSteps: [], addStep: 0,
    sprayAge: 0, sprayMinBuys: 0, sprayMinNet: 0, holdIfUp: 1000,
  },
  C: {
    window: 20, minNetSol: 0, minBuys: 2, minBuyers: 2,
    minPriceUp: 0, maxPriceUp: 3.0, accel: 0, nearHigh: 0.8,
    minRqSol: 0, maxRqSol: 82, minAge: 0,
    initialSol: 0.05, addSol: 0.15, maxStakeSol: 1.0, buySlipBps: 1500,
    stopLoss: 0.25, trail: 0.35, trailArm: 0.3,
    fadeWindow: 15, fadeNetSol: 3, bigSellSol: 3,
    maxHold: 20000, cooldown: 100, maxEntries: 3, pyramid: true,
    addRqSteps: [25, 45, 65], addStep: 0,
    sprayAge: 50, sprayMinBuys: 2, sprayMinNet: 0.01, holdIfUp: 1000,
  },
};

const p = PARAMS[MODE];

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let batchesSeen = 0;
interface Closed {
  mint: Pubkey;
  invested: number;
  proceeds: number;
  peakMult: number;
}
const closed: Closed[] = [];
// Proceeds of a position closed by the harness (complete/flatten/writeoff)
// are reported in later fills; track them by mint until the position vanishes.
const closeProceeds = new Map<Pubkey, number>();

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0) return 0;
  return Number(curve.virtual_quote_reserves) / vt;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Entry signal on a curve's tape at slot `now`. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
  if (t.created === null || now - t.created < p.minAge) return false;
  if (MODE === "C") {
    // Spray: any young curve with a little buy flow and a couple of buyers.
    if (now - t.created < p.sprayAge) return false;
    const from = now - p.window;
    let buys = 0;
    let net = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (tr.buy) {
        buys++;
        net += tr.sol;
        buyers.add(tr.user);
      } else {
        net -= tr.sol;
      }
    }
    return buys >= p.sprayMinBuys && buyers.size >= 2 && net >= p.sprayMinNet;
  }
  const from = now - p.window;
  const mid = now - p.window / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
  if (buySol - sellSol < p.minNetSol) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < p.minPriceUp || up > p.maxPriceUp) return false;
  if (last < high * p.nearHigh) return false;
  if (netNew <= 0 || netNew < p.accel * netOld) return false;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > buySol) return false; // single buyer must not dominate (share cap = 1.0)
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    batchesSeen++;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === "filled" && !f.client_id.startsWith("_")) {
        myFills++;
        myCoins.add(f.mint);
        if (f.side === "sell") {
          closeProceeds.set(f.mint, (closeProceeds.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
        }
      }
      if (f.status === "filled" && f.client_id.startsWith("_")) {
        // Harness close (complete/flatten/writeoff): record proceeds by mint.
        closeProceeds.set(f.mint, (closeProceeds.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
      }
    }
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === "TradeEvent") {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
      }
    }
    // Prune old tape entries (keep window + fade lookback + margin).
    const keep = Math.max(p.window, p.fadeWindow) + 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // ---- Exits first. ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) {
            t.lastExit = now;
            const proceeds = closeProceeds.get(mint) ?? 0;
            closeProceeds.delete(mint);
            closed.push({ mint, invested: h.invested, proceeds, peakMult: h.peakValue / Math.max(h.invested, 1e-9) });
          } else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      let exit = h.exiting;
      const t = tapeOf(mint);
      // Near completion (rq >= 75): hold on — migration is the payoff, do not
      // let a fade or a trailing stop shake the position out.
      const riding = rqSol >= 75;
      if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
      if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
      if (!exit && !riding && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
      if (!exit && !riding && bigSell.has(mint)) exit = true;
      if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingByMint.has(mint)) {
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === "sell") sellPending = true;
        }
        if (sellPending) continue;
      }
      if (orders.length >= cap) break;
      orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // ---- Entries and pyramid adds. ----
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = priceOf(curve);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0) continue;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        if (!entrySignal(t, now, rqSol)) continue;
        want = Math.min(p.initialSol, p.maxStakeSol);
      } else {
        // Pyramid into strength only: price at/above the last add, net SOL
        // still flowing in, and (mode A/C) real reserves crossing the next rung.
        if (!p.pyramid || h.exiting || !h.filled || h.invested >= p.maxStakeSol - 0.005) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        if (flow(t, now, p.window) < 0) continue;
        if (p.addRqSteps.length > 0) {
          const nextRung = p.addRqSteps[h.adds];
          if (nextRung === undefined || rqSol < nextRung) continue;
          want = Math.min(p.addSol, p.maxStakeSol - h.invested);
        } else {
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          want = Math.min(p.addSol, p.maxStakeSol - h.invested);
        }
      }
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, want, 6 - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < 0.01) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: "buy", mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now, peakValue: 0, invested: amount, exiting: false,
          filled: false, lastAddPrice: price, lastValue: 0, adds: 0,
        });
        t.entries++;
        slotsLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
        h.adds++;
      }
    }
    return orders;
  },

  onDone(state: BotState) {
    const cash = Number(state.cash) / LAMPORTS;
    let inv = 0;
    let proc = 0;
    let wins = 0;
    let big = 0;
    const mults = closed.map((c) => {
      inv += c.invested;
      proc += c.proceeds;
      const m = c.proceeds / Math.max(c.invested, 1e-9);
      if (m > 1) wins++;
      if (m > 2) big++;
      return m;
    });
    mults.sort((a, b) => a - b);
    const med = mults.length ? mults[Math.floor(mults.length / 2)] : 0;
    console.error(
      `[done] mode=${MODE} batches=${batchesSeen} fills=${myFills} coins=${myCoins.size} ` +
        `cash=${cash.toFixed(4)} SOL positions=${state.positions.size} ` +
        `closed=${closed.length} winRate=${closed.length ? (wins / closed.length).toFixed(2) : "n/a"} ` +
        `mult>2x=${big} medianMult=${med.toFixed(2)} invested=${inv.toFixed(2)} proceeds=${proc.toFixed(2)}`,
    );
  },
});
