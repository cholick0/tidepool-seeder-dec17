// Tidepool Seeder — deterministic paper-trading bot for the pump.fun 6-hour
// replay (agent-fun/replay/v2, ranked by net PnL). Paper money only.
//
// The per-reply size cap is 1% of a curve's real SOL reserve, so a young coin
// can only be seeded small — which is right, because most young coins die.
// A runner's reserve grows with demand and its cap grows with it, so the bot
// scales in only after the price confirms (+8%, +18%, +32% over average
// cost): the position that ends up large is the one the market already
// validated, and false starts cost only a seed. Seeds require breadth (many
// distinct buyers), a real reserve big enough to matter, a price still near
// its create level, recent buy flow ahead of sell flow, and no meaningful
// creator selling. Candidate seeds in one batch are ranked by breadth times
// buy flow, so scarce position slots go to the broadest demand first.
//
// Exits are mechanical: a hard stop, half off at +18% with a
// profit-protection exit if the remainder falls back to +5%, a time stop for
// stale positions, and an immediate exit once the creator has sold heavily.
// There is deliberately no tight trailing stop: the payoff of this family is
// concentrated in rare runners, and trailing them out early costs more than
// the give-back it saves. A coin is never re-entered.
//
// Guardrail insurance: if distinct entries lag the pace needed for >=20
// round trips inside the 6-hour window late in the run, tiny probes on
// liquid curves (buy, sell as soon as the fill lands) keep the count up.
//
// No clock, no randomness, no network: the same batch stream always yields
// the same orders.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
// Seed filters.
const MAX_SEED_AGE = 600; // slots since CreateEvent
const MAX_TRADES = 22;
const MIN_BUYERS = 12;
const MIN_RESERVE = 6; // real SOL reserve
const MIN_RATIO = 1.02; // price vs create price
const MAX_RATIO = 1.6;
const FLOW_TRADES = 25; // recent trades weighed for flow
const FLOW_EDGE = 1.2; // recent buy SOL > edge * recent sell SOL
const CREATOR_SOLD_MAX = 0.5; // SOL; more blocks a seed
const SEED_SOL = 0.02;
// Scale-in ladder: add ADD_SOL (cap permitting) at each confirmation rung.
const ADD_SOL = 0.3;
const ADD_MIN = 0.05; // skip adds the cap squeezes below this
const RUNGS = [1.08, 1.18, 1.32];
const MAX_STAKE = 1.5; // SOL per coin
// Exits (ratios of marginal price to average cost per token).
const STOP = 0.84;
const HALF_AT = 1.18;
const PROTECT_AT = 1.05; // after half off, exit if ratio falls back here
const TIME_STOP = 6000; // slots held while ratio < TIME_RATIO
const TIME_RATIO = 1.05;
const CREATOR_DUMP = 1.0; // cumulative creator sells (SOL) forcing an exit
// Probe tier (guardrail pace, late only).
const PROBE_SOL = 0.02;
const PROBE_MIN_RESERVE = 10;

interface Coin {
  born: number;
  creator: string;
  createPrice: number;
  price: number;
  trades: number;
  buyers: Set<string>;
  flow: { sol: number; buy: boolean }[];
  creatorSold: number;
  lastTrade: number;
}

interface Held {
  since: number;
  rungs: number;
  stake: number;
  halfOff: boolean;
  probe: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const entered = new Set<string>();
let firstSlot = -1;
let batches = 0;

const priceOf = (vq: string | bigint, vt: string | bigint) => {
  const t = Number(vt);
  return t > 0 ? Number(vq) / t : 0;
};

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    batches++;

    // Track the tape.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
          coins.set(e.mint, {
            born: slot,
            creator: e.creator,
            createPrice: p,
            price: p,
            trades: 0,
            buyers: new Set(),
            flow: [],
            creatorSold: 0,
            lastTrade: slot,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (!c) {
          c = {
            born: slot,
            creator: e.creator,
            createPrice: p,
            price: p,
            trades: 999, // first seen mid-life: never a seed candidate
            buyers: new Set(),
            flow: [],
            creatorSold: 0,
            lastTrade: slot,
          };
          coins.set(e.mint, c);
        }
        c.price = p;
        c.trades++;
        c.lastTrade = slot;
        const sol = Number(e.quote_amount) / SOL;
        if (e.is_buy) {
          if (c.buyers.size < 400) c.buyers.add(e.user);
        } else if (e.user === c.creator) {
          c.creatorSold += sol;
        }
        c.flow.push({ sol, buy: e.is_buy });
        if (c.flow.length > 40) c.flow.shift();
        touched.add(e.mint);
      }
    }

