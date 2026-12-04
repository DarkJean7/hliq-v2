// A backtester for the Bot Pit's candle bots (src/agents.js, src/agents2.js): the SAME decide()
// the live runner calls, fed only the candles that had closed by the moment it is called.
//
// STEP. The loop advances by `step`, and a bot's decide() is called when `every` has elapsed
// since its last call — so a bot's cadence is part of the simulation rather than something the
// harness ignores. Two modes, one loop:
//
//   step = DAY (default)   Each day at 00:00 UTC. `every` cannot bite, since no bot runs more
//                          often than the loop: every bot decides once a day whatever it asks
//                          for. This is what this file did before, and the numbers are unchanged.
//   step = 4h, h4 given    Each 4 hours. The daily series handed to decide() then carries a
//                          PARTIAL candle for the day so far, built from the 4h candles that have
//                          closed — which is what the live bots actually read: the Oracle logger
//                          patches the last daily candle's close with the live price
//                          (src/oraclelogger.js patchLast), so `last` and even smaOf() move
//                          intraday. A daily stepper cannot show a cadence change at all; this
//                          can, at 4h resolution, which is the finest the production logger keeps
//                          (SPAN in oraclelogger) and so the finest a live bot could have seen.
//
// Comparing a daily-stepped run with a 4h-stepped one is comparing two things at once: max
// drawdown is read off the equity curve, and a 4h curve has six times the samples, so it finds
// dips a daily curve steps over. Compare 4h against 4h.
//
// Each time a bot is due:
//   decide → close what it no longer wants at the last close, tighten trailing stops (stopPx,
//   only ever tighter), take any scale-out it asks for (trim), open what it wants at the last
//   close, sized as the runner sizes (equity × 0.98 × lev ÷ max, never past the free margin)
//   with its stop and take-profit.
// Then the step's candle plays: a stop or target the OPEN gapped past fills at the open;
// otherwise the stop is tested before the target (the adverse extreme first, as src/mktreplay.js
// barPath), so a bar that touched both counts as the loss.
// Costs as the paper engine (src/paper.js PAPER_COSTS): 0.045% taker + 0.03% slippage per side.
//
// What it cannot see, and says so in the report: funding (no history on disk), liquidation (the
// stops sit well inside it at these leverages), and markets delisted before the candles were
// saved (the universe is today's listings: survivorship flatters every bot about equally).
import { planOf } from '../src/agents.js'
import { splitAdjusted } from '../src/agents2.js'

export const DAY = 864e5
export const H4 = 4 * 3600e3
const FEE = 0.00045, SLIP = 0.0003
const dayStart = (t) => Math.floor(t / DAY) * DAY

export function loadDaily(raw) {
  const out = {}
  // Split-adjusted as the live runner reads them (a raw HIP-3 split is a fake −88% day: a short
  // across it booked a 4× account as +466%).
  for (const [coin, rows] of Object.entries(raw)) out[coin] = splitAdjusted(coin, rows.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })).sort((a, b) => a.t - b.t))
  return out
}

/** First index with t >= T (binary search). */
function idxAt(c, T) { let lo = 0, hi = c.length; while (lo < hi) { const m = (lo + hi) >> 1; if (c[m].t < T) lo = m + 1; else hi = m } return lo }

