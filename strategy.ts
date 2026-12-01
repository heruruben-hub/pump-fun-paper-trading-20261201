// Dawn-sniper: a launch-timing paper-trading bot for the pump.fun bonding-curve replay.
//
// Observation from the dev window: most pump.fun coins die flat, and chasing a
// coin after it has already run only buys the top. The only repeatable edge is
// at the launch itself — buy in the first few slots after a curve is created,
// while its price is still near the create price, and be out within a few slots
// on a small take-profit or a small stop. So this bot watches every CreateEvent,
// scores the launch's opening tape, and either takes a small stake at once or
// drops the coin for good.
//
// Launch filter (my own cut): the creator must not have sold, the creator's own
// buy in the create slot must be at most 1 SOL, one or two other wallets must
// have piled in already (a launch bundled by many wallets in its first slots is
// a dump waiting to happen, and a launch nobody else touched is usually dead),
// real SOL must already be meaningful, and the price must not have already run
// away from its create price. Entries are decided from 1 slot after creation —
// the create slot itself is left alone — up to 3 slots after it.
//
// Exits: take profit at +10%, stop loss at -8%, a hard time limit of 10 slots,
// and an instant exit when the creator sells while a position is held. One buy
// of 0.05 SOL per coin, never averaged down.
//
// Deterministic by construction: no clock, no environment reads, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAgeSlots: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAgeSlots: number;
  /** SOL to put into one coin. */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for, SOL. */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot, SOL window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxEarlyBuyers: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minEarlyBuyers: number;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Price now over the create price, at most (fraction). */
  maxRunup: number;
  /** Slippage allowed on buys (bps); sells always go out wide open. */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (fraction). */
  takeProfit: number;
  /** Exit when it is worth this much under its cost (fraction). */
  stopLoss: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit at once when the creator sells while a position is held. */
  exitOnDevSell: boolean;
  /** Guardrail pacing: target fills over paceSeconds of block time. */
  fillTarget: number;
  paceSeconds: number;
  /** Split each buy into this many pieces while the fill count lags its pace. */
  lagSplit: number;
  /** Smallest buy piece worth sending, SOL. */
  minPieceSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 1,
  maxAgeSlots: 3,
  stakeSol: 0.05,
  minBuySol: 0.01,
  minRealSol: 0.3,
  maxRealSol: 30,
  minDevBuySol: 0,
  maxDevBuySol: 1.0,
  maxEarlyBuyers: 2,
  minEarlyBuyers: 1,
  skipDevSold: true,
  maxRunup: 10,
  buySlippageBps: 10_000,
  takeProfit: 0.1,
  stopLoss: 0.08,
  maxHoldSlots: 10,
  exitOnDevSell: true,
  fillTarget: 300,
  paceSeconds: 21600,
  lagSplit: 2,
  minPieceSol: 0.005,
};

const LAMPORTS = 1e9;
/** Curve fee on each side: protocol 95 bps + creator 30 bps fallback. */
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

interface Launch {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against them. */
  createVq: bigint;
  createVt: bigint;
  devBuyLamports: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  lastTradeSlot: number;
  /** Never buy it again (entered, filtered out, exited, or completed). */
  done: boolean;
  complete: boolean;
}

interface HeldCoin {
  openedSlot: number;
  txPaidLamports: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValueLamports(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, HeldCoin>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let nowBlockTime = 0;
  let myFills = 0;

  /** Split factor for buys now: lagSplit while the fill count lags its pace, else 1. */
  const splitNow = (): number => {
    if (firstBlockTime === null) return 1;
    const elapsed = Math.max(0, Math.min(p.paceSeconds, nowBlockTime - firstBlockTime));
    const due = (p.fillTarget * elapsed) / p.paceSeconds;
    return myFills < due ? p.lagSplit : 1;
  };

  const buyPieces = (mint: Pubkey, amountLamports: bigint, k: number, room: number): OrderInput[] => {
    let n = Math.max(1, Math.min(k, room));
    const minPiece = BigInt(Math.floor(p.minPieceSol * LAMPORTS));
    while (n > 1 && amountLamports / BigInt(n) < minPiece) n--;
    const piece = amountLamports / BigInt(n);
    const out: OrderInput[] = [];
    for (let i = 0; i < n; i++) {
      const amt = i === n - 1 ? amountLamports - piece * BigInt(n - 1) : piece;
      out.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: p.buySlippageBps });
    }
    return out;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;

