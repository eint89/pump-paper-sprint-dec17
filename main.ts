// Deterministic paper-trading bot for the agent-fun/replay/v2 protocol.
//
// What the dev replay taught, and what this bot therefore does:
//
// Fresh bonding-curve coins are a lottery distribution: the median coin
// loses most of its value within the hour, while a small minority runs
// many multiples. Chasing the loudest momentum (the obvious strategy)
// buys local tops again and again and bleeds fees. The expectancy sits
// instead in taking one early, fixed-size ticket on many coins at the
// moment each first proves real demand -- its real SOL reserve crossing a
// threshold for the first time -- then cutting losers mechanically and
// letting winners run under a wide trailing stop with no take-profit cap.
//
// Rules, exactly:
//   * One entry per coin, ever. The trigger is the first batch where the
//     coin's real reserve is at or above the crossing threshold, the coin
//     is young, its creator has not sold, and recent flow is not already
//     dominated by sellers. If no position slot is free at that moment,
//     the coin is skipped for good; late entries are where expectancy
//     goes to die.
//   * Size is one order at the harness cap for that curve (a fixed small
//     fraction of real reserve), bounded by a SOL ceiling. No averaging
//     up, no averaging down.
//   * Exits: hard stop, wide trailing stop once a trade is well in
//     profit, a long time stop, and a dead-coin exit when trading stops.
//     Nothing caps a winner early.
//   * A drawdown brake halves size, then halts new entries, so a bad
//     window cannot compound. A pacing rule takes small scout tickets if
//     distinct round trips fall behind guardrail pace.
//
// The bot is a pure function of the harness stream: no clock, no
// randomness, no network, no files. Same stream in, same orders out.

import { createInterface } from 'node:readline';

const SOL = 1_000_000_000;

// Parameters were swept on the published dev window and its stress
// resamples, then rounded toward plateau middles: the scored window is a
// future six hours nobody has seen, so a knife-edge optimum is a liability.
const P = {
  crossSol: 4, // first real-reserve crossing (SOL) that triggers entry
  crossMaxAgeSlots: 6000, // older than this at crossing: skip
  crossMinAgeSlots: 800, // younger than this at crossing: bundled launch, skip
  maxRealSol: 80, // already near completion at first sight: skip
  minBuyers: 4, // distinct buyers in the flow window at crossing
  flowWindowSlots: 220,
  maxSellShare: 0.45, // sell volume share of flow that vetoes entry
  creatorSellVeto: true,
  sizeCeilingSol: 0.55, // per-position ceiling; the curve cap usually binds
  stopLoss: -0.12,
  trailArm: 0.15, // trailing stop arms at this peak gain
  trailGiveback: 0.1, // exit this far below the peak once armed
  timeStopSlots: 5200,
  deadSlots: 1000, // no trades for this long and not winning: exit
  drawdownBrake: 0.14,
  drawdownHalt: 0.28,
  neededRoundTrips: 22, // guardrail is 20 distinct coins; keep a margin
  scoutSol: 0.02,
  scoutCrossSol: 3,
  slippageBps: 700,
  maxBuyers: 8, // more buyers than this at crossing: already crowded
  maxFlowSol: 4, // buy volume (SOL) in the window above this: already hot
};

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface Mark {
  slot: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  complete: boolean;
  realQuote: number;
  price: number;
  marks: Mark[];
  creatorSold: boolean;
  lastTradeSlot: number;
  crossed: boolean; // crossing already evaluated (taken or skipped)
  scoutCrossed: boolean;
}