export function simulate(bots, all, { from, to, cash = 1000, h4 = null, step = DAY } = {}) {
  // The series that PLAYS each step. With step = DAY that is the daily candles themselves, which
  // is why the daily mode is the old behaviour exactly rather than a second code path.
  const fine = step === DAY ? all : h4
  if (!fine) throw new Error('simulate: step < DAY needs h4 candles')
  const coins = Object.keys(all).filter(c => (fine[c]?.length ?? 0) > 0)

  const acct = bots.map(b => ({ b, cash, pos: new Map(), cool: {}, trades: [], curve: [], fees: 0, last: -Infinity }))
  const eqOf = (A, mark) => A.cash + [...A.pos.values()].reduce((s, p) => s + p.dir * p.sz * ((mark(p.coin) ?? p.entry) - p.entry), 0)

  /** Close `sz` of a position at `px`. Removes it when nothing is left. */
  const reduce = (A, p, sz, px, T, kind) => {
    const fill = px * (1 - p.dir * SLIP)
    const fee = fill * sz * FEE
    const pnl = p.dir * sz * (fill - p.entry) - fee
    A.cash += pnl; A.fees += fee
    const whole = sz >= p.sz - 1e-12
    // The entry fee rides on the trade that closes the last of it, so the win rate counts it once.
    A.trades.push({ coin: p.coin, side: p.side, t0: p.openedAt, t1: T, pnl: pnl - (whole ? p.fee0 : 0), kind })
    p.sz -= sz
    if (whole) {
      A.pos.delete(p.coin)
      A.cool[p.coin] = T + (kind === 'stop' && pnl < 0 ? (A.b.coolStop ?? DAY) : DAY)
    }
  }
  const exit = (A, p, px, T, kind) => reduce(A, p, p.sz, px, T, kind)

  // Per-coin walk state. The daily series a bot sees is mutated in place rather than re-sliced
  // every step: with a 4h step and eight bots that would be tens of millions of copied elements.
  const W = {}
  for (const coin of coins) {
    W[coin] = { dc: all[coin] ?? [], qc: fine[coin] ?? [], view: [], di: 0, qi: 0, part: null, day: -1 }
  }

  const view = {}, play = {}
  for (let T = from; T < to; T += step) {
    const D = dayStart(T)
    for (const coin of coins) {
      const w = W[coin]
      if (w.day !== D) {
        // Everything that closed before today joins the view; the day's partial starts over.
        while (w.di < w.dc.length && w.dc[w.di].t < D) w.view.push(w.dc[w.di++])
        w.part = null
        w.day = D
        w.qi = idxAt(w.qc, D)
      }
      // Fold in the finer candles that have closed since the last step.
      while (w.qi < w.qc.length && w.qc[w.qi].t < T) {
        const k = w.qc[w.qi++]
        w.part = w.part
          ? { t: D, o: w.part.o, h: Math.max(w.part.h, k.h), l: Math.min(w.part.l, k.l), c: k.c, v: (w.part.v || 0) + (k.v || 0) }
          : { t: D, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v }
      }
      view[coin] = w.view
      play[coin] = w.qc[w.qi]?.t === T ? w.qc[w.qi] : null
    }

    const lastPx = (coin) => {
      const w = W[coin]
      return w?.part?.c ?? w?.view.at(-1)?.c ?? null
    }

    for (const A of acct) {
      for (const [c, u] of Object.entries(A.cool)) if (u <= T) delete A.cool[c]

      if (T - A.last >= (A.b.every ?? DAY)) {
        A.last = T
        // The partial day joins the series the bot reads, exactly as patchLast does live, and
        // leaves again straight after: the view array is shared and long-lived.
        const pushed = []
        for (const coin of coins) if (W[coin].part) { W[coin].view.push(W[coin].part); pushed.push(coin) }
        // The best price seen is refreshed HERE, not every step: src/agentrunner.js reconcile()
        // updates it from the mark at each run, so a daily bot's trail can only know the price at
        // the moments it actually looked. Updating it every step would hand a daily bot a high it
        // never saw and flatter the very cadence this is measuring.
        for (const p of A.pos.values()) {
          const px = lastPx(p.coin)
          if (px > 0) p.bestPx = p.bestPx > 0 ? (p.dir > 0 ? Math.max(p.bestPx, px) : Math.min(p.bestPx, px)) : px
        }
        const eqNow = eqOf(A, lastPx)
        // The same fields reconcile() hands the live bots, so a decide() that reads them works
        // identically here (src/agentrunner.js:145-153).
        const held = [...A.pos.values()].map(p => ({
          coin: p.coin, side: p.side, openedAt: p.openedAt, entryPx: p.entry, mark: lastPx(p.coin),
          szi: p.dir * p.sz, sz0: p.sz0, bestPx: p.bestPx ?? null, tier: p.tier ?? 0,
          upnl: lastPx(p.coin) > 0 ? p.dir * p.sz * (lastPx(p.coin) - p.entry) : null,
        }))
        let wanted = null
        try { wanted = A.b.decide({ now: T, daily: view, held, cool: A.cool, equity: eqNow, funding: {}, readings: {}, fast: {}, marks: {} }) } catch { wanted = null }
        for (const coin of pushed) W[coin].view.pop()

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
          // A scale-out on a position it keeps (src/agentrunner.js reads w.trim the same way):
          // part of it closed at the mark, the step remembered so it is taken once.
          for (const w of wanted) {
            const p = A.pos.get(w.coin)
            if (!p || !(w.trim?.frac > 0) || p.side !== w.side) continue
            if (w.trim.tier != null && (p.tier ?? 0) >= w.trim.tier) continue
            const px = lastPx(w.coin)
            if (!(px > 0)) continue
            const sz = p.sz * Math.min(1, w.trim.frac)
            if (sz * px < 10) { p.tier = w.trim.tier ?? p.tier; continue }   // under the $10 minimum
            reduce(A, p, sz, px, T, 'trim')
            p.tier = w.trim.tier ?? p.tier
          }
          for (const w of open) {
            const px = lastPx(w.coin)
            if (!(px > 0) || !play[w.coin]) continue
            const lev = w.lev ?? A.b.lev
            const eq = eqOf(A, lastPx)
            const used = [...A.pos.values()].reduce((s, p) => s + p.sz * p.entry / p.lev, 0)
            const notional = Math.min(eq * 0.98 * lev / A.b.max, Math.max(0, eq - used) * 0.97 * lev)
            if (notional < 10) continue
            const dir = w.side === 'long' ? 1 : -1
            const fill = px * (1 + dir * SLIP), sz = notional / fill, fee0 = fill * sz * FEE
            A.cash -= fee0; A.fees += fee0
            // sz0 is the size it OPENED at and never shrinks: a scale-out step measured on what is
            // left would need a bigger move each time (src/oracle3.js scaleOut).
            A.pos.set(w.coin, { coin: w.coin, side: w.side, dir, sz, sz0: sz, entry: fill, lev, openedAt: T, fee0,
              tier: 0, bestPx: null,
              stop: w.stopPct ? fill * (1 - dir * w.stopPct / 100) : null,
              tp: w.tpPct ? fill * (1 + dir * w.tpPct / 100) : null })
          }
        }
      }

      // The step's candle plays.
      for (const p of [...A.pos.values()]) {
        const k = play[p.coin]
        if (!k) continue
        const L = p.dir > 0
        const gapStop = p.stop != null && (L ? k.o <= p.stop : k.o >= p.stop)
        const hitStop = p.stop != null && (L ? k.l <= p.stop : k.h >= p.stop)
        const gapTp = p.tp != null && (L ? k.o >= p.tp : k.o <= p.tp)
        const hitTp = p.tp != null && (L ? k.h >= p.tp : k.l <= p.tp)
        if (gapStop) exit(A, p, k.o, T + step / 2, 'stop')
        else if (gapTp) exit(A, p, k.o, T + step / 2, 'tp')
        else if (hitStop) exit(A, p, p.stop, T + step / 2, 'stop')
        else if (hitTp) exit(A, p, p.tp, T + step / 2, 'tp')
      }
      A.curve.push([T + step, eqOf(A, (c) => play[c]?.c ?? lastPx(c))])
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
    pf: gl > 0 ? gw / gl : null, stops: ts.filter(t => t.kind === 'stop').length, trims: ts.filter(t => t.kind === 'trim').length,
    tps: ts.filter(t => t.kind === 'tp').length, fees: A.fees, curve: A.curve, tradesList: ts }
}
