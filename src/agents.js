/**
 * The Agent Arena: shared paper agents, each trading its own $1,000 paper account on the server.
 * "go with 1 + 3, shared" — an agent that follows the Oracle's own calls, a few simple personas
 * beside it, and buy-and-hold BTC as the line every one of them has to beat.
 *
 * This file only DECIDES: pure functions from what an agent can see to the positions it wants.
 * src/agentrunner.js does the trading, through the same paper engine a person's account uses
 * (src/paperhost.js withStore → src/paper.js), so an agent pays the same fees, slippage and
 * funding and is stopped out by the same server tick.
 *
 * What an agent sees (ctx):
 *   now
 *   readings: { coin: { score, sigma, t } }  the Oracle's latest 24h call per market (server log)
 *   daily:    { coin: [{t,o,h,l,c,v}] }      daily candles the Oracle's logger keeps on disk
 *   funding:  { coin: hourly rate (fraction) } from metaAndAssetCtxs
 *   held:     [{ coin, side: 'long'|'short', openedAt }]
 *   cool:     { coin: until }                 a coin just closed is not reopened at once
 *
 * decide() answers the FULL list of positions the agent wants after this run — the ones it keeps
 * and the ones it opens — each with the reason, in words a person can read in the journal.
 * Anything held and not in the list is closed. A kept position is kept whole — except by Oracle 3.0
 * (src/oracle3.js), which may ask the runner to take part of a winner off (`trim`).
 *
 * Empty is not unknown: an agent whose data is missing (no readings, no candles) answers null —
 * "could not look" — and the runner leaves its positions alone rather than closing them all.
 */

const DAY = 864e5, HOUR = 3600e3

/** Percent return over the last `days` daily closes. Null when the history does not reach. */
export function retOver(daily, days) {
  const c = daily ?? []
  if (c.length < days + 1) return null
  const a = c[c.length - 1 - days].c, b = c[c.length - 1].c
  return a > 0 && b > 0 ? (b / a - 1) * 100 : null
}

/** The liquid markets: the top `n` by average daily notional over 30 days, with ≥ 60 days of history. */
export function liquidUniverse(daily, n = 25) {
  const rows = []
  for (const [coin, c] of Object.entries(daily ?? {})) {
    // HIP-3 markets ("xyz:NVDA") compete on the same terms as main-dex perps: "make sure all bots
    // accept hip3". The runner prices their dexes (agentrunner.js) so a pick can be opened.
    if (!c || c.length < 60) continue
    const last = c.slice(-30)
    const ntl = last.reduce((s, k) => s + (k.v || 0) * (k.c || 0), 0) / last.length
    if (ntl > 0) rows.push({ coin, ntl })
  }
  return rows.sort((a, b) => b.ntl - a.ntl).slice(0, n).map(r => r.coin)
}

export const pct = (x, d = 1) => (x >= 0 ? '+' : '') + x.toFixed(d) + '%'
export const fr = (f) => (f * 100).toFixed(4) + '%/h'

/** Keep what still qualifies, then fill the free slots with the best new ones not cooling down. */
export function fill(keep, fresh, max, ctx) {
  const out = [...keep].slice(0, max)
  const have = new Set(out.map(x => x.coin))
  for (const f of fresh) {
    if (out.length >= max) break
    if (have.has(f.coin) || (ctx.cool?.[f.coin] ?? 0) > ctx.now) continue
    out.push(f); have.add(f.coin)
  }
  return out
}

/**
 * The markets an agent chooses from. Normally the 25 most traded (liquidUniverse), and too few of
 * those means the data is missing. With ctx.only — Infinite Forest (src/mktreplayarena.js), where a
 * run is one coin — the same rule is applied to that coin alone, if it has the 60 days of history
 * the full universe requires. The live Bot Pit never sets it.
 */
export function universeOf(ctx) {
  if (!ctx.only) return liquidUniverse(ctx.daily)
  return (ctx.daily?.[ctx.only]?.length ?? 0) >= 60 ? [ctx.only] : []
}
export const enough = (ctx, uni) => uni.length >= (ctx.only ? 1 : 10)