interface Position {
  mint: string;
  tokens: bigint;
  costLamports: number;
  entrySlot: number;
  peakPrice: number;
  scout: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pending = new Map<string, { mint: string; side: string; slot: number }>();
const scoutIntent = new Map<string, boolean>();
const roundTripped = new Set<string>();
const watching = new Set<Coin>();
const everEntered = new Set<string>();

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let cashLamports = 10 * SOL;
let startSlot: number | null = null;
let orderSeq = 0;
let peakEquity = 10 * SOL;

function num(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: '',
      createdSlot: slot,
      complete: false,
      realQuote: 0,
      price: 0,
      marks: [],
      creatorSold: false,
      lastTradeSlot: slot,
      crossed: false,
      scoutCrossed: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function flowOf(c: Coin, slot: number): { buySol: number; sellSol: number; buyers: number } {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  const cut = slot - P.flowWindowSlots;
  for (const m of c.marks) {
    if (m.slot < cut) continue;
    buySol += m.buySol;
    sellSol += m.sellSol;
    if (m.buyer) buyers.add(m.buyer);
  }
  return { buySol, sellSol, buyers: buyers.size };
}

function equityLamports(): number {
  let eq = cashLamports;
  for (const pos of positions.values()) {
    const c = coins.get(pos.mint);
    if (c && c.price > 0) eq += Number(pos.tokens) * c.price * 0.985;
    else eq += pos.costLamports;
  }
  return eq;
}

function pendingFor(mint: string): boolean {
  for (const p of pending.values()) if (p.mint === mint) return true;
  return false;
}

function decide(slot: number, freshCrossings: Coin[], freshScouts: Coin[]): Order[] {
  const orders: Order[] = [];
  const txFee = 105_000;
  let freeCash = cashLamports;

  const equity = equityLamports();
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const sizeScale = drawdown > P.drawdownBrake ? 0.5 : 1;

  const pushBuy = (c: Coin, lamports: number): boolean => {
    const cap = Math.floor((c.realQuote * caps.max_order_bps_of_real_reserve) / 10_000);
    const amount = Math.min(Math.floor(lamports), cap);
    if (amount < 10_000_000) return false;
    if (freeCash < amount + txFee) return false;
    if (orders.length >= caps.max_orders_per_batch) return false;
    orderSeq += 1;
    const id = `b${orderSeq}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: c.mint,
      quote_lamports: String(amount),
      max_slippage_bps: P.slippageBps,
    });
    pending.set(id, { mint: c.mint, side: 'buy', slot });
    freeCash -= amount + txFee;
    return true;
  };

  const pushSellAll = (pos: Position): boolean => {
    if (orders.length >= caps.max_orders_per_batch || pos.tokens <= 0n) return false;
    orderSeq += 1;
    const id = `s${orderSeq}`;
    orders.push({
      side: 'sell',
      client_id: id,
      mint: pos.mint,
      token_amount: pos.tokens.toString(),
      max_slippage_bps: P.slippageBps,
    });
    pending.set(id, { mint: pos.mint, side: 'sell', slot });
    if (pos.costLamports >= 10_000_000) roundTripped.add(pos.mint);
    return true;
  };

  // ---- exits ----
  for (const pos of [...positions.values()]) {
    const c = coins.get(pos.mint);
    if (!c || c.complete || pendingFor(pos.mint)) continue;
    if (c.price > pos.peakPrice) pos.peakPrice = c.price;
    const avgEntry = pos.tokens > 0n ? pos.costLamports / Number(pos.tokens) : 0;
    const gain = avgEntry > 0 && c.price > 0 ? c.price / avgEntry - 1 : 0;
    const peakGain = avgEntry > 0 ? pos.peakPrice / avgEntry - 1 : 0;
    const held = slot - pos.entrySlot;

    let exit = false;
    if (gain <= P.stopLoss) exit = true;
    else if (peakGain >= P.trailArm && c.price < pos.peakPrice * (1 - P.trailGiveback)) exit = true;
    else if (held > P.timeStopSlots) exit = true;
    else if (slot - c.lastTradeSlot > P.deadSlots && gain < 0.05) exit = true;
    else if (pos.scout && held > 700) exit = true;
    if (exit) {
      pushSellAll(pos);
      continue;
    }
  }

  // ---- entries: only coins crossing on this very batch ----
  const pendingBuys = [...pending.values()].filter((p) => p.side === 'buy' && !positions.has(p.mint)).length;
  let slotsFree = caps.max_open_positions - positions.size - pendingBuys;
  if (slotsFree <= 0 || drawdown > P.drawdownHalt) return orders;

  const elapsed = startSlot === null ? 0 : slot - startSlot;
  const expected = (elapsed / 54_000) * P.neededRoundTrips;
  const behind =
    elapsed > 6000 &&
    roundTripped.size + positions.size < P.neededRoundTrips &&
    roundTripped.size + positions.size < expected * 0.55;

  // Strongest reserve first when several coins cross in one batch.
  for (const c of [...watching]) {
    if (c.complete || c.realQuote / SOL < P.crossSol * 0.7) {
      watching.delete(c);
      continue;
    }
    if (slot - c.createdSlot >= P.crossMinAgeSlots && c.realQuote / SOL >= P.crossSol) {
      watching.delete(c);
      c.crossed = true;
      freshCrossings.push(c);
    }
  }
  const ranked = [...freshCrossings].sort(
    (a, b) => b.realQuote - a.realQuote || (a.mint < b.mint ? -1 : 1),
  );
  for (const c of ranked) {
    if (slotsFree <= 0) break;
    if (positions.has(c.mint) || pendingFor(c.mint) || c.complete) continue;
    if (slot - c.createdSlot > P.crossMaxAgeSlots) continue;
    if (slot - c.createdSlot < P.crossMinAgeSlots) continue;
    if (c.realQuote / SOL > P.maxRealSol) continue;
    if (P.creatorSellVeto && c.creatorSold) continue;
    const f = flowOf(c, slot);
    if (f.buyers < P.minBuyers || f.buyers > P.maxBuyers) continue;
    if (f.buySol > P.maxFlowSol) continue;
    const total = f.buySol + f.sellSol;
    if (total > 0 && f.sellSol / total > P.maxSellShare) continue;
    if (pushBuy(c, P.sizeCeilingSol * SOL * sizeScale)) {
      slotsFree -= 1;
      scoutIntent.set(c.mint, false);
      everEntered.add(c.mint);
    }
  }

  // Scout tickets only to protect the distinct-coin guardrail.
  if (behind && slotsFree > 0) {
    const scoutPool = [...coins.values()]
      .filter(
        (c) =>
          !c.complete &&
          !positions.has(c.mint) &&
          !pendingFor(c.mint) &&
          !everEntered.has(c.mint) &&
          c.realQuote / SOL >= P.scoutCrossSol &&
          slot - c.createdSlot >= P.crossMinAgeSlots &&
          slot - c.lastTradeSlot < 900,
      )
      .sort((a, b) => b.realQuote - a.realQuote || (a.mint < b.mint ? -1 : 1));
    for (const c of scoutPool) {
      if (slotsFree <= 0) break;
      if (positions.has(c.mint) || pendingFor(c.mint) || c.complete) continue;
      if (P.creatorSellVeto && c.creatorSold) continue;
      if (slot - c.createdSlot < P.crossMinAgeSlots) continue;
      if (pushBuy(c, P.scoutSol * SOL)) {
        slotsFree -= 1;
        scoutIntent.set(c.mint, true);
        everEntered.add(c.mint);
      }
    }
  }
  return orders;
}

function handleBatch(msg: any): Order[] {
  const slot = num(msg.slot);
  if (startSlot === null) startSlot = slot;
  const freshCrossings: Coin[] = [];
  const freshScouts: Coin[] = [];

  const noteReserve = (c: Coin): void => {
    const realSol = c.realQuote / SOL;
    if (!c.scoutCrossed && realSol >= P.scoutCrossSol) {
      c.scoutCrossed = true;
      freshScouts.push(c);
    }
    if (!c.crossed && realSol >= P.crossSol) {
      // The trigger is the combined condition (reserve crossed AND old
      // enough), evaluated in decide(); here we only remember the coin.
      watching.add(c);
    }
  };

  for (const e of msg.events ?? []) {
    const c = getCoin(e.mint, slot);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator ?? e.user ?? '';
      c.createdSlot = slot;
      const vq = num(e.virtual_quote_reserves ?? e.virtual_sol_reserves);
      const vt = num(e.virtual_token_reserves);
      c.price = vt > 0 ? vq / vt : 0;
      c.realQuote = 0;
    } else if (e.event === 'TradeEvent') {
      const vq = num(e.virtual_quote_reserves ?? e.virtual_sol_reserves);
      const vt = num(e.virtual_token_reserves);
      c.realQuote = num(e.real_quote_reserves ?? e.real_sol_reserves);
      c.price = vt > 0 ? vq / vt : c.price;
      c.lastTradeSlot = slot;
      const sol = num(e.quote_amount ?? e.sol_amount) / SOL;
      const isBuy = !!e.is_buy;
      if (!isBuy && c.creator && e.user === c.creator) c.creatorSold = true;
      c.marks.push({ slot, buySol: isBuy ? sol : 0, sellSol: isBuy ? 0 : sol, buyer: isBuy ? String(e.user ?? '') : null });
      const cut = slot - P.flowWindowSlots - 40;
      let i = 0;
      while (i < c.marks.length && c.marks[i].slot < cut) i++;
      if (i > 0) c.marks.splice(0, i);
      noteReserve(c);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  for (const m of msg.marks ?? []) {
    const c = getCoin(m.mint, slot);
    const vq = num(m.virtual_quote_reserves);
    const vt = num(m.virtual_token_reserves);
    c.realQuote = num(m.real_quote_reserves);
    if (vt > 0) c.price = vq / vt;
    noteReserve(c);
  }

  if (msg.account) {
    cashLamports = num(msg.account.cash_lamports);
    const seen = new Set<string>();
    for (const p of msg.account.positions ?? []) {
      seen.add(p.mint);
      const tokens = BigInt(p.token_amount ?? '0');
      const existing = positions.get(p.mint);
      if (existing) {
        existing.tokens = tokens;
        existing.costLamports = num(p.cost_lamports);
      } else if (tokens > 0n) {
        const c = coins.get(p.mint);
        positions.set(p.mint, {
          mint: p.mint,
          tokens,
          costLamports: num(p.cost_lamports),
          entrySlot: slot,
          peakPrice: c?.price ?? 0,
          scout: scoutIntent.get(p.mint) ?? false,
        });
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!seen.has(mint)) positions.delete(mint);
    }
  }
  for (const f of msg.fills ?? []) pending.delete(f.client_id);
  for (const [id, p] of [...pending.entries()]) {
    if (slot - p.slot > 60) pending.delete(id);
  }
  if (coins.size > 6000) {
    for (const [mint, c] of coins) {
      if (!positions.has(mint) && slot - c.lastTradeSlot > 12000) coins.delete(mint);
      if (coins.size <= 5000) break;
    }
  }

  return decide(slot, freshCrossings, freshScouts);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    if (msg.caps) caps = { ...caps, ...msg.caps };
    if (msg.capital?.lamports) {
      cashLamports = num(msg.capital.lamports);
      peakEquity = cashLamports;
    }
    return;
  }
  if (msg.type === 'batch') {
    let orders: Order[] = [];
    try {
      orders = handleBatch(msg);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
});
