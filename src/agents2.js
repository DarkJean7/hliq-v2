/**
 * Bot Pit 2.0: a second version of every Bot Pit bot (not Rekt-01, not the HODL benchmark), each
 * aimed at what its first week showed was wrong with v1. "the 2.0 version of this bots should be
 * based on trying to tackle the current flaws ... some of them may be going down so those maybe
 * can be more aggressive". The v1 bots keep running beside them, so every card is a comparison.
 *
 * What v1 did wrong, from its journal (Nov 24 – Dec 1 2026):
 *   Momentum  shorted what had already crashed (SNDK −92% over 30 days); one 12% stop for every coin.
 *   Dip       bought a falling knife: XMR stopped out, bought again the next day, while Bear shorted it.
 *   Funding   24 trades for +$26: in and out every four hours, fees ate what the funding paid.
 *   Scalper   1.5–4% stops inside an hour's noise; 6 stop-outs.
 *   Bull      no trade all week: +10% over 30 days never happens in a falling market.
 *   Bear      shorted after a 30–43% fall, into the bounce; three stops at −$80 each.
 *   Breakout  one trade in a week: a 20-day closing high is too rare.
 *   Oracle    held a call until it faded, with no target.
 *
 * Shared by all of them: a stop sized from the coin's own daily range (ATR) instead of one flat
 * percentage; a stop that TRAILS (stopPx on a kept position — src/agentrunner.js only ever
 * tightens it); a longer wait after a stop-out (coolStop) than after a planned close.
 *
 * Same contract as src/agents.js: decide() answers the full list of positions wanted, null when
 * the data needed is missing. Extra fields a wanted position may carry (the runner reads them):
 *   tpPct   a take-profit, % from the fill
 *   stopPx  on a KEPT position: where its stop should now be (tightened, never loosened)
 * And on the bot: coolStop (ms after a stop-out), uses (which inputs the runner must load).
 *
 * Backtested against v1 on the server's daily candles before going live: tests/agents2-backtest.mjs.
 * The leverage is the backtest's, not the first proposal's: at 3–4× every candle bot fell 50–90%
 * from a peak, and Bull 2.0 lost 68% at 4× but made 23% at 1×. So 2× for the trend bots and the
 * Oracle ones, 1× for Dip 2.0 (steady, no edge yet) and Breakout 2.0 (the weakest at every
 * leverage, kept as the one to beat).
 */
import { retOver, smaOf, universeOf, liquidUniverse, enough, fill, pct, fr } from './agents.js'

const DAY = 864e5, HOUR = 3600e3
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x))
const sgn = (x) => (x > 0 ? '+' : '')

/** Average true range over n days, as a % of the last close. Null when the history does not reach. */
export function atrPct(daily, n = 14) {
  const c = daily ?? []
  if (c.length < n + 1) return null
  let s = 0
  for (let i = c.length - n; i < c.length; i++) {
    const k = c[i], pc = c[i - 1].c
    s += Math.max(k.h - k.l, Math.abs(k.h - pc), Math.abs(k.l - pc))
  }
  const last = c[c.length - 1].c
  return last > 0 ? s / n / last * 100 : null
}

/** Standard deviation of daily returns over n days (a fraction). Null when short. */
export function volOf(daily, n = 30) {
  const c = daily ?? []
  if (c.length < n + 1) return null
  const r = []
  for (let i = c.length - n; i < c.length; i++) if (c[i - 1].c > 0) r.push(c[i].c / c[i - 1].c - 1)
  if (r.length < n * 0.8) return null
  const m = r.reduce((a, b) => a + b, 0) / r.length
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / r.length)
}

/** A stop k ATRs away, in %, held between lo and hi. Null without the history. */
export function atrStop(daily, k, lo, hi) {
  const a = atrPct(daily)
  return a == null ? null : clamp(k * a, lo, hi)
}

/**
 * A chandelier trail: the best price since the position opened, less k ATRs (a long), or plus
 * them (a short). Only candles that OPENED after the entry count, so a high from before it is not
 * mistaken for one the trade reached. Null until there is one.
 */
