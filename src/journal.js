/**
 * Trade Journal — every closed trade written up, and a weekly review of what makes and loses money.
 *
 * Asked: "yes build the trade journal" (Trade Journal: an automatic post-mortem for every real
 * trade you close: chart with entry/exit, what the Oracle said when you opened, how far it went for
 * and against you, one-tap tags, and a weekly review by tag, by Oracle agreement, by hold time and
 * by time of day).
 *
 * A TRADE here is a round trip: from flat to flat on one coin. Not an order (src/tradegroup.js
 * counts those) — a position built in three orders and closed in two is one trade, the thing a
 * person means by "that ETH short". Measured from `startPosition`, which every Hyperliquid fill
 * carries: the position before it.
 *
 * Empty is not unknown, and here it bites three ways:
 *   - A coin whose first fill we have starts mid-position (the history window began after it was
 *     opened): that trade's entry is not known, so it is left out, not written up with half an
 *     entry. Same after any fill with no startPosition: the walk resets for that coin.
 *   - An Oracle call not in the log is `null` ("not logged then"), never a neutral 0.
 *   - Excursions need candles; without them they are null, and the review says how many it could
 *     not measure.
 *
 * Pure. No DOM, no storage, no network: journalview.js does those.
 */

const HOUR = 3600e3, DAY = 24 * HOUR
const isSpot = (coin) => /^@\d+$/.test(String(coin)) || String(coin).includes('/')
const n = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : NaN }

/**
 * Fills (parsed or raw Hyperliquid) → closed round trips, oldest first.
 *   { id, coin, side: 1 | -1, t0, t1, entryPx, exitPx, maxSz, maxNotional, gross, fees, pnl, orders, fills }
 * pnl is after fees: what the trade actually left in the account.
 */
export function roundTrips(fills, { acct = '' } = {}) {
  const list = [...(fills ?? [])]
    .filter(f => f && !isSpot(f.coin) && Number.isFinite(+f.time) && n(f.sz) > 0 && n(f.px) > 0)
    .sort((a, b) => (+a.time - +b.time) || ((+a.tid || 0) - (+b.tid || 0)))
  const open = new Map()          // coin → the trade being built
  const out = []
  for (const f of list) {
    const sz = Math.abs(n(f.sz)), px = n(f.px)
    const buy = f.side === 'B' || f.side === 'BUY' || f.rawSide === 'B'
    const d = buy ? 1 : -1
    const before = n(f.startPosition)
    if (!Number.isFinite(before)) { open.delete(f.coin); continue }        // cannot follow it: start again
    const eps = 1e-9 * Math.max(1, Math.abs(before), sz)
    const after = before + d * sz
    const fee = n(f.fee) || 0, closed = n(f.closedPnl) || 0
    let tr = open.get(f.coin)
    // A trade we did not see open: its entry is unknown. Wait for flat.
    if (!tr && Math.abs(before) > eps) {
      // Flipped through zero: the part past zero is a new trade whose entry we DO see.
      if (Math.abs(after) > eps && Math.sign(after) !== Math.sign(before)) open.set(f.coin, start(f, Math.sign(after), Math.abs(after), px, fee * Math.abs(after) / sz, acct))
      continue
    }
    if (!tr) { open.set(f.coin, start(f, d, sz, px, fee, acct)); continue }
    if (d === tr.side) {                       // adding
      tr.entryN += sz * px; tr.entrySz += sz
      tr.fees += fee; tr.cur = Math.abs(after); tr.maxSz = Math.max(tr.maxSz, tr.cur)
      tr.maxNotional = Math.max(tr.maxNotional, tr.cur * px)
      tr.orders.add(f.oid ?? f.tid ?? f.time); tr.fills++
      if (f.oid != null) tr.entryOids.push(f.oid)
      continue
    }
    // Reducing, closing, or flipping through zero.
    const closing = Math.min(sz, tr.cur)
    const share = closing / sz
    tr.exitN += closing * px; tr.exitSz += closing
    tr.fees += fee * share; tr.gross += closed
    tr.cur = Math.sign(after) === tr.side ? Math.abs(after) : 0   // Hyperliquid's figure, not a running sum
    tr.orders.add(f.oid ?? f.tid ?? f.time); tr.fills++
    if (tr.cur <= eps || Math.abs(after) <= eps || Math.sign(after) !== tr.side) {
      tr.t1 = +f.time
      out.push(finish(tr))
      open.delete(f.coin)
      const rest = sz - closing
      if (rest > eps) open.set(f.coin, start(f, d, rest, px, fee * (1 - share), acct))
    }
  }
  return out
}

