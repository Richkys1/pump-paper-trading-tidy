// Tidy Dip Ladder — a buy-the-dip paper-trading bot for pump.fun bonding curves.
//
// The idea is simple enough to say out loud: most fresh coins die, but a coin
// that already ran several times its launch price on a real SOL reserve has
// shown there are actual buyers behind it. When that kind of coin pulls back
// hard from its peak and then starts reclaiming — buyers stepping back in,
// price lifting off the trough — I buy the dip. Not all at once: a first
// tranche, then bigger tranches if it dips further and reclaims again, so the
// average entry improves exactly when the coin gets cheaper. Scaling in
// harder on weakness is the whole point; a single timid buy wastes the setup.
//
// Exits are the mirror image. Take half off into strength, trail what is
// left, cut it if the reclaim fails, and never let a stale position sit in
// one of the five slots while fresher dips go by.
//
// Two guardrails shape the sizing. The replay wants round trips on at least
// twenty different coins, so if the pace of finished coins falls behind what
// a six-hour window needs, the bot takes smaller, looser dip trades just to
// keep the count moving. And if the account itself is bleeding, new main
// entries stop — protecting the drawdown limit matters more than one more
// clever dip.
//
// Everything is a pure function of the batches the harness sends: no clock,
// no randomness, no network, no files. The same replay in, the same orders
// out, byte for byte.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const TX_FEE = 105_000; // base + priority, per order, filled or not

// Main dip setup.
const MIN_PEAK_MULTIPLE = 3.2; // peak price vs first price seen
const MIN_RESERVE_SOL = 14; // real SOL sitting in the curve
const DIP_FLOOR = 0.58; // price vs peak: deeper than this is a collapse
const DIP_CEILING = 0.82; // shallower than this is not a dip yet
const MIN_VS_BASE = 1.7; // still well above where it started
const MIN_BOUNCE = 1.06; // reclaim off the trough since the peak
const MIN_BUYERS = 28; // distinct buyers seen on the coin
const PEAK_FRESH_SLOTS = 2_700; // peak must be recent (~24 min)
const MAX_AGE_SLOTS = 18_000; // fresh coins only for main entries (~3 h)

// Ladder: each add is bigger than the last and needs a deeper dip plus a
// fresh reclaim, so we only average down into a coin that is being bought.
const TRANCHES_SOL = [0.18, 0.28, 0.42];
const ADD_DIP = [0, 0.9, 0.8]; // price vs first entry, per tranche index
const ADD_BOUNCE = 1.05;
const MAX_EXPOSURE_SOL = 5.5; // of the 10 SOL paper stake

// Exits.
const TAKE_PROFIT = 1.18; // sell half here
const TRAIL_DROP = 0.91; // then exit if value falls 10% off its best
const STOP_RATIO = 0.89; // liquidation value vs cost
const STALE_SLOTS = 900; // ~8 min without progress is enough
const MAX_HOLD_SLOTS = 1_800;

// Guardrail filler: small looser dips, only when the twenty-coin pace lags.
const FILLER_SOL = 0.025;
const FILLER_MIN_RESERVE_SOL = 6;
const WINDOW_SLOTS = 54_000; // six hours at ~150 slots a minute
const TARGET_COINS = 22;

const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 2_500; // exits must fill; do not haggle

interface FlowTick {
  buy: boolean;
  sol: number;
}

interface Book {
  mint: string;
  basePrice: number;
  peakPrice: number;
  peakSlot: number;
  troughPrice: number; // lowest price since the peak
  lastPrice: number;
  lastSlot: number;
  createdSlot: number | null;
  complete: boolean;
  buyers: Set<string>;
  flow: FlowTick[]; // last dozen trades, oldest first
  // Position bookkeeping (only meaningful while we hold or are buying).
  tranches: number;
  committedSol: number;
  firstEntryPrice: number;
  entrySlot: number;
  entryTrough: number;
  bestRatio: number;
  tookProfit: boolean;
  filler: boolean;
  cooldownUntil: number;
}

interface SentOrder {
  mint: string;
  side: 'buy' | 'sell';
  kind: 'entry' | 'add' | 'take-profit' | 'exit';
  sol: number;
}

const books = new Map<string, Book>();
const sent = new Map<string, SentOrder>();
const roundTripped = new Set<string>();
let orderSeq = 0;
let startSlot = -1;
let peakEquitySol = 10;
let lastPruneSlot = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function bookFor(mint: string, slot: number, price: number, created: boolean): Book {
  let book = books.get(mint);
  if (book === undefined) {
    book = {
      mint,
      basePrice: price,
      peakPrice: price,
      peakSlot: slot,
      troughPrice: price,
      lastPrice: price,
      lastSlot: slot,
      createdSlot: created ? slot : null,
      complete: false,
      buyers: new Set(),
      flow: [],
      tranches: 0,
      committedSol: 0,
      firstEntryPrice: 0,
      entrySlot: 0,
      entryTrough: 0,
      bestRatio: 0,
      tookProfit: false,
      filler: false,
      cooldownUntil: 0,
    };
    books.set(mint, book);
  }
  return book;
}

