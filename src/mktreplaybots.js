/**
 * Infinite Forest (was Market Replay) — bots that trade the replay. "allow me to use strategies and bots in this section".
 *
 * The app's real bots (strategies/*.js) run on the server against Hyperliquid and cannot be pointed
 * at a past day. These are the same ideas, written for the replay book (src/mktreplay.js): each one
 * looks once per candle CLOSE at what has happened so far, never ahead, and trades the same
 * account you do. Several can run at once, and beside your own trades.
 *
 * A bot trades with a tag (its id), so:
 *   - it closes only what IT opened (heldBy), never your position;
 *   - Stop cancels only its own resting orders;
 *   - the run's history says which trades were whose.
 * The exception is Trailing stop, which exists to manage YOUR position: it moves the stop on
 * whatever is open.
 *
 * Pure: no DOM, no timers, no network.
 */

const ema = (xs, n) => {
  const k = 2 / (n + 1)
  let e = null
  const out = []
  for (const x of xs) { e = e == null ? x : x * k + e * (1 - k); out.push(e) }
  return out
}
export function rsi(closes, n = 14) {
  if (closes.length < n + 1) return null
  let up = 0, dn = 0
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1]
    if (d > 0) up += d; else dn -= d
  }
  if (!dn) return 100
  return 100 - 100 / (1 + up / dn)
}

/** The signed size a tag holds, from its own fills. */
export function heldBy(book, tag) {
  let s = 0
  for (const f of book.fills) if (f.tag === tag) s += f.side * f.sz
  // A liquidation closes everything, a bot's share included.
  const liq = book.fills.findLastIndex?.(f => f.kind === 'liquidation') ?? -1
  if (liq >= 0) { s = 0; for (const f of book.fills.slice(liq + 1)) if (f.tag === tag) s += f.side * f.sz }
  return Math.abs(s) < 1e-12 ? 0 : s
}
/**
 * The average price of what a tag holds NOW: its buys since it was last flat. Averaging every buy
 * it ever made let old, cheaper buys pull the average down, so after one exit the next "2%
 * target" fired at a few cents.
 */
export function avgEntryOf(book, tag) {
  let sz = 0, cost = 0
  for (const f of book.fills) {
    if (f.kind === 'liquidation') { sz = 0; cost = 0; continue }
    if (f.tag !== tag) continue
    const next = sz + f.side * f.sz
    if (Math.abs(next) < 1e-12) { sz = 0; cost = 0; continue }
    if (!sz || Math.sign(f.side) === Math.sign(sz)) cost += f.sz * f.px
    else cost *= Math.abs(next) / Math.abs(sz)   // a partial exit keeps the average
    sz = next
  }
  return sz ? cost / Math.abs(sz) : null
}
// Close only what this bot holds: a market order for exactly its size, the other way.
function exit(book, tag) {
  const h = heldBy(book, tag)
  if (!h) return null
  return book.market(-Math.sign(h), Math.abs(h) * book.px, tag)
}

/**
 * Each bot: id, name (en/es), what it does, its settings, and make(params) → { start?, onBar, stop? }.
 * onBar(ctx): ctx = { book, bar, closes, highs, lows } — the series up to and including this bar.
 */