function start(f, side, sz, px, fee, acct) {
  return {
    coin: f.coin, side, t0: +f.time, t1: null, acct,
    entryN: sz * px, entrySz: sz, exitN: 0, exitSz: 0,
    cur: sz, maxSz: sz, maxNotional: sz * px, gross: 0, fees: fee,
    orders: new Set([f.oid ?? f.tid ?? f.time]), fills: 1,
    entryOids: f.oid != null ? [f.oid] : [],    // the orders that built it: where its leverage is looked up
  }
}
function finish(tr) {
  return {
    id: `${String(tr.acct).toLowerCase()}|${tr.coin}|${tr.t0}`,
    coin: tr.coin, side: tr.side, t0: tr.t0, t1: tr.t1,
    entryPx: tr.entryN / tr.entrySz, exitPx: tr.exitSz ? tr.exitN / tr.exitSz : null,
    maxSz: tr.maxSz, maxNotional: tr.maxNotional,
    gross: tr.gross, fees: tr.fees, pnl: tr.gross - tr.fees,
    orders: tr.orders.size, fills: tr.fills,
    entryOids: [...new Set(tr.entryOids)],
  }
}

/**
 * How far the price went against and for the trade while it was open, from candles over
 * [t0, t1]: { mae, mfe } as % of the entry price (mae ≤ 0 ≤ mfe), and in dollars at the trade's
 * largest size. `gaveBack`: the best it was ever worth minus what it closed at. Null without
 * candles covering it. Candles are only as fine as asked for: a wick inside one is counted whole.
 */
export function excursions(tr, candles) {
  const cs = (candles ?? []).filter(k => +k.t + (k.ms ?? 0) >= tr.t0 && +k.t <= tr.t1)
  if (!cs.length) return null
  let hi = -Infinity, lo = Infinity
  for (const k of cs) { hi = Math.max(hi, +k.h); lo = Math.min(lo, +k.l) }
  const e = tr.entryPx
  const up = (hi / e - 1) * 100, dn = (lo / e - 1) * 100
  const mfe = tr.side > 0 ? Math.max(0, up) : Math.max(0, -dn)
  const mae = tr.side > 0 ? Math.min(0, dn) : Math.min(0, -up)
  const usd = (pct) => pct / 100 * tr.maxSz * e
  return { mae, mfe, maeUsd: usd(mae), mfeUsd: usd(mfe), gaveBack: Math.max(0, usd(mfe) - tr.pnl), greenThenRed: usd(mfe) - tr.fees > 0 && tr.pnl < 0 }
}

/**
 * Candle size for a trade's chart: fine for a short trade, coarser for a long one, and never finer
 * than Hyperliquid still keeps for that date (5m ~17 days, 15m ~52, 1h ~200).
 */
export function chartInterval(tr, now = Date.now()) {
  const span = tr.t1 - tr.t0, age = now - tr.t0
  const want = span <= 6 * HOUR ? '5m' : span <= 2 * DAY ? '15m' : span <= 10 * DAY ? '1h' : '4h'
  const keeps = age < 16 * DAY ? '5m' : age < 50 * DAY ? '15m' : age < 200 * DAY ? '1h' : '4h'
  const order = ['5m', '15m', '1h', '4h']
  return order[Math.max(order.indexOf(want), order.indexOf(keeps))]
}
export const IV_MS = { '5m': 300e3, '15m': 900e3, '1h': HOUR, '4h': 4 * HOUR }

/** The Oracle's 24h call at entry against the trade: 'with' | 'against' | 'neutral' | null (not logged). */
export function oracleSide(tr, call) {
  if (!call || !Number.isFinite(call.score)) return null
  if (Math.abs(call.score) < 15) return 'neutral'
  return Math.sign(call.score) === tr.side ? 'with' : 'against'
}