function observe(book: Book, slot: number, price: number): void {
  if (price <= 0) return;
  // A peak nobody has revisited in a while stops being the reference point;
  // the coin has a new, lower reality and dips are measured from there.
  if (slot - book.peakSlot > PEAK_FRESH_SLOTS && book.tranches === 0) {
    book.peakPrice = price;
    book.peakSlot = slot;
    book.troughPrice = price;
  }
  if (price > book.peakPrice) {
    book.peakPrice = price;
    book.peakSlot = slot;
    book.troughPrice = price;
  } else if (price < book.troughPrice) {
    book.troughPrice = price;
  }
  if (book.tranches > 0 && price < book.entryTrough) book.entryTrough = price;
  book.lastPrice = price;
  book.lastSlot = slot;
}

function flowStats(book: Book): { buys: number; netSol: number } {
  let buys = 0;
  let netSol = 0;
  for (const tick of book.flow) {
    if (tick.buy) buys += 1;
    netSol += tick.buy ? tick.sol : -tick.sol;
  }
  return { buys, netSol };
}

/** What selling every token we hold would roughly bring back, in SOL. */
function liquidationSol(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return 0;
  const tokens = Number(holding.token_amount);
  const virtualToken = Number(curve.virtual_token_reserves);
  const virtualQuote = Number(curve.virtual_quote_reserves);
  if (tokens <= 0 || virtualToken <= 0) return 0;
  const gross = (virtualQuote * tokens) / (virtualToken + tokens);
  // Curve fees on the way out, plus the transaction fee.
  return (gross * 0.9875 - TX_FEE) / SOL;
}

function pendingFor(mint: string, side: 'buy' | 'sell'): boolean {
  for (const order of sent.values()) {
    if (order.mint === mint && order.side === side) return true;
  }
  return false;
}

function resetPosition(book: Book, slot: number, cooldown: number): void {
  book.tranches = 0;
  book.committedSol = 0;
  book.firstEntryPrice = 0;
  book.entrySlot = 0;
  book.entryTrough = 0;
  book.bestRatio = 0;
  book.tookProfit = false;
  book.filler = false;
  book.cooldownUntil = slot + cooldown;
}

function handleFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    const order = sent.get(fill.client_id);
    if (order === undefined) {
      // A harness close (curve completed, or the replay flattened us).
      if (fill.side === 'sell' && fill.status === 'filled') {
        roundTripped.add(fill.mint);
        const book = books.get(fill.mint);
        if (book !== undefined && !state.positions.has(fill.mint)) {
          resetPosition(book, batch.slot, 3_600);
        }
      }
      continue;
    }
    sent.delete(fill.client_id);
    const book = books.get(order.mint);
    if (book === undefined) continue;
    if (fill.status !== 'filled') {
      // Nothing traded. Undo the bookkeeping so the setup can be retried,
      // but sit out briefly instead of hammering the same coin.
      if (order.side === 'buy') {
        book.tranches = Math.max(0, book.tranches - 1);
        book.committedSol = Math.max(0, book.committedSol - order.sol);
        if (book.tranches === 0 && !state.positions.has(order.mint)) {
          resetPosition(book, batch.slot, 150);
        }
      }
      continue;
    }
    if (order.side === 'sell') {
      if (order.kind === 'take-profit') book.tookProfit = true;
      if (!state.positions.has(order.mint)) {
        roundTripped.add(order.mint);
        resetPosition(book, batch.slot, 3_600);
      }
    }
  }
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) total += liquidationSol(state, mint);
  return total;
}

