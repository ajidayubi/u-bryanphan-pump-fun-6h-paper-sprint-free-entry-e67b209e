// Selective momentum scalper for the pumpfun-replay/v2 harness.
//
// Lesson baked in from the previous sprint entry: hundreds of small momentum
// round trips bleed curve+tx fees (about 2.5% per round trip) faster than a
// 31% win rate can repay. This bot therefore trades rarely and bigger:
// at most 28 buys in the whole window, 0.20 SOL stake (clamped to the
// harness size cap), and only when early price momentum and buy-dominated
// flow confirm each other on a coin with real liquidity. Exits are quick
// and mechanical. Everything is decided from replay events only -- no
// clock, no environment, no randomness -- so two runs agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables -------------------------------------------------------------
const STAKE_LAMPORTS = 200_000_000n; // 0.15 SOL per buy
const MIN_STAKE_LAMPORTS = 30_000_000n; // skip dust-sized capped orders
const MAX_BUYS = 28; // whole-window trade budget (guardrail needs >= 20 coins)
const MAX_OPEN = 5;
const MIN_BUY_SPACING_SLOTS = 170; // spread entries over the window
const TAKE_PROFIT = 1.10; // sell all at +18% over cost
const STOP_LOSS = 0.94; // sell all at -8% under cost
const TRAIL_ARM = 1.07; // trailing stop arms at +12%
const TRAIL_DROP = 0.96; // ...and exits on a 6% fall from the peak ratio
const MAX_HOLD_SLOTS = 500;
const STALE_SLOTS = 300; // no trades on the coin for this long -> exit
const LOSS_PAUSE_SLOTS = 800; // after 3 losing exits in a row
const SLIPPAGE_BPS = 1000;

interface TradeTick {
  slot: number;
  price: number; // lamports per token, from virtual reserves
  isBuy: boolean;
  sol: number; // SOL amount of the trade
  user: string;
}

interface Coin {
  ticks: TradeTick[]; // last 24 trades
  trades: number;
  refPrice: number; // price at the 3rd observed trade (early reference)
  lastSlot: number;
  bought: boolean;
  entrySlot: number;
  peakRatio: number;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let totalBuys = 0;
let lastBuySlot = -1_000_000;
let pauseUntilSlot = -1;
let lossStreak = 0;
const entryCost = new Map<string, bigint>(); // mint -> cost lamports when first seen held

function priceOf(vQuote: string, vToken: string): number {
  const vt = Number(BigInt(vToken));
  if (vt <= 0) return 0;
  return Number(BigInt(vQuote)) / vt;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // ---- ingest events ----------------------------------------------------
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      let coin = coins.get(ev.mint);
      if (!coin) {
        coin = {
          ticks: [],
          trades: 0,
          refPrice: 0,
          lastSlot: slot,
          bought: false,
          entrySlot: -1,
          peakRatio: 1,
          sellPending: false,
        };
        coins.set(ev.mint, coin);
      }
      const price = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      coin.trades += 1;
      coin.lastSlot = slot;
      if (coin.trades === 3) coin.refPrice = price;
      coin.ticks.push({
        slot,
        price,
        isBuy: ev.is_buy,
        sol: Number(BigInt(ev.quote_amount)) / 1e9,
        user: ev.user,
      });
      if (coin.ticks.length > 24) coin.ticks.shift();
      touched.add(ev.mint);
    }

    // ---- learn from fills: loss streaks -----------------------------------
    for (const fill of batch.fills) {
      if (fill.side !== 'sell' || fill.status !== 'filled') continue;
      const cost = entryCost.get(fill.mint);
      if (cost !== undefined && !fill.client_id.startsWith('_')) {
        const got = BigInt(fill.quote_lamports);
        if (got < cost) {
          lossStreak += 1;
          if (lossStreak >= 3) {
            pauseUntilSlot = slot + LOSS_PAUSE_SLOTS;
            lossStreak = 0;
          }
        } else {
          lossStreak = 0;
        }
        entryCost.delete(fill.mint);
      }
    }

