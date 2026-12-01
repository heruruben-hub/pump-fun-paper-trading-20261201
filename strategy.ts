// Surge-rider: a momentum paper-trading bot for the pump.fun bonding-curve replay.
//
// Idea: most pump.fun coins die flat, a few run hard. This bot only buys a coin
// after it has already proved buyers are piling in (rising price, net SOL inflow,
// several distinct buyers, no single wallet dominating), starts small, and only
// adds to the position while the price keeps stepping up. Losers are cut fast with
// a hard stop, winners are ridden with a trailing stop that arms once the position
// is up, and stale positions are closed on a time limit. Tiny probe round trips
// keep the run above the competition's minimum-coins guardrail when the main
// signal is quiet.
//
// Deterministic by construction: no clock, no environment reads, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback window for the entry signal, in slots. */
  entryWindow: number;
  /** Minimum net buy SOL (buys minus sells) over the entry window. */
  minNetSol: number;
  /** Minimum buy trades in the entry window. */
  minBuyTrades: number;
  /** Minimum distinct buying wallets in the entry window. */
  minBuyers: number;
  /** Buys must outnumber sells in SOL by at least this factor. */
  minBuySellRatio: number;
  /** Minimum price rise over the entry window (fraction). */
  minRise: number;
  /** Maximum price rise over the entry window: skip coins that already spiked. */
  maxRise: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Largest single buyer's share of window buy SOL. */
  maxTopBuyerShare: number;
  /** Real SOL reserves allowed at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Slots after the CreateEvent before an entry is allowed. */
  minAgeSlots: number;
  /** First buy of a position, SOL. */
  firstBuySol: number;
  /** Each pyramid add-on buy, SOL. */
  addBuySol: number;
  /** Most SOL in one position (first buy + adds). */
  maxStakeSol: number;
  /** Smallest buy worth sending, SOL. */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells always go out wide open. */
  buySlippageBps: number;
  /** Sell everything when close value falls this far below cost (fraction). */
  stopLoss: number;
  /** Trailing stop: sell when value falls this far below its peak (fraction). */
  trailDrop: number;
  /** The trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Fade window for the exit flow check, in slots. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below this (SOL). */
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Close a position after this many slots held... */
  maxHoldSlots: number;
  /** ...unless it is up at least this much (fraction of cost). */
  holdIfUp: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldownSlots: number;
  /** Most entries per coin over the whole run. */
  maxEntriesPerCoin: number;
  /** Add only once the price is at least this far above the last buy's price. */
  addPriceStep: number;
  /** Most momentum positions open at once (the rest of the open-position cap is for probes). */
  maxMainPositions: number;
  /** Guardrail pacing: target coins / fills scaled by elapsed block time over paceSeconds. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  /** Probe round-trip size, SOL. */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  entryWindow: 40,
  minNetSol: 0.5,
  minBuyTrades: 4,
  minBuyers: 4,
  minBuySellRatio: 2,
  minRise: 0.08,
  maxRise: 1.2,
  nearHigh: 0.95,
  maxTopBuyerShare: 0.6,
  minRealSol: 1,
  maxRealSol: 80,
  minAgeSlots: 120,
  firstBuySol: 0.05,
  addBuySol: 0.08,
  maxStakeSol: 0.5,
  minBuySol: 0.01,
  buySlippageBps: 2000,
  stopLoss: 0.15,
  trailDrop: 0.2,
  trailArm: 0.15,
  fadeWindow: 20,
  fadeNetSol: -0.3,
  bigSellSol: 2,
  maxHoldSlots: 1200,
  holdIfUp: 0.2,
  cooldownSlots: 120,
  maxEntriesPerCoin: 2,
  addPriceStep: 0.02,
  maxMainPositions: 4,
  targetCoins: 30,
  targetFills: 300,
  paceSeconds: 21600,
  probeSol: 0.012,
  maxProbes: 1,
  maxExposureSol: 6,
};

const LAMPORTS = 1e9;
/** Curve fee on each side: protocol 95 bps + creator 30 bps fallback. */
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface OpenPosition {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
  lastValueSol: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probe round trips in flight, by mint: false while the buy is pending, true while selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(p.entryWindow, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): CoinTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Price of a curve from its reserves (SOL per token). */
  const priceOf = (vq: bigint, vt: bigint): number =>
    vt > 0n ? Number(vq) / Number(vt) : 0;

  /** Net SOL flow (buys minus sells) on a tape over the last `w` slots. */
  const netFlow = (t: CoinTape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The entry signal: buyers piling in, price rising and holding near its high. */
  const entryOk = (t: CoinTape, now: number, realSol: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (t.created === null || now - t.created < p.minAgeSlots) return false;
    const from = now - p.entryWindow;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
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
    if (buys < p.minBuyTrades || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (sellSol > 0 && buySol < p.minBuySellRatio * sellSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const rise = last / startPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxTopBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      // Prune tapes to the lookback we still need.
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const hasPendingSell = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // --- Exits first: stop loss, trailing stop, fade, big sell, time limit. ---
      for (const [mint, h] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        // What the position is worth if sold now: bonding-curve payout minus curve fee and tx fee.
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValueSol) h.peakValueSol = value;
        h.lastValueSol = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValueSol >= cost * (1 + p.trailArm) && value < h.peakValueSol * (1 - p.trailDrop)) exit = true;
        if (!exit && netFlow(t, now, p.fadeWindow) < p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.openedSlot > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (hasPendingSell(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Probe round trips: sell the probe as soon as its buy has landed. ---
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // --- Entries and pyramid adds. ---
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - open.size;
      let exposure = 0;
      for (const [mint, h] of open) {
        exposure += Math.max(h.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = open.get(mint);
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntriesPerCoin || now - t.lastExit < p.cooldownSlots) continue;
          if (!entryOk(t, now, rqSol)) continue;
          want = Math.min(p.firstBuySol, p.maxStakeSol);
        } else {
          // Pyramid into strength only: the price stepped up from the last buy and
          // buyers are still flowing in.
          if (h.exiting || !h.filled || h.investedSol >= p.maxStakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastBuyPrice * (1 + p.addPriceStep)) continue;
          if (netFlow(t, now, p.entryWindow) < p.minNetSol) continue;
          if (rqSol > p.maxRealSol) continue;
          want = Math.min(p.addBuySol, p.maxStakeSol - h.investedSol);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlippageBps,
        });
        free -= amount + txSol;
        exposure += amount;
        if (h === undefined) {
          open.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            investedSol: amount,
            exiting: false,
            filled: false,
            lastBuyPrice: price,
            lastValueSol: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.investedSol += amount;
          h.lastBuyPrice = price;
        }
      }

      // --- Guardrail pacing: open a probe when fills or coins lag the pace. ---
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlippageBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