export const TAGS = [
  { id: 'breakout', en: 'Breakout', es: 'Ruptura' },
  { id: 'dip', en: 'Dip buy', es: 'Compra caída' },
  { id: 'trend', en: 'Trend', es: 'Tendencia' },
  { id: 'scalp', en: 'Scalp', es: 'Scalp' },
  { id: 'news', en: 'News', es: 'Noticia' },
  { id: 'plan', en: 'Planned', es: 'Planeado' },
  { id: 'fomo', en: 'FOMO', es: 'FOMO' },
  { id: 'revenge', en: 'Revenge', es: 'Venganza' },
]

export function holdBucket(ms) {
  return ms < HOUR ? '<1h' : ms < 6 * HOUR ? '1–6h' : ms < DAY ? '6–24h' : '>1d'
}
export function hourBucket(t, tzOffsetMin = new Date(t).getTimezoneOffset()) {
  const h = new Date(t - tzOffsetMin * 60e3).getUTCHours()
  return h < 6 ? '00–06' : h < 12 ? '06–12' : h < 18 ? '12–18' : '18–24'
}

const tally = () => ({ n: 0, wins: 0, pnl: 0 })
const add = (t, tr) => { t.n++; t.pnl += tr.pnl; if (tr.pnl > 0) t.wins++ }

/**
 * The review over trades closed in [from, to]: totals, and the same tally split by tag, by the
 * Oracle at entry, by hold time and by time of day; how many went green and closed red, of how
 * many could be measured.
 *   notes: { [tradeId]: { tags: [] } }, calls: { [tradeId]: call | null }, ex: { [tradeId]: excursions | null }
 */
export function review(trades, { from = -Infinity, to = Infinity, notes = {}, calls = {}, ex = {} } = {}) {
  const ts = trades.filter(tr => tr.t1 >= from && tr.t1 <= to)
  const all = tally(), byTag = {}, byOracle = {}, byHold = {}, byHour = {}
  let untagged = 0, measured = 0, greenRed = 0, fees = 0
  for (const tr of ts) {
    add(all, tr); fees += tr.fees
    const tags = notes[tr.id]?.tags ?? []
    if (!tags.length) untagged++
    for (const g of tags) add(byTag[g] ??= tally(), tr)
    const o = oracleSide(tr, calls[tr.id]) ?? 'unknown'
    add(byOracle[o] ??= tally(), tr)
    add(byHold[holdBucket(tr.t1 - tr.t0)] ??= tally(), tr)
    add(byHour[hourBucket(tr.t0)] ??= tally(), tr)
    const x = ex[tr.id]
    if (x) { measured++; if (x.greenThenRed) greenRed++ }
  }
  return { n: ts.length, all, fees, byTag, byOracle, byHold, byHour, untagged, measured, greenRed }
}

/**
 * Where an account's tags and notes are kept: one key per real wallet, or per paper account.
 * Anything else — the combined view's sentinel, junk — is refused, never turned into a key nobody
 * reads (CLAUDE.md: that is how agent keys were lost for a day).
 */
/**
 * All Accounts: the combined view's fills, each tagged with the wallet it came from (_acctAddr).
 * Walked per wallet — two accounts long the same coin are two positions, and walking them as one
 * would close neither. A fill that does not say whose it is is left out rather than guessed at.
 * Each trade carries acct (the address, as its id does) and acctLabel. Oldest close first, as
 * roundTrips returns them.
 */
export function roundTripsByAccount(fills) {
  const by = new Map()
  for (const f of fills ?? []) {
    const a = f?._acctAddr
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(a ?? ''))) continue
    const k = String(a).toLowerCase()
    if (!by.has(k)) by.set(k, { addr: k, label: f._acct || '', fills: [] })
    by.get(k).fills.push(f)
  }
  const out = []
  for (const g of by.values()) {
    for (const tr of roundTrips(g.fills, { acct: g.addr })) out.push({ ...tr, acct: g.addr, acctLabel: g.label || g.addr.slice(0, 6) + '…' + g.addr.slice(-4) })
  }
  return out.sort((a, b) => a.t1 - b.t1)
}

export function notesKey({ addr = null, paperSlot = null } = {}) {
  if (paperSlot != null && /^[a-z0-9]{1,40}$/.test(String(paperSlot))) return 'hliq_journal_paper_' + paperSlot
  if (/^0x[0-9a-fA-F]{40}$/.test(String(addr ?? ''))) return 'hliq_journal_' + String(addr).toLowerCase()
  return null
}