/** Mean close of the last `n` daily candles. Null when the history does not reach. */
export function smaOf(daily, n) {
  const c = daily ?? []
  if (c.length < n) return null
  return c.slice(-n).reduce((s, k) => s + k.c, 0) / n
}

/**
 * Bull and Bear: the same trend rule, one side each. Enter on a 30-day move of 10% or more that
 * the last week still agrees with; keep while the 30-day holds 5% the right way.
 */
function oneSided(ctx, bot, side) {
  const uni = universeOf(ctx)
  if (!enough(ctx, uni)) return null
  const dir = side === 'long' ? 1 : -1
  const keep = []
  for (const h of ctx.held ?? []) {
    if (h.side !== side) continue                                            // never holds the other side
    const r30 = retOver(ctx.daily[h.coin], 30)
    if (r30 == null) { keep.push({ coin: h.coin, side, why: 'no candles: kept' }); continue }
    if (r30 * dir >= 5) keep.push({ coin: h.coin, side, why: `30d ${pct(r30)}, trend holding` })
  }
  const cands = uni.map(coin => ({ coin, r30: retOver(ctx.daily[coin], 30), r7: retOver(ctx.daily[coin], 7) }))
    .filter(x => x.r30 != null && x.r7 != null && x.r30 * dir >= 10 && x.r7 * dir > 0)
    .sort((a, b) => (b.r30 - a.r30) * dir)
    .map(x => ({ coin: x.coin, side, stopPct: 12, why: `30d ${pct(x.r30)}, 7d ${pct(x.r7)}: ${side === 'long' ? 'still rising' : 'still falling'}` }))
  return fill(keep, cands, bot.max, ctx)
}

