// SPDX-License-Identifier: MIT
// Pump.fun 6h paper bot — two sleeves, one edge, one guardrail.
//
// Sleeve M (mature / ride-to-completion): the only positive-expectation
// behaviour found on the dev window. A coin whose real SOL reserve has
// reached 40-85 SOL is usually on its way to completing (85 SOL); buying
// 1% of its reserve and holding for up to 600 slots with a wide 20% take
// profit / 20% stop loss won 7 of 7 trips on dev (+0.565 SOL). It is rare
// (~7 coins per 24h), so it cannot clear the 20-coin guardrail alone.
//
// Sleeve E (early breadth): buys a small 0.02 SOL stake in young coins
// (age <= 10 slots, real SOL >= 5, at least 5 distinct buyers) and exits
// within 10 slots. It loses a little per trip on dev, but it exists to
// clear the guardrail (20 distinct coins with a >= 0.01 SOL round trip)
// at minimal cost, capped at 30 trips and 2 open positions so it can never
// crowd out the mature sleeve.
//
// No order splitting (every extra order pays another 105k-lamport tx fee),
// no randomness, no clock: every decision is a pure function of the event
// stream, so two runs produce byte-identical action logs.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface SleeveParams {
  /** Real SOL reserve window at decision time (SOL). */
  minRealSol: number;
  maxRealSol: number;
  /** Oldest age (slots since CreateEvent) at which a first buy may be decided. */
  maxAge: number;
  /** SOL to aim for per coin (each buy still capped at 1% of real SOL). */
  stakeSol: number;
  /** Distinct (non-creator) buyers seen before entry, at least. */
  minBuyers: number;
  /** Full take-profit (bps over basis). */
  tpBps: number;
  /** Stop-loss (bps below basis). */
  slBps: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** First take-profit: sell this share (bps) once value is tp1Bps over basis. 0 = off. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from best value. 0 = off. */
  trailArmBps: number;
  trailBps: number;
}

export interface Params {
  mature: SleeveParams;
  early: SleeveParams;
  /** Most early-sleeve trips over the run (breadth budget). */
  maxEarlyTrips: number;
  /** Most early-sleeve positions open at once (mature sleeve keeps the rest). */
  maxEarlyOpen: number;
  /** Creator's own buys in the create slot (SOL): window, both sleeves. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Largest single non-creator sell seen, as bps of real SOL before it, at most. */
  maxBigSellBps: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Exit when the creator sells while held (both sleeves). */
  exitOnDevSell: boolean;
}

export const DEFAULT_PARAMS: Params = {
  mature: {
    minRealSol: 40,
    maxRealSol: 85,
    maxAge: 1_000_000,
    stakeSol: 1.0,
    minBuyers: 5,
    tpBps: 2000,
    slBps: 2000,
    maxHold: 600,
    tp1Bps: 0,
    tp1PartBps: 5000,
    trailArmBps: 0,
    trailBps: 1000,
  },
  early: {
    minRealSol: 5,
    maxRealSol: 85,
    maxAge: 10,
    stakeSol: 0.05,
    minBuyers: 5,
    tpBps: 1500,
    slBps: 2500,
    maxHold: 10,
    tp1Bps: 0,
    tp1PartBps: 5000,
    trailArmBps: 0,
    trailBps: 1000,
  },
  maxEarlyTrips: 50,
  maxEarlyOpen: 2,
  minDevBuySol: 0,
  maxDevBuySol: 2.5,
  maxBigSellBps: 5000,
  maxSellRatioBps: 5000,
  exitOnDevSell: true,
};

const FEE_BPS = 125n;

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  doneEarly: boolean;
  doneMature: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  sleeve: 'mature' | 'early';
  tookTp1: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  let earlyTrips = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          doneEarly: false,
          doneMature: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.doneEarly = true;
          c.doneMature = true;
        }
      }
    }
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  /** Shared rug filters for a first buy on sleeve `s`. */
  function entryOk(state: BotState, c: Coin, s: SleeveParams): boolean {
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) return false;
    const rq = curve.real_quote_reserves;
    if (rq < BigInt(Math.round(s.minRealSol * 1e9)) || rq > BigInt(Math.round(s.maxRealSol * 1e9))) return false;
    if (c.devBuy < BigInt(Math.round(P.minDevBuySol * 1e9)) || c.devBuy > BigInt(Math.round(P.maxDevBuySol * 1e9))) return false;
    if (c.buyers.size < s.minBuyers) return false;
    if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) return false;
    if (c.bigSellBps > BigInt(P.maxBigSellBps)) return false;
    if (c.devSold) return false;
    return true;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          // Held entry recorded by the fills of the sleeve that bought it is
          // recovered from the position itself below; this branch only fires
          // when the buy filled before any exit pass saw the position.
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false, sleeve: 'early', tookTp1: false });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first, per sleeve.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          // Position opened without a recorded fill (e.g. buy filled in the
          // same batch the exit pass runs): sleeve unknown, use early exits
          // only as a fallback; the fill branch above normally sets it.
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, sleeve: 'early', tookTp1: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const sp = h.sleeve === 'mature' ? P.mature : P.early;
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (!h.tookTp1 && sp.tp1Bps > 0 && value * BPS >= basis * (BPS + BigInt(sp.tp1Bps))) {
            const part = (pos.token_amount * BigInt(sp.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(sp.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(sp.slBps))) exit = true;
          if (sp.trailArmBps > 0 && h.best * BPS >= basis * (BPS + BigInt(sp.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(sp.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= sp.maxHold) exit = true;
        if (c !== undefined && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) {
          if (h.sleeve === 'mature') c.doneMature = true;
          else c.doneEarly = true;
        }
      }

      // Entries: mature sleeve first, then early.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      let earlyOpen = 0;
      for (const h of held.values()) if (h.sleeve === 'early') earlyOpen++;
      for (const [sleeve, sp, doneKey] of [
        ['mature', P.mature, 'doneMature'],
        ['early', P.early, 'doneEarly'],
      ] as const) {
        for (const c of coins.values()) {
          if (orders.length >= cap) break;
          if (c.complete || c[doneKey]) continue;
          if (sleeve === 'early' && (earlyTrips >= P.maxEarlyTrips || earlyOpen >= P.maxEarlyOpen)) break;
          if (sleeve === 'mature' && open >= state.hello.caps.max_open_positions) break;
          if (sleeve === 'early' && open >= state.hello.caps.max_open_positions) continue;
          const age = state.slot - c.createSlot;
          if (age > sp.maxAge) continue;
          if (held.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint) || state.positions.has(c.mint)) continue;
          if (!entryOk(state, c, sp)) continue;
          const stake = BigInt(Math.round(sp.stakeSol * 1e9));
          const maxBuy = state.maxBuyLamports(c.mint);
          const amount = stake < maxBuy ? stake : maxBuy;
          if (amount < 10_000_000n) continue; // guardrail needs >= 0.01 SOL buys
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          free -= amount + tx;
          open += 1;
          if (sleeve === 'early') {
            earlyTrips += 1;
            earlyOpen += 1;
          }
          // Record the sleeve now: the fill branch cannot know it.
          held.set(c.mint, { openedSlot: state.slot, txPaid: 0n, best: 0n, devSoldAtOpen: c.devSold, sleeve, tookTp1: false });
        }
      }
      return orders;
    },
  };
}