    // ---- exits -------------------------------------------------------------
    for (const [mint, holding] of state.positions) {
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete || coin.sellPending) continue;
      if (!entryCost.has(mint)) entryCost.set(mint, holding.cost_lamports);
      if (coin.entrySlot < 0) coin.entrySlot = slot;
      const curPrice =
        Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
      const costPrice =
        Number(holding.cost_lamports) / Math.max(1, Number(holding.token_amount));
      if (costPrice <= 0) continue;
      const ratio = curPrice / costPrice;
      if (ratio > coin.peakRatio) coin.peakRatio = ratio;
      const held = slot - coin.entrySlot;
      const stale = slot - coin.lastSlot > STALE_SLOTS;
      const trailHit = coin.peakRatio >= TRAIL_ARM && ratio <= coin.peakRatio * TRAIL_DROP;
      if (
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        trailHit ||
        held > MAX_HOLD_SLOTS ||
        stale
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        coin.sellPending = true;
      }
    }

    // ---- entries -----------------------------------------------------------
    const pendingBuys = [...state.pending.values()].filter(
      (p) => p.order.side === 'buy',
    ).length;
    const openCount = state.positions.size + pendingBuys;
    // Late in the window, relax so the >=20-coin guardrail is safely met.
    const late = elapsed > 20000 && totalBuys < 24;
    const minMomentum = late ? 1.15 : 1.25;
    const maxMomentum = 1.9;
    const minBuyShare = late ? 0.7 : 0.8;
    const minBuyers = late ? 6 : 8;

    if (
      totalBuys < MAX_BUYS &&
      openCount < MAX_OPEN &&
      slot >= pauseUntilSlot &&
      slot - lastBuySlot >= MIN_BUY_SPACING_SLOTS &&
      orders.length < 8
    ) {
      interface Candidate {
        mint: string;
        score: number;
        stake: bigint;
      }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        const coin = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || coin.bought) continue;
        if (state.positions.has(mint)) continue;
        if (coin.trades < 10 || coin.trades > 70) continue;
        if (coin.refPrice <= 0 || coin.ticks.length < 10) continue;
        const last = coin.ticks[coin.ticks.length - 1];
        const momentum = last.price / coin.refPrice;
        if (momentum < minMomentum || momentum > maxMomentum) continue;
        // Still rising over the recent ticks, but not vertical.
        const recent = coin.ticks.slice(-6);
        const recentMove = last.price / recent[0].price;
        if (recentMove < 1.02 || recentMove > 1.35) continue;
        // Buy-dominated flow with breadth.
        let buySol = 0;
        let totalSol = 0;
        const buyers = new Set<string>();
        for (const t of coin.ticks) {
          totalSol += t.sol;
          if (t.isBuy) {
            buySol += t.sol;
            buyers.add(t.user);
          }
        }
        if (totalSol <= 0) continue;
        const buyShare = buySol / totalSol;
        if (buyShare < minBuyShare || buyers.size < minBuyers) continue;
        // Liquidity: real reserve at least 8 SOL so the size cap and
        // slippage stay sane.
        if (curve.real_quote_reserves < 8n * LAMPORTS_PER_SOL) continue;
        const cap = state.maxBuyLamports(mint);
        let stake = STAKE_LAMPORTS;
        const capStake = (cap * 9n) / 10n;
        if (stake > capStake) stake = capStake;
        if (stake < MIN_STAKE_LAMPORTS) continue;
        if (stake > state.cash / 4n) continue;
        candidates.push({ mint, score: buyShare * momentum, stake });
      }
      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );
      if (candidates.length > 0) {
        const best = candidates[0];
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: best.stake,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        const coin = coins.get(best.mint)!;
        coin.bought = true;
        coin.entrySlot = slot;
        coin.peakRatio = 1;
        totalBuys += 1;
        lastBuySlot = slot;
      }
    }

    return orders;
  },
});
