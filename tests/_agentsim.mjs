// A daily backtester for the Bot Pit's candle bots (src/agents.js, src/agents2.js): the SAME
// decide() the live runner calls, fed each day only the candles that had closed by then.
//
// Each day at 00:00 UTC (where the live daily bots also look):
//   decide → close what it no longer wants at the last close, tighten trailing stops (stopPx,
//   only ever tighter), open what it wants at the last close, sized as the runner sizes
//   (equity × 0.98 × lev ÷ max, never past the free margin) with its stop and take-profit.
// Then the day's candle plays: a stop or target the OPEN gapped past fills at the open; otherwise
// the stop is tested before the target (the adverse extreme first, as src/mktreplay.js barPath),
// so a day that touched both counts as the loss.
// Costs as the paper engine (src/paper.js PAPER_COSTS): 0.045% taker + 0.03% slippage per side.
//
// What it cannot see, and says so in the report: funding (no history on disk), liquidation (the
// stops sit well inside it at these leverages), and markets delisted before the candles were
// saved (the universe is today's listings: survivorship flatters every bot about equally).
import { planOf } from '../src/agents.js'
import { splitAdjusted } from '../src/agents2.js'

export const DAY = 864e5
const FEE = 0.00045, SLIP = 0.0003

export function loadDaily(raw) {
  const out = {}
  // Split-adjusted as the live runner reads them (a raw HIP-3 split is a fake −88% day: a short
  // across it booked a 4× account as +466%).
  for (const [coin, rows] of Object.entries(raw)) out[coin] = splitAdjusted(coin, rows.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })).sort((a, b) => a.t - b.t))
  return out
}

/** First index with t >= T (binary search). */
function idxAt(c, T) { let lo = 0, hi = c.length; while (lo < hi) { const m = (lo + hi) >> 1; if (c[m].t < T) lo = m + 1; else hi = m } return lo }

export function simulate(bots, all, { from, to, cash = 1000 } = {}) {
  const coins = Object.keys(all)
  const acct = bots.map(b => ({ b, cash, pos: new Map(), cool: {}, trades: [], curve: [], fees: 0 }))
  const eqOf = (A, mark) => A.cash + [...A.pos.values()].reduce((s, p) => s + p.dir * p.sz * ((mark(p.coin) ?? p.entry) - p.entry), 0)
  const exit = (A, p, px, T, kind) => {
    const fill = px * (1 - p.dir * SLIP)
    const fee = fill * p.sz * FEE
    const pnl = p.dir * p.sz * (fill - p.entry) - fee
    A.cash += pnl; A.fees += fee
    A.trades.push({ coin: p.coin, side: p.side, t0: p.openedAt, t1: T, pnl: pnl - p.fee0, kind })
    A.pos.delete(p.coin)
    A.cool[p.coin] = T + (kind === 'stop' && pnl < 0 ? (A.b.coolStop ?? DAY) : DAY)
  }
  for (let T = from; T < to; T += DAY) {
    // What had closed by T, per coin, and the candle the day T then plays.
    const daily = {}, today = {}
    for (const coin of coins) {
      const c = all[coin], i = idxAt(c, T)
      if (i < 2) continue
      daily[coin] = c.slice(0, i)
      if (c[i]?.t === T) today[coin] = c[i]
    }
    const lastPx = (coin) => daily[coin]?.at(-1)?.c ?? null
    for (const A of acct) {
      for (const [c, u] of Object.entries(A.cool)) if (u <= T) delete A.cool[c]
      const held = [...A.pos.values()].map(p => ({ coin: p.coin, side: p.side, openedAt: p.openedAt }))
      let wanted = null
      try { wanted = A.b.decide({ now: T, daily, held, cool: A.cool, funding: {}, readings: {}, fast: {}, marks: {} }) } catch (e) { wanted = null }
      if (Array.isArray(wanted)) {
        const { close, open } = planOf(held, wanted)
        for (const h of close) { const p = A.pos.get(h.coin), px = lastPx(h.coin); if (p && px) exit(A, p, px, T, 'close') }
        for (const w of wanted) {
          const p = A.pos.get(w.coin)
          if (!p || !(w.stopPx > 0)) continue
          const px = lastPx(w.coin)
          if (p.dir > 0 ? w.stopPx >= px : w.stopPx <= px) continue
          if (p.stop == null || (p.dir > 0 ? w.stopPx > p.stop : w.stopPx < p.stop)) p.stop = w.stopPx
        }
        for (const w of open) {
          const px = lastPx(w.coin)
          if (!(px > 0) || !today[w.coin]) continue
          const lev = w.lev ?? A.b.lev
          const eq = eqOf(A, lastPx)
          const used = [...A.pos.values()].reduce((s, p) => s + p.sz * p.entry / p.lev, 0)
          const notional = Math.min(eq * 0.98 * lev / A.b.max, Math.max(0, eq - used) * 0.97 * lev)
          if (notional < 10) continue
          const dir = w.side === 'long' ? 1 : -1
          const fill = px * (1 + dir * SLIP), sz = notional / fill, fee0 = fill * sz * FEE
          A.cash -= fee0; A.fees += fee0
          A.pos.set(w.coin, { coin: w.coin, side: w.side, dir, sz, entry: fill, lev, openedAt: T, fee0: 0,
            stop: w.stopPct ? fill * (1 - dir * w.stopPct / 100) : null, tp: w.tpPct ? fill * (1 + dir * w.tpPct / 100) : null })
          // The entry fee is already in cash; the trade's own pnl carries it for the win rate.
          A.pos.get(w.coin).fee0 = fee0
        }
      }
      // The day plays.
      for (const p of [...A.pos.values()]) {
        const k = today[p.coin]
        if (!k) continue
        const L = p.dir > 0
        const gapStop = p.stop != null && (L ? k.o <= p.stop : k.o >= p.stop)
        const hitStop = p.stop != null && (L ? k.l <= p.stop : k.h >= p.stop)
        const gapTp = p.tp != null && (L ? k.o >= p.tp : k.o <= p.tp)
        const hitTp = p.tp != null && (L ? k.h >= p.tp : k.l <= p.tp)
        if (gapStop) exit(A, p, k.o, T + DAY / 2, 'stop')
        else if (gapTp) exit(A, p, k.o, T + DAY / 2, 'tp')
        else if (hitStop) exit(A, p, p.stop, T + DAY / 2, 'stop')
        else if (hitTp) exit(A, p, p.tp, T + DAY / 2, 'tp')
      }
      A.curve.push([T + DAY, eqOf(A, (c) => today[c]?.c ?? lastPx(c))])
    }
  }
  return acct.map(A => stats(A, cash))
}

export function stats(A, start) {
  let peak = -Infinity, dd = 0
  for (const [, v] of A.curve) { peak = Math.max(peak, v); dd = Math.max(dd, (peak - v) / peak * 100) }
  const end = A.curve.at(-1)?.[1] ?? start
  const ts = A.trades, wins = ts.filter(t => t.pnl > 0)
  const gw = wins.reduce((s, t) => s + t.pnl, 0), gl = -ts.filter(t => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0)
  return { id: A.b.id, ret: (end / start - 1) * 100, maxDD: dd, trades: ts.length, winRate: ts.length ? wins.length / ts.length * 100 : null,
    pf: gl > 0 ? gw / gl : null, stops: ts.filter(t => t.kind === 'stop').length, fees: A.fees, curve: A.curve, tradesList: ts }
}