export const AGENTS = [
  {
    id: 'oracle', name: 'Oracle', color: '#4da3ff', lev: 2, max: 3, every: HOUR,
    blurb: ['Trades the Oracle\'s own 24-hour calls. Opens the 3 strongest (score 40 or more, long or short), stop at two of the call\'s expected moves, and closes when the call fades below 15 or flips.',
            'Opera las propias lecturas de 24 h del Oráculo. Abre las 3 más fuertes (puntuación 40 o más, largo o corto), stop a dos movimientos esperados, y cierra cuando la lectura baja de 15 o se invierte.'],
    decide(ctx) {
      const fresh = Object.entries(ctx.readings ?? {}).filter(([, r]) => r && Number.isFinite(r.score) && ctx.now - r.t < 6 * HOUR)
      if (!fresh.length) return null
      const R = Object.fromEntries(fresh)
      const keep = []
      for (const h of ctx.held ?? []) {
        const r = R[h.coin]
        if (!r) { keep.push({ coin: h.coin, side: h.side, why: 'no fresh call: kept' }); continue }   // unknown ≠ faded
        const s = h.side === 'long' ? r.score : -r.score
        if (s >= 15) keep.push({ coin: h.coin, side: h.side, why: `call still ${r.score > 0 ? '+' : ''}${r.score}` })
      }
      const cands = fresh.filter(([, r]) => Math.abs(r.score) >= 40).sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score))
        .map(([coin, r]) => ({ coin, side: r.score > 0 ? 'long' : 'short', stopPct: Math.min(15, Math.max(3, 200 * (r.sigma || 0.03))), why: `Oracle 24h call ${r.score > 0 ? '+' : ''}${r.score}` }))
      return fill(keep, cands, this.max, ctx)
    },
  },
  {
    id: 'momentum', name: 'Momentum', color: '#a78bfa', lev: 2, max: 4, every: 24 * HOUR,
    blurb: ['Rides the strongest 30-day trends among the 25 most traded markets: long the 2 best (+10% or more), short the 2 worst (−10% or less). Re-checked daily; a position is kept while it stays in the top 5 of its side. 12% stop.',
            'Sigue las tendencias de 30 días más fuertes entre los 25 mercados más operados: largo en los 2 mejores (+10% o más), corto en los 2 peores (−10% o menos). Revisa a diario; mantiene mientras siga entre los 5 primeros de su lado. Stop 12%.'],
    decide(ctx) {
      const uni = universeOf(ctx)
      if (!enough(ctx, uni)) return null
      const rows = uni.map(coin => ({ coin, r: retOver(ctx.daily[coin], 30) })).filter(x => x.r != null).sort((a, b) => b.r - a.r)
      const top5 = new Set(rows.slice(0, 5).filter(x => x.r > 0).map(x => x.coin)), bot5 = new Set(rows.slice(-5).filter(x => x.r < 0).map(x => x.coin))
      const r30 = Object.fromEntries(rows.map(x => [x.coin, x.r]))
      const keep = (ctx.held ?? []).filter(h => (h.side === 'long' ? top5 : bot5).has(h.coin)).map(h => ({ coin: h.coin, side: h.side, why: `30d ${pct(r30[h.coin])}, still top 5` }))
      const longs = rows.filter(x => x.r >= 10).slice(0, 2).map(x => ({ coin: x.coin, side: 'long', stopPct: 12, why: `30d ${pct(x.r)}: among the strongest` }))
      const shorts = rows.filter(x => x.r <= -10).reverse().slice(0, 2).map(x => ({ coin: x.coin, side: 'short', stopPct: 12, why: `30d ${pct(x.r)}: among the weakest` }))
      return fill(keep, [...longs, ...shorts], this.max, ctx)
    },
  },
  {
    id: 'dip', name: 'Dip buyer', color: '#22d3ee', lev: 2, max: 3, every: 24 * HOUR,
    blurb: ['Buys the sharpest 7-day drops (−12% or worse) among the 25 most traded markets, betting on a bounce. Sells when the week turns positive or after 5 days. 12% stop.',
            'Compra las caídas de 7 días más fuertes (−12% o peor) entre los 25 mercados más operados, apostando a un rebote. Vende cuando la semana vuelve a positivo o a los 5 días. Stop 12%.'],
    decide(ctx) {
      const uni = universeOf(ctx)
      if (!enough(ctx, uni)) return null
      const keep = []
      for (const h of ctx.held ?? []) {
        const r = retOver(ctx.daily[h.coin], 7)
        const age = ctx.now - (h.openedAt ?? ctx.now)
        if (r == null) { keep.push({ coin: h.coin, side: h.side, why: 'no candles: kept' }); continue }
        if (r < 0 && age < 5 * DAY) keep.push({ coin: h.coin, side: h.side, why: `7d ${pct(r)}, day ${Math.floor(age / DAY) + 1} of 5` })
      }
      const cands = uni.map(coin => ({ coin, r: retOver(ctx.daily[coin], 7) })).filter(x => x.r != null && x.r <= -12).sort((a, b) => a.r - b.r)
        .map(x => ({ coin: x.coin, side: 'long', stopPct: 12, why: `7d ${pct(x.r)}: oversold` }))
      return fill(keep, cands, this.max, ctx)
    },
  },
  {
    id: 'funding', name: 'Funding fader', color: '#f472b6', lev: 2, max: 3, every: 4 * HOUR,
    blurb: ['Bets against the crowded side and collects the funding: shorts where longs pay 0.005%/h or more, longs where shorts pay 0.003%/h or more, among the 25 most traded markets. Kept while the crowd is still paying. 10% stop.',
            'Apuesta contra el lado saturado y cobra el funding: corto donde los largos pagan 0,005%/h o más, largo donde los cortos pagan 0,003%/h o más, entre los 25 mercados más operados. Mantiene mientras sigan pagando. Stop 10%.'],
    decide(ctx) {
      const uni = universeOf(ctx)
      const F = ctx.funding ?? {}
      if (!enough(ctx, uni) || !Object.keys(F).length) return null
      const keep = []
      for (const h of ctx.held ?? []) {
        const f = F[h.coin]
        if (!Number.isFinite(f)) { keep.push({ coin: h.coin, side: h.side, why: 'no funding rate: kept' }); continue }
        if (h.side === 'short' ? f >= 0.00001 : f <= -0.00001) keep.push({ coin: h.coin, side: h.side, why: `funding ${fr(f)}, still paid` })
      }
      const cands = uni.filter(c => Number.isFinite(F[c])).map(c => ({ coin: c, f: F[c] }))
        .filter(x => x.f >= 0.00005 || x.f <= -0.00003).sort((a, b) => Math.abs(b.f) - Math.abs(a.f))
        .map(x => ({ coin: x.coin, side: x.f > 0 ? 'short' : 'long', stopPct: 10, why: `funding ${fr(x.f)}: ${x.f > 0 ? 'longs' : 'shorts'} crowded` }))
      return fill(keep, cands, this.max, ctx)
    },
  },
  // ── "lets add more bots. like for example a scalper one, a shorter only, long only, etc" ──
  {
    id: 'scalper', name: 'Scalper', color: '#fb923c', lev: 3, max: 3, every: HOUR, fast: true,
    blurb: ['Trades the Oracle\'s 1-hour calls: the 3 strongest with a score of 50 or more, long or short, with a tight stop (1.5–4%, from the call\'s expected move). Out when the call fades below 20 or flips, or after 6 hours, whichever comes first.',
            'Opera las lecturas de 1 hora del Oráculo: las 3 más fuertes con puntuación de 50 o más, largo o corto, con un stop ajustado (1,5–4%, según el movimiento esperado). Sale cuando la lectura baja de 20 o se invierte, o a las 6 horas, lo que ocurra primero.'],
    decide(ctx) {
      const fresh = Object.entries(ctx.fast ?? {}).filter(([, r]) => r && Number.isFinite(r.score) && ctx.now - r.t < 2 * HOUR)
      if (!fresh.length) return null
      const R = Object.fromEntries(fresh)
      const keep = []
      for (const h of ctx.held ?? []) {
        const age = ctx.now - (h.openedAt ?? ctx.now)
        if (age >= 6 * HOUR) continue                                          // a scalp, not a position
        const r = R[h.coin]
        if (!r) { keep.push({ coin: h.coin, side: h.side, why: 'no fresh 1h call: kept' }); continue }
        const s = h.side === 'long' ? r.score : -r.score
        if (s >= 20) keep.push({ coin: h.coin, side: h.side, why: `1h call still ${r.score > 0 ? '+' : ''}${r.score}, ${Math.floor(age / HOUR)}h of 6` })
      }
      const cands = fresh.filter(([, r]) => Math.abs(r.score) >= 50).sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score))
        .map(([coin, r]) => ({ coin, side: r.score > 0 ? 'long' : 'short', stopPct: Math.min(4, Math.max(1.5, 150 * (r.sigma || 0.01))), why: `Oracle 1h call ${r.score > 0 ? '+' : ''}${r.score}` }))
      return fill(keep, cands, this.max, ctx)
    },
  },
  {
    id: 'bull', name: 'Bull', color: '#a3e635', lev: 2, max: 3, every: 24 * HOUR,
    blurb: ['Long only. Buys the 3 strongest 30-day trends (+10% or more) among the 25 most traded markets that are still rising this week. Kept while the 30-day stays at +5% or better. 12% stop.',
            'Solo largo. Compra las 3 tendencias de 30 días más fuertes (+10% o más) entre los 25 mercados más operados que siguen subiendo esta semana. Mantiene mientras los 30 días sigan en +5% o más. Stop 12%.'],
    decide(ctx) { return oneSided(ctx, this, 'long') },
  },
  {
    id: 'bear', name: 'Bear', color: '#6366f1', lev: 2, max: 3, every: 24 * HOUR,
    blurb: ['Short only. Sells the 3 weakest 30-day trends (−10% or worse) among the 25 most traded markets that are still falling this week. Kept while the 30-day stays at −5% or worse. 12% stop.',
            'Solo corto. Vende las 3 tendencias de 30 días más débiles (−10% o peor) entre los 25 mercados más operados que siguen bajando esta semana. Mantiene mientras los 30 días sigan en −5% o peor. Stop 12%.'],
    decide(ctx) { return oneSided(ctx, this, 'short') },
  },
  {
    id: 'breakout', name: 'Breakout', color: '#14b8a6', lev: 2, max: 3, every: 24 * HOUR,
    blurb: ['Buys a close at a new 20-day high and sells one at a new 20-day low, among the 25 most traded markets. Out when the price crosses back over its 10-day average, or after 10 days. 8% stop.',
            'Compra un cierre en un nuevo máximo de 20 días y vende uno en un nuevo mínimo de 20 días, entre los 25 mercados más operados. Sale cuando el precio cruza de vuelta su media de 10 días, o a los 10 días. Stop 8%.'],
    decide(ctx) {
      const uni = universeOf(ctx)
      if (!enough(ctx, uni)) return null
      const keep = []
      for (const h of ctx.held ?? []) {
        const c = ctx.daily[h.coin], ma = smaOf(c, 10), last = c?.at(-1)?.c
        const age = ctx.now - (h.openedAt ?? ctx.now)
        if (ma == null || !(last > 0)) { keep.push({ coin: h.coin, side: h.side, why: 'no candles: kept' }); continue }
        if (age >= 10 * DAY) continue
        if (h.side === 'long' ? last > ma : last < ma) keep.push({ coin: h.coin, side: h.side, why: `${h.side === 'long' ? 'above' : 'below'} its 10-day average, day ${Math.floor(age / DAY) + 1} of 10` })
      }
      const cands = []
      for (const coin of uni) {
        const c = ctx.daily[coin]
        if (!c || c.length < 22) continue
        const last = c.at(-1).c, prev = c.slice(-21, -1).map(k => k.c)
        const hi = Math.max(...prev), lo = Math.min(...prev)
        if (last > hi) cands.push({ coin, side: 'long', stopPct: 8, x: last / hi - 1, why: `closed at a 20-day high (${pct((last / hi - 1) * 100)} past it)` })
        else if (last < lo) cands.push({ coin, side: 'short', stopPct: 8, x: 1 - last / lo, why: `closed at a 20-day low (${pct(-(1 - last / lo) * 100)} under it)` })
      }
      return fill(keep, cands.sort((a, b) => b.x - a.x), this.max, ctx)
    },
  },
  {
    id: 'hodl', name: 'HODL BTC', color: '#94a3b8', lev: 1, max: 1, every: 24 * HOUR, baseline: true,
    blurb: ['The benchmark: bought BTC at 1× on day one and never sells. A bot that cannot beat this is not adding anything.',
            'La referencia: compró BTC a 1× el primer día y nunca vende. Un bot que no supera esto no aporta nada.'],
    decide(ctx) { return [{ coin: 'BTC', side: 'long', why: (ctx.held ?? []).length ? 'held since day one' : 'buy and hold' }] },
  },
]
export const AGENT_IDS = AGENTS.map(a => a.id)
export const agentById = (id) => AGENTS.find(a => a.id === id) ?? null