export const BOTS = [
  {
    id: 'grid', name: ['Grid', 'Grid'],
    what: ['Buys each step down a ladder around the price, sells each one a step up. Long only.', 'Compra en cada escalón por debajo del precio y vende cada uno un escalón más arriba. Solo largo.'],
    params: [
      { k: 'range', label: ['Range ±%', 'Rango ±%'], def: 3, min: 0.2, max: 50 },
      { k: 'levels', label: ['Levels', 'Niveles'], def: 8, min: 2, max: 40, int: true },
      { k: 'usd', label: ['$ per level', '$ por nivel'], def: 100, min: 10, max: 100000 },
    ],
    make(p) {
      const tag = 'grid'
      let L = [], byOid = new Map(), seen = 0
      const place = (book, side, k) => {
        const px = L[k]
        if (px == null) return
        const r = book.limit(side, px, side > 0 ? p.usd : p.usd * L[k] / L[k - 1], tag)
        if (r.order) byOid.set(r.order.oid, { k, side })
        else if (r.fill) onFill(book, { k, side })
      }
      // A buy at level k is sold a level up; a sell at k is bought back a level down.
      const onFill = (book, { k, side }) => { if (side > 0) place(book, -1, k + 1); else place(book, 1, k - 1) }
      return {
        start({ book }) {
          const c = book.px, lo = c * (1 - p.range / 100), hi = c * (1 + p.range / 100)
          L = Array.from({ length: p.levels + 1 }, (_, i) => lo + (hi - lo) * i / p.levels)
          for (let k = 0; k < L.length - 1; k++) if (L[k] < c) place(book, 1, k)
          seen = book.fills.length
        },
        onBar({ book }) {
          const fresh = book.fills.slice(seen)
          seen = book.fills.length
          for (const f of fresh) {
            if (f.tag !== tag || f.oid == null || !byOid.has(f.oid)) continue
            const o = byOid.get(f.oid); byOid.delete(f.oid)
            onFill(book, o)
          }
          seen = book.fills.length
        },
        stop({ book }) { book.cancelTag(tag) },
      }
    },
  },
  {
    id: 'dca', name: ['DCA', 'DCA'],
    what: ['Buys a fixed amount on a schedule; sells it all at a profit target.', 'Compra una cantidad fija con calendario; vende todo en un objetivo de ganancia.'],
    params: [
      { k: 'usd', label: ['$ per buy', '$ por compra'], def: 100, min: 10, max: 100000 },
      { k: 'every', label: ['Every (hours)', 'Cada (horas)'], def: 2, min: 0.25, max: 48 },
      { k: 'tp', label: ['Take profit % (0 = off)', 'Objetivo % (0 = no)'], def: 2, min: 0, max: 100 },
    ],
    make(p) {
      const tag = 'dca'
      let last = -Infinity
      return {
        onBar({ book, bar }) {
          const h = heldBy(book, tag)
          if (p.tp > 0 && h > 0) {
            const avg = avgEntryOf(book, tag)
            if (avg && book.px >= avg * (1 + p.tp / 100)) { exit(book, tag); last = bar.t; return }
          }
          if (bar.t - last >= p.every * 3600_000) { book.market(1, p.usd, tag); last = bar.t }
        },
      }
    },
  },
  {
    id: 'momentum', name: ['Momentum (EMA cross)', 'Momentum (cruce EMA)'],
    what: ['Long when the fast average crosses above the slow one, short when it crosses below.', 'Largo cuando la media rápida cruza por encima de la lenta, corto cuando cruza por debajo.'],
    params: [
      { k: 'fast', label: ['Fast EMA', 'EMA rápida'], def: 9, min: 2, max: 100, int: true },
      { k: 'slow', label: ['Slow EMA', 'EMA lenta'], def: 21, min: 3, max: 300, int: true },
      { k: 'usd', label: ['$ per trade', '$ por operación'], def: 500, min: 10, max: 100000 },
    ],
    make(p) {
      const tag = 'momentum'
      return {
        onBar({ book, closes }) {
          if (closes.length < p.slow + 2) return
          const f = ema(closes, p.fast), s = ema(closes, p.slow), n = closes.length - 1
          const was = Math.sign(f[n - 1] - s[n - 1]), now = Math.sign(f[n] - s[n])
          if (!now || was === now) return
          const h = heldBy(book, tag)
          if (h && Math.sign(h) !== now) exit(book, tag)
          if (Math.sign(heldBy(book, tag)) !== now) book.market(now, p.usd, tag)
        },
      }
    },
  },
  {
    id: 'dip', name: ['Dip buyer (RSI)', 'Compra caídas (RSI)'],
    what: ['Buys when RSI is oversold, sells when it recovers.', 'Compra cuando el RSI está en sobreventa y vende cuando se recupera.'],
    params: [
      { k: 'len', label: ['RSI length', 'Periodo RSI'], def: 14, min: 2, max: 100, int: true },
      { k: 'buy', label: ['Buy below', 'Comprar bajo'], def: 30, min: 1, max: 99 },
      { k: 'sell', label: ['Sell above', 'Vender sobre'], def: 55, min: 1, max: 99 },
      { k: 'usd', label: ['$ per trade', '$ por operación'], def: 300, min: 10, max: 100000 },
    ],
    make(p) {
      const tag = 'dip'
      return {
        onBar({ book, closes }) {
          const r = rsi(closes, p.len)
          if (r == null) return
          const h = heldBy(book, tag)
          if (!h && r < p.buy) book.market(1, p.usd, tag)
          else if (h > 0 && r > p.sell) exit(book, tag)
        },
      }
    },
  },
  {
    id: 'breakout', name: ['Breakout', 'Ruptura'],
    what: ['Long on a close above the recent high, short on a close below the recent low.', 'Largo al cerrar sobre el máximo reciente, corto al cerrar bajo el mínimo reciente.'],
    params: [
      { k: 'look', label: ['Lookback (candles)', 'Velas atrás'], def: 20, min: 3, max: 200, int: true },
      { k: 'usd', label: ['$ per trade', '$ por operación'], def: 500, min: 10, max: 100000 },
    ],
    make(p) {
      const tag = 'breakout'
      return {
        onBar({ book, closes, highs, lows }) {
          const n = closes.length - 1
          if (n < p.look) return
          const hi = Math.max(...highs.slice(n - p.look, n)), lo = Math.min(...lows.slice(n - p.look, n))
          const dir = closes[n] > hi ? 1 : closes[n] < lo ? -1 : 0
          if (!dir) return
          const h = heldBy(book, tag)
          if (Math.sign(h) === dir) return
          if (h) exit(book, tag)
          book.market(dir, p.usd, tag)
        },
      }
    },
  },
  {
    id: 'trail', name: ['Trailing stop', 'Stop dinámico'],
    what: ['Manages YOUR open position: keeps a stop a set distance behind the best price.', 'Gestiona TU posición: mantiene un stop a cierta distancia del mejor precio.'],
    params: [{ k: 'pct', label: ['Trail %', 'Distancia %'], def: 1.5, min: 0.1, max: 50 }],
    make(p) {
      let peak = null, side = 0
      return {
        onBar({ book, bar }) {
          if (!book.sz) { peak = null; side = 0; return }
          const s = Math.sign(book.sz)
          if (s !== side) { peak = null; side = s }
          peak = peak == null ? (s > 0 ? bar.h : bar.l) : s > 0 ? Math.max(peak, bar.h) : Math.min(peak, bar.l)
          const stop = s > 0 ? peak * (1 - p.pct / 100) : peak * (1 + p.pct / 100)
          const better = book.sl == null || (s > 0 ? stop > book.sl : stop < book.sl)
          if (better && (s > 0 ? stop < book.px : stop > book.px)) book.setTpSl({ tp: book.tp, sl: stop })
        },
      }
    },
  },
]

/** A bot's settings from what was typed: numbers, clamped, integers where they must be. */
export function readParams(bot, raw = {}) {
  const out = {}
  for (const q of bot.params) {
    let v = parseFloat(raw[q.k])
    if (!Number.isFinite(v)) v = q.def
    v = Math.max(q.min, Math.min(q.max, v))
    out[q.k] = q.int ? Math.round(v) : v
  }
  return out
}
