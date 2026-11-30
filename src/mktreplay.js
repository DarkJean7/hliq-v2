/**
 * Infinite Forest (was Market Replay) — the engine. A throwaway $1,000 perp account trading a stretch of PAST candles.
 *
 * Asked: "make it not the last candles of the selected asset … picking a random day from the
 * available candles. because if i pick btc and i already know it went down in the last 24 hours
 * it would impact my trading … i want it to be random each time … at the end display the
 * selected day and starting/ending hours". So: pickWindow() draws a random start (any hour, not
 * midnight) out of what Hyperliquid still keeps, never the last two days, and the view keeps the
 * date to itself until the run is over.
 *
 * Nothing here can see the app: no `state`, no paper account, no network. A replay that wrote
 * into the real paper account would land on the leaderboard and in the Challenge, so it has its
 * own book, in memory, gone when the run ends.
 *
 * ─── HOW A CANDLE IS WALKED ─────────────────────────────────────────────────────────────────
 * A candle says its high and low, not which came first. The walk always takes the ADVERSE
 * extreme first for whatever is open: a long sees the low before the high, a short the high
 * before the low. So a stop and a take-profit inside the same candle resolve as the stop, and
 * a liquidation inside a candle is never dodged by a lucky order of events. Flat, the candle's
 * colour decides (green: low then high). The replay never flatters you; the market won't either.
 *
 * Prices move along that path in small steps (tick()), and every trigger is checked against the
 * SEGMENT just travelled, so nothing is skipped between steps however fast it plays.
 *
 * Fills: market at the price plus slippage, taker fee. A resting limit fills at its price when
 * the path reaches it, maker fee. Stop-loss / take-profit are market exits at their trigger.
 * Liquidation: cross margin, when equity falls to maintenance (1 / (2 × max leverage) of the
 * notional, as Hyperliquid sets it); what is left of the margin is lost. Funding is Hyperliquid's
 * real hourly rate for those hours, paid on the notional at that moment.
 */

export const TAKER = 0.00045
export const MAKER = 0.00015
export const SLIP = 0.0005
export const START_CASH = 1000
const DAY = 86_400_000
export const BAR_MS = 900_000     // 15-minute candles
export const POOL_DAYS = 50       // Hyperliquid keeps ~52 days of them

/**
 * A random window out of the candles Hyperliquid still keeps. It keeps the last 5,000 of each
 * size: 5-minute bars reach ~17 days back, 15-minute bars ~52, hourly ~200. "make the random
 * pool go further back than 2 weeks": the replay uses 15-minute bars, so the pool is 2 to 50
 * days back. Hourly would reach further but is too coarse to trade a session on.
 * Never the last `skipMs` (two days): the point is a stretch you have not just watched.
 * The start is any 15-minute mark, so it is not always midnight. rnd is injectable for tests.
 */
export function pickWindow({ now = Date.now(), lenMs, backMs = POOL_DAYS * DAY, skipMs = 2 * DAY, stepMs = BAR_MS, rnd = Math.random } = {}) {
  const latest = now - skipMs - lenMs
  const earliest = now - backMs
  if (!(latest > earliest)) return null
  const start = Math.floor((earliest + rnd() * (latest - earliest)) / stepMs) * stepMs
  return { start, end: start + lenMs }
}

/**
 * A coin's maximum leverage in Hyperliquid's market list (info.meta()), or null when it is not a
 * listed, live perp. "fix the max leverage, its allowing more than what is supposed for the
 * selected asset": it came from the paper account's asset map, which is empty until the app has
 * loaded markets, and then fell back to 50× for every coin.
 */
export function maxLevIn(meta, coin) {
  const u = (meta?.universe ?? []).find(x => x.name === coin && !x.isDelisted)
  const m = Number(u?.maxLeverage)
  return u && m > 0 ? m : null
}
const LEV_STEPS = [1, 2, 3, 5, 10, 20, 25, 40, 50]
/** The leverage choices for a market: the usual steps under its maximum, and the maximum itself. */
export function levChoices(max) {
  return [...new Set([...LEV_STEPS.filter(x => x < max), max])].sort((a, b) => a - b)
}