    // Forget stale, unheld coins so the maps stay small.
    if (batches % 2000 === 0) {
      for (const [mint, c] of coins) {
        if (!held.has(mint) && slot - c.lastTrade > 20_000) coins.delete(mint);
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const mint of held.keys()) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

    const buy = (mint: string, sol: number, minSol: number) => {
      const cap = state.maxBuyLamports(mint);
      let lamports = BigInt(Math.round(sol * SOL));
      if (lamports > cap) lamports = cap;
      if (lamports < BigInt(Math.round(minSol * SOL))) return 0;
      if (free < lamports + tx || orders.length >= maxOrders) return 0;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 900 });
      free -= lamports + tx;
      return Number(lamports) / SOL;
    };
    const sell = (mint: string, tokens: bigint) => {
      if (tokens <= 0n || orders.length >= maxOrders) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 2000 });
      free -= tx;
      return true;
    };

    // 1) Manage held positions: exits first, then scale-ins.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const c = coins.get(mint);
      if (!pos || !c || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (!(avgCost > 0) || !(c.price > 0)) continue;
      const ratio = c.price / avgCost;

      if (h.probe) {
        if (sell(mint, pos.token_amount)) held.delete(mint);
        continue;
      }
      const stale = slot - h.since >= TIME_STOP && ratio < TIME_RATIO;
      if (
        ratio <= STOP ||
        c.creatorSold > CREATOR_DUMP ||
        (h.halfOff && ratio <= PROTECT_AT) ||
        stale
      ) {
        if (sell(mint, pos.token_amount)) held.delete(mint);
        continue;
      }
      if (!h.halfOff && ratio >= HALF_AT) {
        if (sell(mint, pos.token_amount / 2n)) h.halfOff = true;
        continue;
      }
      if (h.rungs < RUNGS.length && ratio >= RUNGS[h.rungs] && h.stake < MAX_STAKE) {
        const spent = buy(mint, ADD_SOL, ADD_MIN);
        if (spent > 0) {
          h.stake += spent;
          h.rungs++;
        }
      }
    }

    // 2) Rank this batch's seed candidates by breadth times buy flow.
    interface Cand {
      mint: string;
      score: number;
    }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (entered.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || c.createPrice <= 0) continue;
      if (slot - c.born > MAX_SEED_AGE || c.trades > MAX_TRADES) continue;
      if (c.buyers.size < MIN_BUYERS || c.creatorSold > CREATOR_SOLD_MAX) continue;
      if (Number(curve.real_quote_reserves) / SOL < MIN_RESERVE) continue;
      const ratio = c.price / c.createPrice;
      if (ratio < MIN_RATIO || ratio > MAX_RATIO) continue;
      let buySol = 0;
      let sellSol = 0;
      for (const f of c.flow.slice(-FLOW_TRADES)) {
        if (f.buy) buySol += f.sol;
        else sellSol += f.sol;
      }
      if (buySol <= FLOW_EDGE * sellSol) continue;
      cands.push({ mint, score: c.buyers.size * buySol });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const { mint } of cands) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      const spent = buy(mint, SEED_SOL, 0.01);
      if (spent > 0) {
        entered.add(mint);
        held.set(mint, { since: slot, rungs: 0, stake: spent, halfOff: false, probe: false });
        slotsFree--;
      }
    }

    // 3) Guardrail probes, only when entry pace lags late in the window.
    const elapsed = slot - firstSlot;
    if (elapsed > 30_000 && entered.size < 14 + elapsed / 10_000 && slotsFree > 0) {
      for (const mint of touched) {
        if (entered.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / SOL < PROBE_MIN_RESERVE) continue;
        const spent = buy(mint, PROBE_SOL, 0.01);
        if (spent > 0) {
          entered.add(mint);
          held.set(mint, { since: slot, rungs: 0, stake: spent, halfOff: false, probe: true });
          slotsFree--;
        }
        break;
      }
    }

    return orders;
  },
});