export function chandelier(daily, side, openedAt, k = 3) {
  const c = daily ?? []
  const a = atrPct(c)
  if (a == null || !(openedAt > 0)) return null
  const since = c.filter(x => x.t >= openedAt)
  if (!since.length) return null
  const atr = a / 100 * c[c.length - 1].c
  return side === 'long' ? Math.max(...since.map(x => x.h)) - k * atr : Math.min(...since.map(x => x.l)) + k * atr
}

/**
 * Stock splits in HIP-3 markets. xyz:SNDK went from $753.69 to $92.58 overnight on 2026-11-20 and
 * xyz:KIOXIA from $357 to $114 inside one candle on 2026-09-28: not a crash, the same company in
 * more pieces. Read raw, a 30-day return of −92% (v1 Momentum shorted SNDK on exactly that) and, in
 * a backtest, a short that books the split as profit. A HIP-3 day that closes below 0.4× or above
 * 2.5× the day before is taken as a split: every earlier candle is scaled by the ratio, as a stock
 * chart adjusts, and the split day itself is flattened to its close (its range straddles the two
 * prices). Main-dex crypto is left alone — a coin really can lose 60% in a day.
 */
export function splitAdjusted(coin, candles) {
  const c = candles ?? []
  if (!String(coin).includes(':') || c.length < 2) return c
  let out = null
  for (let i = c.length - 1; i >= 1; i--) {
    const pc = (out ?? c)[i - 1].c, k = (out ?? c)[i]
    const r = pc > 0 ? k.c / pc : 1
    if (!(r < 0.4 || r > 2.5)) continue
    out ??= c.map(x => ({ ...x }))
    out[i] = { ...out[i], o: out[i].c, h: out[i].c, l: out[i].c }
    for (let j = 0; j < i; j++) { const x = out[j]; out[j] = { ...x, o: x.o * r, h: x.h * r, l: x.l * r, c: x.c * r, v: (x.v || 0) / r } }
  }
  return out ?? c
}

const ageOf = (ctx, h) => ctx.now - (h.openedAt ?? ctx.now)

/** The daily series without today's unfinished candle: a "close" is only a close once the day ends. */
export function closedDays(daily, now) {
  const c = daily ?? []
  return c.length && now < c[c.length - 1].t + DAY ? c.slice(0, -1) : c
}
const mainDex = (coin) => !String(coin).includes(':')

/**
 * Profit-taking for the candle bots. Scales a winner out in steps and pulls its stop up behind
 * each one, instead of holding the whole position until the trend breaks.
 *
 * Why: these bots had no target at all. A trade's profit only became real when the trend broke,
 * which is always some distance back from the best price it saw — Bear 2.0 reached about +30%
 * on the account and ended the year at +3%, having given all of it back, and that is the normal
 * outcome of the design rather than bad luck. Dip buyer 2.0 is the control: it is the one candle
 * bot that already took profit (tpPct: 10) and it is the one with a small drawdown.
 *
 * `at` is measured as a share of the ACCOUNT, not as a price move, so one step means the same
 * thing to a 1× bot and a 2× one. It is measured on the size the trade OPENED at (sz0): after a
 * trim the rest is smaller, and a step measured on what is left would need a bigger move each
 * time. Both of those follow src/oracle3.js scaleOut, which is the same idea on the Oracle bots
 * and the reason the fields this reads (entryPx, mark, sz0, bestPx, tier) are already on every
 * held position — src/agentrunner.js reconcile() fills them in for every agent, so nothing in the
 * runner had to change for this.
 *
 * `lock` pulls the stop to entry + lock × (best price seen − entry): break-even at the first
 * step, then a share of the move. The runner only ever tightens a stop, so this can never loosen
 * the chandelier trail that is already there — keepOnTrend takes whichever of the two is nearer.
 *
 * Returns { trim, stopPx } or null. The steps are tuned in tests/agents2-sweep.mjs, not by eye.
 */