      // --- Read the batch into launch records. ---
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (e.block_time > nowBlockTime) nowBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          launches.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            createVq: BigInt(e.virtual_quote_reserves),
            createVt: BigInt(e.virtual_token_reserves),
            devBuyLamports: 0n,
            devSold: false,
            buyers: new Set(),
            lastTradeSlot: e.slot,
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = launches.get(e.mint);
          if (c === undefined) continue;
          c.lastTradeSlot = e.slot;
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            if (isDev && e.slot === c.createSlot) c.devBuyLamports += BigInt(e.sol_amount);
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          }
        } else {
          const c = launches.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      // --- Fold fills in: track my fills, open held records, clear finished sells. ---
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') myFills++;
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaidLamports += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaidLamports: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: launches.get(f.mint)?.devSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) {
        let stillPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') stillPending = true;
        }
        if (!stillPending) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        let pending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint) pending = true;
        if (!state.positions.has(mint) && !selling.has(mint) && !pending) held.delete(mint);
      }
      const split = splitNow();

      // --- Exits first: take profit, stop loss, time limit, creator sold. ---
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = launches.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, txPaidLamports: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : (curve?.virtual_quote_reserves ?? 0n);
        const vt = mk ? BigInt(mk.virtual_token_reserves) : (curve?.virtual_token_reserves ?? 0n);
        if (vq <= 0n || vt <= 0n) continue;
        const value = sellValueLamports(BigInt(pos.token_amount), vq, vt) - tx;
        const basis = BigInt(pos.cost_lamports) + h.txPaidLamports;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(Math.round(p.takeProfit * 10_000)))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(Math.round(p.stopLoss * 10_000)))) exit = true;
        }
        if (now - h.openedSlot >= p.maxHoldSlots) exit = true;
        if (c !== undefined && p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // --- Entries: young launches that pass the rug filter, one buy each. ---
      let free = state.freeCashLamports();
      let openCount = state.committedPositionCount();
      const stake = BigInt(Math.floor(p.stakeSol * LAMPORTS));
      const minBuy = BigInt(Math.floor(p.minBuySol * LAMPORTS));
      for (const c of launches.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = now - c.createSlot;
        if (age > p.maxAgeSlots) {
          c.done = true;
          continue;
        }
        if (age < p.minAgeSlots) continue;
        if (openCount >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        // Rug filter.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(Math.floor(p.minRealSol * LAMPORTS)) || rq > BigInt(Math.floor(p.maxRealSol * LAMPORTS))) continue;
        if (c.devBuyLamports < BigInt(Math.floor(p.minDevBuySol * LAMPORTS)) || c.devBuyLamports > BigInt(Math.floor(p.maxDevBuySol * LAMPORTS))) continue;
        if (c.buyers.size < p.minEarlyBuyers || c.buyers.size > p.maxEarlyBuyers) continue;
        if (c.devSold && p.skipDevSold) {
          c.done = true;
          continue;
        }
        // Price must not have already run away from its create price.
        const runup = (curve.virtual_quote_reserves * c.createVt * BPS) / (curve.virtual_token_reserves * c.createVq);
        if (runup > BPS + BigInt(Math.round(p.maxRunup * 10_000))) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx * 6n) continue;
        const buys = buyPieces(c.mint, amount, split, cap - orders.length);
        orders.push(...buys);
        free -= amount + tx * BigInt(buys.length);
        c.done = true;
        openCount++;
      }
      return orders;
    },
  };
}
