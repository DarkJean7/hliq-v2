// Replays an Oracle bot hour by hour against the Oracle's real call log and 4h candles, the way
// src/agentrunner.js runs it: decide() → close / trim / tighten stops / open, stops filled by price.
// Used by tests/oracle3-backtest.mjs. Prices inside a 4h candle are drawn open→close; a stop inside
// the candle's high/low is filled at the stop. Fees + slippage 0.1% a side; funding left out.
const HOUR = 3600e3, H4 = 4 * HOUR
const COST = 0.001

/** log: [[coin, hours, score, sigma, t]]; candles: { coin: [[t,o,h,l,c]] } (4h). */
// seed: positions held at `from` ([{ coin, side, sz, entry, stop, lev }]) with the account worth
// seedEq then — so a replay can pick up a live bot mid-trade.
export function simulate(bot, { log, candles, from, to, startEq = 1000, seed = [], seedEq = null, cool = 24 * HOUR, index }) {
  const by24 = {}, by1 = {}
  for (const [coin, hrs, score, sigma, t] of log) {
    const m = hrs === 24 ? by24 : hrs === 1 ? by1 : null
    if (m) (m[coin] ??= []).push({ score, sigma, t })
  }
  for (const m of [by24, by1]) for (const k in m) m[k].sort((a, b) => a.t - b.t)
  const latest = (m, T) => {
    const out = {}
    for (const [coin, rows] of Object.entries(m)) {
      let lo = 0, hi = rows.length - 1, best = -1
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (rows[mid].t <= T) { best = mid; lo = mid + 1 } else hi = mid - 1 }
      if (best >= 0) out[coin] = rows[best]
    }
    return out
  }
  const candleAt = (coin, T) => {
    const c = candles[coin]; if (!c) return null
    let lo = 0, hi = c.length - 1
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (c[mid][0] <= T && T < c[mid][0] + H4) return c[mid]; if (c[mid][0] > T) hi = mid - 1; else lo = mid + 1 }
    return null
  }
  const mark = (coin, T) => { const k = candleAt(coin, T); return k ? k[1] + (k[4] - k[1]) * ((T - k[0]) / H4) : null }

  let cash = startEq
  const pos = new Map()            // coin → { side, sz, entry, stop, openedAt, sz0, bestPx, tier, lev }
  const journal = [], curve = []
  const coolUntil = {}
  const upnlOf = (p, px) => (p.side === 'long' ? 1 : -1) * p.sz * (px - p.entry)
  const equityAt = (T) => cash + [...pos].reduce((s, [c, p]) => s + upnlOf(p, mark(c, T) ?? p.entry), 0)
  for (const s of seed) pos.set(s.coin, { side: s.side, sz: s.sz, sz0: s.sz, entry: s.entry, stop: s.stop, openedAt: from, bestPx: s.entry, tier: 0, lev: s.lev ?? bot.lev })
  if (seedEq != null) cash += seedEq - equityAt(from)
  const closeSz = (coin, p, sz, px, T, kind, why) => {
    const pnl = (p.side === 'long' ? 1 : -1) * sz * (px - p.entry) - sz * px * COST
    cash += pnl; p.sz -= sz
    journal.push({ t: T, kind, coin, side: p.side, px, sz, pnl, why })
    if (p.sz <= 1e-12) pos.delete(coin)
    return pnl
  }

  for (let T = from; T <= to; T += HOUR) {
    // Stops, through the hour just gone: the candle's range when this hour starts a new candle.
    for (const [coin, p] of [...pos]) {
      if (!(p.stop > 0)) continue
      const k = candleAt(coin, T - 1)
      if (!k) continue
      const lo = Math.min(mark(coin, T - HOUR) ?? k[3], mark(coin, T - 1) ?? k[3]), hi = Math.max(mark(coin, T - HOUR) ?? k[2], mark(coin, T - 1) ?? k[2])
      const L = (T - 1) - k[0] < HOUR ? Math.min(lo, k[3]) : lo, Hh = (T - 1) - k[0] < HOUR ? Math.max(hi, k[2]) : hi
      const hit = p.side === 'long' ? L <= p.stop : Hh >= p.stop
      if (hit) { const pnl = closeSz(coin, p, p.sz, p.stop, T, 'stop', p.stop > 0 && upnlOf(p, p.stop) > 0 ? 'trailing stop' : 'stop'); coolUntil[coin] = T + (pnl < 0 && bot.coolStop ? bot.coolStop : cool) }
    }
    const R24 = latest(by24, T), R1 = latest(by1, T)
    const eq = equityAt(T)
    const held = [...pos].map(([coin, p]) => {
      const m = mark(coin, T) ?? p.entry, u = upnlOf(p, m)
      p.bestPx = p.side === 'long' ? Math.max(p.bestPx, m) : Math.min(p.bestPx, m)
      return { coin, side: p.side, openedAt: p.openedAt, entryPx: p.entry, mark: m, szi: p.side === 'long' ? p.sz : -p.sz, sz0: p.sz0, upnl: u, bestPx: p.bestPx, tier: p.tier ?? 0, stopPx: p.stop }
    })
    const ctx = { now: T, readings: R24, fast: R1, held, cool: Object.fromEntries(Object.entries(coolUntil).filter(([, u]) => u > T)), equity: eq, marks: {}, index }
    const wanted = bot.decide(ctx)
    if (wanted) {
      const want = new Map(wanted.map(w => [w.coin, w]))
      for (const h of held) if (want.get(h.coin)?.side !== h.side) { const p = pos.get(h.coin); closeSz(h.coin, p, p.sz, h.mark, T, 'close', wanted.find(w => w.coin === h.coin)?.why ?? 'no longer qualifies'); coolUntil[h.coin] = T + cool }
      for (const w of wanted) {
        const p = pos.get(w.coin)
        if (!p || p.side !== w.side) continue
        const m = mark(w.coin, T)
        if (w.trim?.frac > 0 && m) { closeSz(w.coin, p, p.sz * w.trim.frac, m, T, 'trim', w.trim.why ?? w.why); p.tier = w.trim.tier }
        if (w.stopPx > 0 && m && (p.side === 'long' ? w.stopPx < m : w.stopPx > m) && (p.side === 'long' ? w.stopPx > p.stop : w.stopPx < p.stop)) p.stop = w.stopPx
      }
      const eq2 = equityAt(T)
      for (const w of wanted) {
        if (pos.has(w.coin)) continue
        const px = mark(w.coin, T)
        if (!(px > 0)) continue
        const lev = w.lev ?? bot.lev
        const used = [...pos].reduce((s, [c, p]) => s + p.sz * (mark(c, T) ?? p.entry) / p.lev, 0)
        const free = Math.max(0, eq2 - used)
        const target = w.notional != null ? w.notional : eq2 * 0.98 * lev / bot.max
        const notional = Math.min(target, free * 0.97 * lev)
        if (notional < 10) continue
        const sz = notional / px
        cash -= notional * COST
        const stop = w.stopPct ? px * (w.side === 'long' ? 1 - w.stopPct / 100 : 1 + w.stopPct / 100) : null
        pos.set(w.coin, { side: w.side, sz, sz0: sz, entry: px, stop, openedAt: T, bestPx: px, tier: 0, lev })
        journal.push({ t: T, kind: 'open', coin: w.coin, side: w.side, px, sz, why: w.why })
      }
    }
    curve.push([T, equityAt(T)])
  }
  const end = curve.at(-1)[1]
  let peak = -Infinity, dd = 0, maxUp = 0
  for (const [, v] of curve) { peak = Math.max(peak, v); dd = Math.max(dd, (peak - v) / peak * 100); maxUp = Math.max(maxUp, (v / startEq - 1) * 100) }
  return { end, ret: (end / startEq - 1) * 100, maxDD: dd, maxUp, journal, curve, open: [...pos.keys()] }
}