export const TREND_TP = {
  steps: [{ at: 0.06, frac: 0.25, lock: 0 }, { at: 0.14, frac: 0.25, lock: 0.45 }, { at: 0.26, frac: 0.25, lock: 0.6 }],
}
export function takeProfit(h, eq, P = TREND_TP) {
  if (!(eq > 0) || !(h?.entryPx > 0) || !(h?.mark > 0)) return null
  const long = h.side === 'long', dir = long ? 1 : -1
  const sz0 = Math.abs(h.sz0 ?? h.szi ?? 0)
  if (!(sz0 > 0)) return null
  const share = dir * (h.mark - h.entryPx) * sz0 / eq
  const tier = h.tier ?? 0
  const out = {}
  const next = P.steps[tier]
  if (next && share >= next.at) {
    out.trim = { frac: next.frac, tier: tier + 1, why: `+${(share * 100).toFixed(1)}% of the account: ${Math.round(next.frac * 100)}% off` }
  }
  const done = out.trim ? out.trim.tier : tier
  if (done > 0) {
    const bestPx = h.bestPx > 0 ? (long ? Math.max(h.bestPx, h.mark) : Math.min(h.bestPx, h.mark)) : h.mark
    const px = h.entryPx + P.steps[done - 1].lock * (bestPx - h.entryPx)
    if (long ? px < h.mark : px > h.mark) out.stopPx = px
  }
  return Object.keys(out).length ? out : null
}

/** The nearer of two stops: a stop may only ever tighten (src/agentrunner.js). */
function tighter(side, a, b) {
  if (!(a > 0)) return b > 0 ? b : undefined
  if (!(b > 0)) return a
  return side === 'long' ? Math.max(a, b) : Math.min(a, b)
}

/** Trend bots: kept while the close is on the trend's side of its n-day average, trailed by a chandelier. */
function keepOnTrend(ctx, side, n, k = 3) {
  const keep = []
  for (const h of ctx.held ?? []) {
    if (h.side !== side && side !== 'both') continue
    const d = ctx.daily?.[h.coin], ma = smaOf(d, n), last = d?.at(-1)?.c
    if (ma == null || !(last > 0)) { keep.push({ coin: h.coin, side: h.side, why: 'no candles: kept' }); continue }
    if (h.side === 'long' ? last > ma : last < ma) {
      const tp = takeProfit(h, ctx.equity)
      const stopPx = tighter(h.side, chandelier(d, h.side, h.openedAt, k), tp?.stopPx)
      keep.push({ coin: h.coin, side: h.side, stopPx, ...(tp?.trim ? { trim: tp.trim } : {}),
        why: `${h.side === 'long' ? 'above' : 'below'} its ${n}-day average, stop trailing${tp?.trim ? `; ${tp.trim.why}` : ''}` })
    }
  }
  return keep
}