/**
 * What to do, from what is held and what is wanted: { close: [held], open: [wanted] }.
 * Null `wanted` (the agent could not look) does nothing at all.
 */
export function planOf(held, wanted) {
  if (!Array.isArray(wanted)) return { close: [], open: [] }
  const want = new Map(wanted.map(w => [w.coin, w]))
  const close = (held ?? []).filter(h => want.get(h.coin)?.side !== h.side)
  const keep = new Set((held ?? []).filter(h => !close.includes(h)).map(h => h.coin))
  const open = wanted.filter(w => !keep.has(w.coin))
  return { close, open }
}

/** Size for a new position: an equal share of equity × leverage, floored to the market's decimals. */
export function sizeFor(equity, lev, max, px, szDecimals = 4) {
  if (!(equity > 0) || !(px > 0)) return 0
  const f = 10 ** Math.max(0, szDecimals)
  return Math.floor((equity * lev / max) / px * f) / f
}

/** Largest peak-to-trough fall of an equity curve, in percent (0 when it only rose). */
export function maxDrawdown(curve) {
  let peak = -Infinity, dd = 0
  for (const [, v] of curve ?? []) { if (v > peak) peak = v; if (peak > 0) dd = Math.max(dd, (peak - v) / peak * 100) }
  return dd
}

/** At most n points, evenly picked, always keeping the last. */
export function thin(curve, n = 300) {
  const c = curve ?? []
  if (c.length <= n) return c
  const step = (c.length - 1) / (n - 1)
  return Array.from({ length: n }, (_, i) => c[Math.round(i * step)])
}

/** The value of a curve at time t: the last point at or before it (null before the curve begins). */
export function valueAt(curve, t) {
  let v = null
  for (const [x, y] of curve) { if (x > t) break; v = y }
  return v
}