/** Hyperliquid candle rows → numbers, oldest first, bad rows dropped. */
export function toBars(rows) {
  return (rows ?? []).map(r => ({ t: +r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +(r.v ?? 0) }))
    .filter(b => [b.t, b.o, b.h, b.l, b.c].every(Number.isFinite) && b.o > 0 && b.h >= b.l)
    .sort((a, b) => a.t - b.t)
}

/** The path a candle's price takes: open, adverse extreme, the other, close. */
export function barPath(bar, side = 0) {
  const lowFirst = side > 0 ? true : side < 0 ? false : bar.c >= bar.o
  return lowFirst ? [bar.o, bar.l, bar.h, bar.c] : [bar.o, bar.h, bar.l, bar.c]
}

const crossed = (a, b, x) => (a <= x && x <= b) || (b <= x && x <= a)

/**
 * The account. All sizes are coin units, signed (long > 0).
 *   opts: { cash, maxLev, funding: [{ time, rate }] }
 */
export function createBook({ cash = START_CASH, maxLev = 20, funding = [] } = {}) {
  const mmf = 1 / (2 * Math.max(1, maxLev))
  const fund = [...funding].sort((a, b) => a.time - b.time)
  let fi = 0
  let nextOid = 1
  const b = {
    cash, start: cash, maxLev, mmf,
    sz: 0, entry: 0, lev: Math.min(5, maxLev),
    tp: null, sl: null,
    orders: [],          // resting limits: { oid, side: 1|-1, px, usd }
    stops: [],           // a bot's own stops: { sid, tag, side, trigger, sz } — market exits at trigger
    fills: [],           // { t, side, sz, px, fee, kind, pnl }
    closed: [],          // realized pnl per reducing fill
    fees: 0, funding: 0,
    px: 0, t: 0,
    liquidated: false,
    curve: [],           // { t, eq }
    worst: { eq: cash, t: 0 },
    msgs: [],            // what happened, for the view to toast
  }

  const equityAt = (px) => b.cash + b.sz * (px - b.entry)
  b.equity = () => equityAt(b.px)
  b.upnl = () => b.sz * (b.px - b.entry)
  b.notional = () => Math.abs(b.sz) * b.px

  /** The price at which this account is liquidated, or null (none, or flat). */
  b.liqPx = () => {
    if (!b.sz) return null
    const p = b.sz > 0 ? (b.sz * b.entry - b.cash) / (b.sz * (1 - mmf)) : (b.sz * b.entry - b.cash) / (b.sz * (1 + mmf))
    return p > 0 && Number.isFinite(p) ? p : null
  }

  // One fill against the net position: adds average the entry, reductions realize.
  function fill(side, sz, px, feeRate, kind, tag = null) {
    if (!(sz > 0) || !(px > 0)) return null
    const signed = side * sz
    const fee = sz * px * feeRate
    let pnl = 0
    if (!b.sz || Math.sign(b.sz) === side) {
      b.entry = (Math.abs(b.sz) * b.entry + sz * px) / (Math.abs(b.sz) + sz)
      b.sz += signed
    } else {
      const closing = Math.min(sz, Math.abs(b.sz))
      pnl = closing * (px - b.entry) * Math.sign(b.sz)
      b.cash += pnl
      const left = b.sz + signed
      if (Math.abs(left) < 1e-12) { b.sz = 0; b.entry = 0 }
      else if (Math.sign(left) !== Math.sign(b.sz)) { b.sz = left; b.entry = px }   // flipped
      else b.sz = left
      b.closed.push(pnl)
    }
    b.cash -= fee
    b.fees += fee
    if (!b.sz) { b.tp = null; b.sl = null }
    const f = { t: b.t, side, sz, px, fee, kind, pnl, tag, oid: null }
    b.fills.push(f)
    return f
  }

  /** Size, in coins, that `usd` of notional buys, if the leverage allows it; else an error. */
  function sizeFor(side, usd, px) {
    if (b.liquidated) return { error: 'liquidated' }
    if (!(usd > 0)) return { error: 'size' }
    const sz = usd / px
    const after = Math.abs(b.sz + side * sz) * px
    // Reducing is always allowed; adding must fit the leverage on today's equity.
    if (after > Math.abs(b.sz) * px + 1e-9 && after > b.equity() * b.lev * 1.0001) return { error: 'leverage', max: Math.max(0, b.equity() * b.lev - b.notional()) }
    return { sz }
  }

  b.market = (side, usd, tag = null) => {
    const r = sizeFor(side, usd, b.px)
    if (r.error) return r
    return { fill: fill(side, r.sz, b.px * (1 + side * SLIP), TAKER, 'market', tag) }
  }
  b.close = (tag = null) => {
    if (!b.sz) return { error: 'flat' }
    const side = -Math.sign(b.sz)
    return { fill: fill(side, Math.abs(b.sz), b.px * (1 + side * SLIP), TAKER, 'close', tag) }
  }
  /** A limit on the wrong side of the price would fill at once: that is a market order. */
  b.limit = (side, px, usd, tag = null) => {
    if (!(px > 0) || !(usd > 0)) return { error: 'size' }
    if (side > 0 ? px >= b.px : px <= b.px) return b.market(side, usd, tag)
    const o = { oid: nextOid++, side, px, usd, tag }
    b.orders.push(o)
    return { order: o }
  }
  b.cancel = (oid) => { b.orders = b.orders.filter(o => o.oid !== oid) }
  b.cancelTag = (tag) => { b.orders = b.orders.filter(o => o.tag !== tag); b.stops = b.stops.filter(o => o.tag !== tag) }
  /**
   * A bot's stop on what IT holds: a market exit of `sz` when the path reaches `trigger`. Separate
   * from the position's SL, which is yours: a Bot Pit bot carries its own stop, as it does live.
   */
  b.stopOrder = (side, trigger, sz, tag) => {
    if (!(trigger > 0) || !(sz > 0)) return null
    const o = { sid: nextOid++, tag, side, trigger, sz }
    b.stops.push(o)
    return o
  }
  b.setLev = (x) => { b.lev = Math.max(1, Math.min(b.maxLev, Math.round(+x) || 1)) }
  /** Take-profit / stop-loss for the open position; null clears. A wrong-side level is refused. */
  b.setTpSl = ({ tp, sl } = {}) => {
    if (!b.sz) return { error: 'flat' }
    const long = b.sz > 0
    if (tp != null && !(long ? tp > b.px : tp < b.px)) return { error: 'tp' }
    if (sl != null && !(long ? sl < b.px : sl > b.px)) return { error: 'sl' }
    b.tp = tp ?? null; b.sl = sl ?? null
    return { ok: true }
  }

  function liquidate(px) {
    const side = -Math.sign(b.sz)
    const sz = Math.abs(b.sz)
    const pnl = b.sz * (px - b.entry)
    b.cash += pnl
    b.closed.push(pnl)
    b.fills.push({ t: b.t, side, sz, px, fee: 0, kind: 'liquidation', pnl })
    b.sz = 0; b.entry = 0; b.tp = null; b.sl = null
    b.cash = Math.max(0, b.cash - sz * px * mmf)   // the maintenance margin is gone
    b.orders = []
    b.stops = []
    b.liquidated = b.cash < 1
    b.msgs.push({ kind: 'liq', px })
  }

  /**
   * Move the price from where it is to `px` at time `t`, firing whatever the segment touches,
   * in the order the path reaches it.
   */
  b.tick = (px, t) => {
    const from = b.px || px
    b.t = t
    // Funding for every hour boundary passed.
    while (fi < fund.length && fund[fi].time <= t) {
      if (b.sz) { const pay = b.sz * from * fund[fi].rate; b.cash -= pay; b.funding += pay }
      fi++
    }
    const events = []
    if (b.sz) {
      const lp = b.liqPx()
      if (lp != null && crossed(from, px, lp)) events.push({ at: lp, k: 'liq' })
      if (b.sl != null && crossed(from, px, b.sl)) events.push({ at: b.sl, k: 'sl' })
      if (b.tp != null && crossed(from, px, b.tp)) events.push({ at: b.tp, k: 'tp' })
    }
    for (const o of b.orders) if (crossed(from, px, o.px)) events.push({ at: o.px, k: 'lim', o })
    for (const o of b.stops) if (crossed(from, px, o.trigger)) events.push({ at: o.trigger, k: 'bstop', o })
    // Nearest to where the price started goes first; a tie is resolved against you
    // (liquidation, then the stop, then the target).
    const rank = { liq: 0, sl: 1, bstop: 1, tp: 2, lim: 3 }
    events.sort((a, c) => Math.abs(a.at - from) - Math.abs(c.at - from) || rank[a.k] - rank[c.k])
    for (const e of events) {
      if (b.liquidated) break
      if (e.k === 'liq') { if (b.sz && b.liqPx() != null && crossed(from, px, b.liqPx())) liquidate(b.liqPx()) }
      else if (e.k === 'sl' || e.k === 'tp') {
        if (!b.sz) continue
        const lvl = e.k === 'sl' ? b.sl : b.tp
        if (lvl == null) continue
        const side = -Math.sign(b.sz)
        fill(side, Math.abs(b.sz), lvl * (1 + side * SLIP), TAKER, e.k === 'sl' ? 'stop' : 'target')
        b.msgs.push({ kind: e.k, px: lvl })
      } else if (e.k === 'bstop') {
        if (!b.stops.includes(e.o)) continue
        b.stops = b.stops.filter(o => o !== e.o)
        // Reduce only: never more than is open, and only against it.
        if (!b.sz || Math.sign(b.sz) === e.o.side) continue
        const sz = Math.min(e.o.sz, Math.abs(b.sz))
        fill(e.o.side, sz, e.o.trigger * (1 + e.o.side * SLIP), TAKER, 'stop', e.o.tag)
        b.msgs.push({ kind: 'botstop', px: e.o.trigger, tag: e.o.tag })
      } else if (b.orders.includes(e.o)) {
        b.orders = b.orders.filter(o => o !== e.o)
        b.px = e.o.px
        const r = sizeFor(e.o.side, e.o.usd, e.o.px)
        if (r.error) b.msgs.push({ kind: 'limit-refused', px: e.o.px })
        else { const fl = fill(e.o.side, r.sz, e.o.px, MAKER, 'limit', e.o.tag); fl.oid = e.o.oid; b.msgs.push({ kind: 'limit', px: e.o.px, tag: e.o.tag }) }
      }
    }
    b.px = px
    // A liquidation between ticks is caught at the tick's price too (a gap through it).
    if (b.sz && b.equity() <= b.notional() * mmf) liquidate(px)
    const eq = b.equity()
    if (eq < b.worst.eq) b.worst = { eq, t }
  }

  /** Close of a bar: one point on the equity curve. */
  b.mark = (t) => b.curve.push({ t, eq: b.equity() })

  return b
}

/**
 * The scorecard. bars: the whole window; book: after the last bar.
 * vsHold: what the $1,000 made just holding the coin, unlevered, the whole time.
 */
export function scorecard(book, bars) {
  const first = bars[0], last = bars[bars.length - 1]
  const eq = book.equity()
  let peak = book.start, dd = 0
  for (const p of book.curve) { peak = Math.max(peak, p.eq); dd = Math.max(dd, peak ? (peak - p.eq) / peak : 0) }
  const wins = book.closed.filter(x => x > 0).length
  return {
    pnl: eq - book.start,
    pnlPct: (eq - book.start) / book.start * 100,
    hold: book.start * (last.c / first.o - 1),
    holdPct: (last.c / first.o - 1) * 100,
    maxDd: dd * 100,
    worst: book.worst,
    trades: book.fills.length,
    closes: book.closed.length,
    wins,
    fees: book.fees,
    funding: book.funding,
    liquidated: book.fills.some(f => f.kind === 'liquidation'),
    move: { from: first.o, to: last.c, hi: Math.max(...bars.map(x => x.h)), lo: Math.min(...bars.map(x => x.l)) },
  }
}