export const AGENTS_V2 = [
  {
    id: 'oracle2', v2: 'oracle', name: 'Oracle 2.0', color: '#2563eb', lev: 2, max: 3, every: HOUR, coolStop: 2 * DAY, uses: ['readings', 'fast'],
    blurb: ['Oracle, fixed: opens only when the 24-hour call (40+) and the 1-hour call (20+) agree. Stop at two expected moves, take-profit at three, out when the 24-hour call fades below 15 or after 3 days. 2× leverage.',
            'Oráculo, corregido: abre solo cuando la lectura de 24 h (40+) y la de 1 h (20+) coinciden. Stop a dos movimientos esperados, toma de ganancias a tres, sale cuando la de 24 h baja de 15 o a los 3 días. Apalancamiento 2×.'],
    decide(ctx) {
      const R = Object.fromEntries(Object.entries(ctx.readings ?? {}).filter(([, r]) => r && Number.isFinite(r.score) && ctx.now - r.t < 6 * HOUR))
      if (!Object.keys(R).length) return null
      const F = Object.fromEntries(Object.entries(ctx.fast ?? {}).filter(([, r]) => r && Number.isFinite(r.score) && ctx.now - r.t < 2 * HOUR))
      const keep = []
      for (const h of ctx.held ?? []) {
        if (ageOf(ctx, h) >= 3 * DAY) continue
        const r = R[h.coin]
        if (!r) { keep.push({ coin: h.coin, side: h.side, why: 'no fresh call: kept' }); continue }
        if ((h.side === 'long' ? r.score : -r.score) >= 15) keep.push({ coin: h.coin, side: h.side, why: `call still ${sgn(r.score)}${r.score}` })
      }
      const cands = Object.entries(R)
        .filter(([c, r]) => Math.abs(r.score) >= 40 && F[c] && Math.sign(F[c].score) === Math.sign(r.score) && Math.abs(F[c].score) >= 20)
        .sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score))
        .map(([coin, r]) => {
          const s = r.sigma || 0.03
          return { coin, side: r.score > 0 ? 'long' : 'short', stopPct: clamp(200 * s, 3, 15), tpPct: clamp(300 * s, 4, 25), why: `Oracle 24h ${sgn(r.score)}${r.score}, 1h ${sgn(F[coin].score)}${F[coin].score}: they agree` }
        })
      return fill(keep, cands, this.max, ctx)
    },
  },
  {
    // Stays DAILY on purpose. Checking hourly was measured and it loses: +144% → +62% over the
    // year, +274% → +159% over six months (tests/agents2-sweep.mjs). It ranks the whole universe
    // and rotates into the best few, so looking more often mostly means swapping a winner for
    // whatever is briefly ahead of it — the trade count rises by 40% and the profit factor falls.
    // It does take profit, which is where its drawdown improvement comes from.
    id: 'momentum2', v2: 'momentum', name: 'Momentum 2.0', color: '#7c3aed', lev: 2, max: 4, every: 24 * HOUR, coolStop: 3 * DAY, uses: ['daily'],
    blurb: ['Momentum, fixed: ranks 30-day trends by their size against the coin\'s own volatility, skips coins already down 50%+ (or up 100%+), and needs the price on the trend\'s side of its 20-day average. Stop 2.5 ATR, then a trailing stop 3 ATR off the best price. A winner is scaled out in thirds as it grows, and the stop moves to break-even at the first step. Decides once a day. 2×.',
            'Momentum, corregido: toma ganancias por tramos y mueve el stop a punto de equilibrio en el primer tramo; decide una vez al día. Ordena las tendencias de 30 días por su tamaño frente a la volatilidad de la moneda, descarta las que ya cayeron 50%+ (o subieron 100%+), y exige el precio del lado de la tendencia respecto a su media de 20 días. Stop 2,5 ATR, luego stop móvil a 3 ATR del mejor precio. 2×.'],
    decide(ctx) {
      const uni = universeOf(ctx)
      if (!enough(ctx, uni)) return null
      const rows = uni.map(coin => {
        const d = ctx.daily[coin], r = retOver(d, 30), v = volOf(d, 30), ma = smaOf(d, 20), last = d?.at(-1)?.c
        return { coin, d, r, ma, last, s: r != null && v > 0 ? r / 100 / (v * Math.sqrt(30)) : null }
      }).filter(x => x.s != null && x.ma != null)
      const keep = keepOnTrend(ctx, 'both', 20)
      const longs = rows.filter(x => x.r >= 10 && x.r < 100 && x.last > x.ma).sort((a, b) => b.s - a.s).slice(0, 2)
      const shorts = rows.filter(x => x.r <= -10 && x.r > -50 && x.last < x.ma).sort((a, b) => a.s - b.s).slice(0, 2)
      const mk = (x, side) => ({ coin: x.coin, side, stopPct: atrStop(x.d, 2.5, 4, 25), why: `30d ${pct(x.r)}, ${x.s.toFixed(1)}× its volatility: ${side === 'long' ? 'among the strongest' : 'among the weakest'}` })
      return fill(keep, [...longs.map(x => mk(x, 'long')), ...shorts.map(x => mk(x, 'short'))], this.max, ctx)
    },
  },
  {
    id: 'dip2', v2: 'dip', name: 'Dip buyer 2.0', color: '#0891b2', lev: 1, max: 3, every: HOUR, coolStop: 7 * DAY, uses: ['daily'],
    blurb: ['Dip buyer, fixed: buys a 7-day drop of 12%+ only in a coin still up over 60 days, and only after a green day. Checks hourly, so it catches the dip and the recovery on the day they happen. Take-profit at +10%; out when the week turns positive or after 7 days. Stop 2.5 ATR, and a stopped coin waits 7 days. 1×.',
            'Comprador de caídas, corregido: compra una caída de 7 días de 12%+ solo en una moneda que sigue subiendo en 60 días, y solo tras un día verde. Revisa cada hora. Toma de ganancias en +10%; sale cuando la semana vuelve a positivo o a los 7 días. Stop 2,5 ATR, y una moneda con stop espera 7 días. 1×.'],
    decide(ctx) {
      const uni = universeOf(ctx)
      if (!enough(ctx, uni)) return null
      const keep = []
      for (const h of ctx.held ?? []) {
        const r = retOver(ctx.daily[h.coin], 7)
        if (r == null) { keep.push({ coin: h.coin, side: h.side, why: 'no candles: kept' }); continue }
        const age = ageOf(ctx, h)
        if (r < 0 && age < 7 * DAY) keep.push({ coin: h.coin, side: h.side, why: `7d ${pct(r)}, day ${Math.floor(age / DAY) + 1} of 7` })
      }
      const cands = uni.map(coin => { const d = ctx.daily[coin]; return { coin, d, r7: retOver(d, 7), r60: retOver(d, 60), k: d?.at(-1) } })
        .filter(x => x.r7 != null && x.r60 != null && x.r7 <= -12 && x.r60 > 0 && x.k.c > x.k.o)
        .sort((a, b) => a.r7 - b.r7)
        .map(x => ({ coin: x.coin, side: 'long', stopPct: atrStop(x.d, 2.5, 6, 20), tpPct: 10, why: `7d ${pct(x.r7)} inside a 60d ${pct(x.r60)} uptrend, and a green day` }))
      return fill(keep, cands, this.max, ctx)
    },
  },
  {
    id: 'funding2', v2: 'funding', name: 'Funding fader 2.0', color: '#db2777', lev: 2, max: 3, every: 4 * HOUR, coolStop: 2 * DAY, uses: ['daily'],
    blurb: ['Funding fader, fixed: main markets only, held at least a day and until the funding actually flips (not the moment it dips), and never fading a move of 15%+ this week. Stop 2.5 ATR. Fewer, longer trades, so fees stop eating the funding.',
            'Funding fader, corregido: solo mercados principales, mantiene al menos un día y hasta que el funding de verdad se invierte (no al primer descenso), y nunca va contra un movimiento de 15%+ esta semana. Stop 2,5 ATR. Menos operaciones y más largas, para que las comisiones no se coman el funding.'],
    decide(ctx) {
      const uni = ctx.only ? universeOf(ctx) : liquidUniverse(ctx.daily, 40).filter(mainDex).slice(0, 25)
      const F = ctx.funding ?? {}
      if (!enough(ctx, uni) || !Object.keys(F).length) return null
      const keep = []
      for (const h of ctx.held ?? []) {
        const f = F[h.coin]
        if (!Number.isFinite(f)) { keep.push({ coin: h.coin, side: h.side, why: 'no funding rate: kept' }); continue }
        if (ageOf(ctx, h) < DAY) { keep.push({ coin: h.coin, side: h.side, why: `funding ${fr(f)}, held its first day` }); continue }
        if (h.side === 'short' ? f > 0 : f < 0) keep.push({ coin: h.coin, side: h.side, why: `funding ${fr(f)}, not flipped` })
      }
      const cands = uni.filter(c => Number.isFinite(F[c])).map(c => ({ coin: c, f: F[c], d: ctx.daily[c], r7: retOver(ctx.daily[c], 7) }))
        .filter(x => x.r7 != null && ((x.f >= 0.00005 && x.r7 < 15) || (x.f <= -0.00003 && x.r7 > -15)))
        .sort((a, b) => Math.abs(b.f) - Math.abs(a.f))
        .map(x => ({ coin: x.coin, side: x.f > 0 ? 'short' : 'long', stopPct: atrStop(x.d, 2.5, 6, 20) ?? 10, why: `funding ${fr(x.f)}: ${x.f > 0 ? 'longs' : 'shorts'} crowded, week ${pct(x.r7)}` }))
      return fill(keep, cands, this.max, ctx)
    },
  },
  {
    id: 'scalper2', v2: 'scalper', name: 'Scalper 2.0', color: '#ea580c', lev: 2, max: 3, every: HOUR, coolStop: 6 * HOUR, uses: ['fast', 'readings'],
    blurb: ['Scalper, fixed: a 1-hour call of 50+ only when the 24-hour call leans the same way, main markets only. Wider stop (2.5–6%, from the expected move) with a take-profit at 1.5× it; out when the call fades below 20 or after 6 hours. 2×, down from 3×.',
            'Scalper, corregido: una lectura de 1 h de 50+ solo si la de 24 h apunta igual, solo mercados principales. Stop más amplio (2,5–6%, según el movimiento esperado) con toma de ganancias a 1,5× el stop; sale cuando la lectura baja de 20 o a las 6 horas. 2×, antes 3×.'],
    decide(ctx) {
      const F = Object.fromEntries(Object.entries(ctx.fast ?? {}).filter(([, r]) => r && Number.isFinite(r.score) && ctx.now - r.t < 2 * HOUR))
      if (!Object.keys(F).length) return null
      const R = ctx.readings ?? {}
      const keep = []
      for (const h of ctx.held ?? []) {
        const age = ageOf(ctx, h)
        if (age >= 6 * HOUR) continue
        const r = F[h.coin]
        if (!r) { keep.push({ coin: h.coin, side: h.side, why: 'no fresh 1h call: kept' }); continue }
        if ((h.side === 'long' ? r.score : -r.score) >= 20) keep.push({ coin: h.coin, side: h.side, why: `1h call still ${sgn(r.score)}${r.score}, ${Math.floor(age / HOUR)}h of 6` })
      }
      const cands = Object.entries(F)
        .filter(([c, r]) => mainDex(c) && Math.abs(r.score) >= 50 && Number.isFinite(R[c]?.score) && Math.sign(R[c].score) === Math.sign(r.score) && Math.abs(R[c].score) >= 10)
        .sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score))
        .map(([coin, r]) => { const st = clamp(250 * (r.sigma || 0.01), 2.5, 6); return { coin, side: r.score > 0 ? 'long' : 'short', stopPct: st, tpPct: st * 1.5, why: `Oracle 1h ${sgn(r.score)}${r.score}, 24h ${sgn(R[coin].score)}${R[coin].score}` } })
      return fill(keep, cands, this.max, ctx)
    },
  },
  {
    id: 'bull2', v2: 'bull', name: 'Bull 2.0', color: '#65a30d', lev: 2, max: 3, every: HOUR, coolStop: 3 * DAY, uses: ['daily'],
    blurb: ['Bull, fixed: long only, the coins beating BTC this week while above their 20-day average and in an uptrend (20-day over 50-day) — so in a broad downtrend, when almost nothing is in its own uptrend, it waits in cash. Checks hourly. Stop 2.5 ATR, then trailing 3 ATR off the high, and a winner is scaled out in thirds as it grows — the stop moves to break-even at the first step, so a trade that ran cannot go back to nothing. 2×.',
            'Bull, corregido: revisa cada hora y toma ganancias por tramos, moviendo el stop a punto de equilibrio en el primero. Solo largo, las monedas que superan a BTC esta semana estando sobre su media de 20 días y en tendencia alcista (20 días sobre 50) — así que en una caída general, cuando casi nada está en su propia tendencia alcista, espera en efectivo. Stop 2,5 ATR, luego móvil a 3 ATR del máximo. 2×.'],
    decide(ctx) {
      const uni = universeOf(ctx)
      if (!enough(ctx, uni)) return null
      const btc7 = retOver(ctx.daily?.BTC, 7) ?? 0
      const keep = keepOnTrend(ctx, 'long', 20)
      const cands = uni.map(coin => { const d = ctx.daily[coin]; return { coin, d, r7: retOver(d, 7), m20: smaOf(d, 20), m50: smaOf(d, 50), last: d?.at(-1)?.c } })
        .filter(x => x.r7 != null && x.m50 != null && x.r7 > 0 && x.r7 - btc7 > 0 && x.last > x.m20 && x.m20 > x.m50)
        .sort((a, b) => b.r7 - a.r7)
        .map(x => ({ coin: x.coin, side: 'long', stopPct: atrStop(x.d, 2.5, 4, 20), why: `7d ${pct(x.r7)} vs BTC ${pct(btc7)}, above its 20-day average in an uptrend` }))
      return fill(keep, cands, this.max, ctx)
    },
  },
  {
    id: 'bear2', v2: 'bear', name: 'Bear 2.0', color: '#4f46e5', lev: 2, max: 3, every: HOUR, coolStop: 3 * DAY, uses: ['daily'],
    blurb: ['Bear, fixed: short only, but it shorts the BOUNCE inside a downtrend — a coin down 10%+ over 30 days, 20-day average under the 50-day, that has rallied back to its 10-day average — not the crash itself. Checks hourly rather than once a day, so a trend that breaks at noon is not held until midnight. Stop 2.5 ATR, then trailing 3 ATR off the low, and a winner is scaled out in thirds as it grows — the stop moves to break-even at the first step. 2×.',
            'Bear, corregido: revisa cada hora y toma ganancias por tramos, moviendo el stop a punto de equilibrio en el primero. Solo corto, pero vende el REBOTE dentro de una tendencia bajista — una moneda que cae 10%+ en 30 días, con la media de 20 bajo la de 50, que ha rebotado hasta su media de 10 días — no la caída en sí. Stop 2,5 ATR, luego móvil a 3 ATR del mínimo. 2×.'],
    decide(ctx) {
      const uni = universeOf(ctx)
      if (!enough(ctx, uni)) return null
      const keep = keepOnTrend(ctx, 'short', 20)
      const cands = uni.map(coin => { const d = ctx.daily[coin]; return { coin, d, r30: retOver(d, 30), r3: retOver(d, 3), m10: smaOf(d, 10), m20: smaOf(d, 20), m50: smaOf(d, 50), last: d?.at(-1)?.c } })
        .filter(x => x.r30 != null && x.r3 != null && x.m50 != null && x.r30 <= -10 && x.m20 < x.m50 && x.last < x.m20 && x.last >= x.m10 && x.r3 > 0)
        .sort((a, b) => a.r30 - b.r30)
        .map(x => ({ coin: x.coin, side: 'short', stopPct: atrStop(x.d, 2.5, 5, 25), why: `30d ${pct(x.r30)}, bounced ${pct(x.r3)} back to its 10-day average: shorting the bounce` }))
      return fill(keep, cands, this.max, ctx)
    },
  },
  {
    // Stays DAILY on purpose, and it is the clearest case of the three: its rule is a CLOSE past
    // the 10-day high or low. Run hourly, "a close past the high" quietly becomes "any hour that
    // pokes past it", which is a much weaker signal and a different bot — measured at +99% → +3%
    // over the year, +42% → −8% over six months, with stops up by a third (tests/agents2-sweep.mjs).
    // A cadence is part of a rule here, not just how often the rule is evaluated.
    //
    // 2026-12-12: no trade in eleven days live, while the same rule on finished days fired on
    // eight of them. The runner's daily series ENDS with today's candle, still forming, and the
    // server stores it with volume 0 (patchLast moves its price, never its volume). "1.5× the
    // usual volume" against 0 never passed. The rule now reads only CLOSED days (closedDays), so
    // the hourly check below is the same rule as the daily one, acted on within the hour after
    // the close rather than at whatever time of day the bot happened to start.
    id: 'breakout2', v2: 'breakout', name: 'Breakout 2.0', color: '#0d9488', lev: 1, max: 3, every: HOUR, coolStop: 3 * DAY, uses: ['daily'],
    blurb: ['Breakout, fixed: a close past the 10-day high or low on 1.5× the usual volume. Stop 2 ATR, then trailing at the opposite 10-day extreme; out after 15 days. 1×.',
            'Breakout, corregido: un cierre más allá del máximo o mínimo de 10 días con 1,5× el volumen habitual. Stop 2 ATR, luego móvil en el extremo opuesto de 10 días; sale a los 15 días. 1×.'],
    decide(ctx) {
      const uni = universeOf(ctx)
      if (!enough(ctx, uni)) return null
      const keep = []
      for (const h of ctx.held ?? []) {
        const d = closedDays(ctx.daily[h.coin], ctx.now)
        if (!d || d.length < 11) { keep.push({ coin: h.coin, side: h.side, why: 'no candles: kept' }); continue }
        const age = ageOf(ctx, h)
        if (age >= 15 * DAY) continue
        const last10 = d.slice(-10)
        keep.push({ coin: h.coin, side: h.side, stopPx: h.side === 'long' ? Math.min(...last10.map(k => k.l)) : Math.max(...last10.map(k => k.h)), why: `day ${Math.floor(age / DAY) + 1} of 15, stop at the 10-day ${h.side === 'long' ? 'low' : 'high'}` })
      }
      const cands = []
      for (const coin of uni) {
        const d = closedDays(ctx.daily[coin], ctx.now)
        if (!d || d.length < 22) continue
        const last = d.at(-1), prev = d.slice(-11, -1).map(k => k.c)
        const vAvg = d.slice(-21, -1).reduce((s, k) => s + (k.v || 0), 0) / 20
        if (!(vAvg > 0) || !((last.v || 0) >= 1.5 * vAvg)) continue
        const hi = Math.max(...prev), lo = Math.min(...prev), st = atrStop(d, 2, 4, 15)
        if (last.c > hi) cands.push({ coin, side: 'long', stopPct: st, x: last.c / hi - 1, why: `closed past its 10-day high (${pct((last.c / hi - 1) * 100)}) on ${(last.v / vAvg).toFixed(1)}× volume` })
        else if (last.c < lo) cands.push({ coin, side: 'short', stopPct: st, x: 1 - last.c / lo, why: `closed under its 10-day low (${pct(-(1 - last.c / lo) * 100)}) on ${(last.v / vAvg).toFixed(1)}× volume` })
      }
      return fill(keep, cands.sort((a, b) => b.x - a.x), this.max, ctx)
    },
  },
]

/**
 * Scalper 2.0 at 3× (2026-12-12): the smallest drawdown on the board (9.7% in its first twelve
 * days, +14%), so the one with room for more leverage. Its own $1,000 beside the 2× one, the same
 * rules, so the pair measures leverage alone. Kept out of AGENTS_V2, which is one 2.0 per v1 bot.
 */
const _s2 = AGENTS_V2.find(a => a.id === 'scalper2')
export const scalper2x3 = {
  ..._s2, id: 'scalper2x3', v2: undefined, name: 'Scalper 2.0x3', color: '#fb923c', lev: 3,
  blurb: ['Scalper 2.0 at 3× leverage instead of 2×, and nothing else changed: the same 1-hour calls, stops, take-profit and 6-hour limit, on its own $1,000 so the two compare leverage alone.',
          'Scalper 2.0 con apalancamiento 3× en vez de 2×, y nada más cambia: mismas lecturas de 1 h, stops, toma de ganancias y límite de 6 horas, con sus propios $1,000 para comparar solo el apalancamiento.'],
}