function exposureSol(state: BotState): number {
  let total = 0;
  for (const holding of state.positions.values()) {
    total += Number(holding.cost_lamports) / SOL;
  }
  for (const order of sent.values()) {
    if (order.side === 'buy') total += order.sol;
  }
  return total;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    const slot = batch.slot;
    handleFills(state, batch);

    // Fold this batch's events into the per-coin books, remembering which
    // coins actually traded — those are the only entry candidates worth
    // looking at, and scanning every book every slot would be far too slow.
    const traded = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const price = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        const book = bookFor(event.mint, slot, price, true);
        observe(book, slot, price);
      } else if (event.event === 'TradeEvent') {
        const price = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        const book = bookFor(event.mint, slot, price, false);
        observe(book, slot, price);
        book.flow.push({ buy: event.is_buy, sol: Number(BigInt(event.quote_amount)) / SOL });
        if (book.flow.length > 12) book.flow.shift();
        if (event.is_buy && book.buyers.size < 300) book.buyers.add(event.user);
        traded.add(event.mint);
      } else {
        const book = books.get(event.mint);
        if (book !== undefined) book.complete = true;
      }
    }

    const equity = equitySol(state);
    if (equity > peakEquitySol) peakEquitySol = equity;
    // Account-level brake: well before the 50% drawdown guardrail is in
    // danger, stop opening main positions and let exits do their work.
    const bleeding = equity < peakEquitySol * 0.88;

    const orders: OrderInput[] = [];
    const send = (order: OrderInput, meta: SentOrder): void => {
      orderSeq += 1;
      const clientId = `t${orderSeq}`;
      orders.push({ ...order, client_id: clientId });
      sent.set(clientId, meta);
    };

    // ---- Exits first: freeing a slot is worth more than a new idea. ----
    for (const [mint, holding] of state.positions) {
      const book = books.get(mint);
      const curve = state.curves.get(mint);
      if (book === undefined || curve === undefined || curve.complete) continue;
      if (pendingFor(mint, 'sell')) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const ratio = liquidationSol(state, mint) / costSol;
      if (ratio > book.bestRatio) book.bestRatio = ratio;
      const heldSlots = slot - book.entrySlot;

      const takeProfitAt = book.filler ? 1.1 : TAKE_PROFIT;
      if (!book.tookProfit && ratio >= takeProfitAt && holding.token_amount > 2n) {
        if (book.filler) {
          send(
            {
              side: 'sell',
              mint,
              token_amount: holding.token_amount,
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            },
            { mint, side: 'sell', kind: 'exit', sol: 0 },
          );
        } else {
          send(
            {
              side: 'sell',
              mint,
              token_amount: holding.token_amount / 2n,
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            },
            { mint, side: 'sell', kind: 'take-profit', sol: 0 },
          );
        }
        continue;
      }

      const trailing =
        book.bestRatio >= 1.15 && ratio <= book.bestRatio * TRAIL_DROP && ratio > 1.01;
      const stopped = ratio <= (book.filler ? 0.92 : STOP_RATIO);
      const stale = heldSlots > (book.filler ? 600 : STALE_SLOTS) && ratio < 1.05;
      const ancient = heldSlots > MAX_HOLD_SLOTS;
      if (trailing || stopped || stale || ancient) {
        send(
          {
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          },
          { mint, side: 'sell', kind: 'exit', sol: 0 },
        );
      }
    }

    // ---- Ladder adds: deeper dip, fresh reclaim, bigger tranche. ----
    let exposure = exposureSol(state);
    let freeCashSol = Number(state.freeCashLamports()) / SOL;
    if (!bleeding) {
      for (const mint of state.positions.keys()) {
        if (orders.length >= 14) break;
        const book = books.get(mint);
        const curve = state.curves.get(mint);
        if (book === undefined || curve === undefined || curve.complete) continue;
        if (book.filler || book.tranches < 1 || book.tranches >= TRANCHES_SOL.length) continue;
        if (pendingFor(mint, 'buy') || pendingFor(mint, 'sell')) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || book.firstEntryPrice <= 0) continue;
        if (price > book.firstEntryPrice * ADD_DIP[book.tranches]) continue;
        if (book.entryTrough <= 0 || price < book.entryTrough * ADD_BOUNCE) continue;
        const flow = flowStats(book);
        if (flow.buys < 5) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < 8) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const sizeSol = Math.min(TRANCHES_SOL[book.tranches], capSol, freeCashSol - 0.05);
        if (sizeSol < 0.08 || exposure + sizeSol > MAX_EXPOSURE_SOL) continue;
        book.tranches += 1;
        book.committedSol += sizeSol;
        book.entryTrough = price;
        exposure += sizeSol;
        freeCashSol -= sizeSol;
        send(
          {
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.round(sizeSol * SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          },
          { mint, side: 'buy', kind: 'add', sol: sizeSol },
        );
      }
    }

    // ---- New entries among the coins that traded this slot. ----
    const elapsed = slot - startSlot;
    const committedMints = new Set<string>(state.positions.keys());
    for (const order of sent.values()) if (order.side === 'buy') committedMints.add(order.mint);
    let coinsInHand = roundTripped.size;
    for (const mint of committedMints) if (!roundTripped.has(mint)) coinsInHand += 1;
    const paceTarget = Math.min(TARGET_COINS, (TARGET_COINS * elapsed) / WINDOW_SLOTS);
    const behindPace = elapsed > 6_000 && coinsInHand < paceTarget - 1;
    const lateAndShort = elapsed > WINDOW_SLOTS * 0.65 && coinsInHand < 20;
    const fillerMode = behindPace || lateAndShort;

    interface Candidate {
      book: Book;
      score: number;
      filler: boolean;
      sizeSol: number;
    }
    const candidates: Candidate[] = [];
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

    for (const mint of traded) {
      const book = books.get(mint);
      const curve = state.curves.get(mint);
      if (book === undefined || curve === undefined || curve.complete) continue;
      if (book.tranches > 0 || state.positions.has(mint) || pendingFor(mint, 'buy')) continue;
      if (slot < book.cooldownUntil) continue;
      const price = book.lastPrice;
      if (price <= 0 || book.basePrice <= 0 || book.peakPrice <= 0) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const dipRatio = price / book.peakPrice;
      const bounce = book.troughPrice > 0 ? price / book.troughPrice : 0;
      const flow = flowStats(book);
      const ageOk =
        book.createdSlot === null || slot - book.createdSlot <= MAX_AGE_SLOTS;
      const peakFresh = slot - book.peakSlot <= PEAK_FRESH_SLOTS;

      const mainSetup =
        !bleeding &&
        ageOk &&
        peakFresh &&
        book.peakPrice / book.basePrice >= MIN_PEAK_MULTIPLE &&
        reserveSol >= MIN_RESERVE_SOL &&
        dipRatio >= DIP_FLOOR &&
        dipRatio <= DIP_CEILING &&
        price / book.basePrice >= MIN_VS_BASE &&
        bounce >= MIN_BOUNCE &&
        book.buyers.size >= MIN_BUYERS &&
        flow.buys >= 6 &&
        flow.netSol > 0;

      if (mainSetup) {
        const sizeSol = Math.min(TRANCHES_SOL[0], capSol);
        if (sizeSol < 0.1) continue;
        const score =
          (1 - dipRatio) * 2 + Math.min(reserveSol, 60) / 60 + flow.buys / 12 + (bounce - 1);
        candidates.push({ book, score, filler: false, sizeSol });
        continue;
      }

      // Filler dips are deliberately ordinary: a coin that ran, pulled back,
      // and is being bought again, sized small enough that being wrong is
      // cheap. They exist for the coin-count guardrail, not for glory.
      if (!fillerMode) continue;
      const fillerSetup =
        peakFresh &&
        book.peakPrice / book.basePrice >= 2.2 &&
        reserveSol >= FILLER_MIN_RESERVE_SOL &&
        dipRatio >= 0.55 &&
        dipRatio <= 0.85 &&
        bounce >= 1.05 &&
        flow.buys >= 5;
      if (!fillerSetup) continue;
      const sizeSol = Math.min(FILLER_SOL, capSol);
      if (sizeSol < 0.02) continue;
      candidates.push({ book, score: flow.buys / 12 + (1 - dipRatio), filler: true, sizeSol });
    }

    candidates.sort((a, b) => {
      if (a.filler !== b.filler) return a.filler ? 1 : -1;
      return b.score - a.score;
    });

    let newEntries = 0;
    for (const candidate of candidates) {
      if (newEntries >= 2 || slotsFree <= 0 || orders.length >= 14) break;
      const { book } = candidate;
      if (exposure + candidate.sizeSol > MAX_EXPOSURE_SOL) continue;
      if (freeCashSol < candidate.sizeSol + 0.05) continue;
      book.tranches = 1;
      book.committedSol = candidate.sizeSol;
      book.firstEntryPrice = book.lastPrice;
      book.entrySlot = slot;
      book.entryTrough = book.lastPrice;
      book.bestRatio = 0;
      book.tookProfit = false;
      book.filler = candidate.filler;
      exposure += candidate.sizeSol;
      freeCashSol -= candidate.sizeSol;
      slotsFree -= 1;
      newEntries += 1;
      send(
        {
          side: 'buy',
          mint: book.mint,
          quote_lamports: BigInt(Math.round(candidate.sizeSol * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        },
        { mint: book.mint, side: 'buy', kind: 'entry', sol: candidate.sizeSol },
      );
    }

    // Forget coins that have gone quiet; a day of pump.fun is a lot of mints
    // and there is no reason to carry the dead ones around.
    if (slot - lastPruneSlot > 5_000) {
      lastPruneSlot = slot;
      for (const [mint, book] of books) {
        if (book.tranches > 0 || state.positions.has(mint)) continue;
        if (slot - book.lastSlot > 15_000) books.delete(mint);
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
