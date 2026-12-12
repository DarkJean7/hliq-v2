/**
 * Oracle 3.0: Oracle 1.0 (src/agents.js) with profit-taking. Nothing of Oracle 2.0 in it.
 *
 * "i like how oracle 1.0 bot is trading … what i think oracle 1.0 has to improve is reducing size in
 * very profitable positions and maybe finding another better fitable play … it has a position with
 * +$115 in a starting account equity of $1000 … maybe the position could be reduced to 25%, 50% …
 * depending the signals … the account has reached almost 20% but now is at ~8%."
 *
 * Entries and exits are 1.0's, unchanged: the 3 strongest 24h calls (score 40+), stop at two of the
 * call's expected moves, out when the call fades below 15 or flips. What is new is what happens to
 * a position that is WORKING, measured the way the request measured it — its profit as a share of
 * the account:
 *
 *   step 1  at +5% of the account   take a quarter off, and the stop goes to break-even
 *   step 2  at +10%                 take another part off, and the stop locks half the best profit
 *   step 3  at +15%                 take another part off, and the stop locks 60% of it
 *
 * How much "a part" is depends on the signals, as asked: a quarter while the 24h call is still as
 * strong as an entry (40+), half once it has faded (15–40, still kept by 1.0's rule), and half when
 * the Oracle's 1-hour call has turned against the position. Each step is taken once per position.
 *
 * The margin a trim frees is what "another better fitable play" runs on: a fourth slot opens, at
 * the size of a third of the account (capped by what is free, agentrunner.js), and only for a call
 * of 50 or more — so the room winners give back goes to a strong call, not to whatever is next.
 *
 * Oracle 3.0x3: "a clone of Oracle 3.0, except that this one instead of being in x2 leverage is going
 * to be x3". The same factory with lev: 3 and nothing else changed — on its own $1,000 beside 3.0, so
 * the pair is a straight comparison of leverage. Its positions are a third of the account at 3×
 * (1.5× 3.0's), EXCEPT where 3.0's risk cap binds: a new position may still lose at most 5% of the
 * account at its stop, so a call with a stop wider than ~5% is sized the same as 3.0's. That is the
 * clone being exact, not an oversight — the cap is 3.0's rule, and leverage was the one thing asked.
 */
const HOUR = 3600e3

export const ORACLE3 = {
  steps: [{ at: 0.05, lock: 0 }, { at: 0.10, lock: 0.5 }, { at: 0.15, lock: 0.6 }],
  strong: 40,          // a call at least this strong is "still an entry": trim small
  small: 0.25, big: 0.5,
  against: 40,         // a 1h call this strong the other way counts as turning against
  fourth: 50,          // the fourth slot is for calls this strong
  risk: 0.05,          // a new position may lose at most this share of the account at its stop
  uncapAt: null,       // Oracle 4.0: a call at least this strong is opened without the risk cap
  stopOnFade: false,   // Oracle 4.0: the stop stays put while the call is still strong
}

export function makeOracle3(P = ORACLE3, o = {}) {
  return {
    id: 'oracle3', name: 'Oracle 3.0', color: '#22d3ee', lev: 2, max: 4, slots: 3, every: HOUR, uses: ['readings', 'fast'],
    ...o,
    blurb: o.blurb ?? ['Oracle 1.0 with profit-taking. Same entries and exits (the 3 strongest 24h calls, score 40+), but a winner is scaled out as it grows: at +5%, +10% and +15% of the account it takes a quarter off while the call is still strong, half once it fades or the 1-hour call turns against it, and the stop follows — break-even first, then half of the best profit. The freed margin can open a 4th position, only on a call of 50 or more.',
            'El Oráculo 1.0 con toma de ganancias. Mismas entradas y salidas (las 3 lecturas de 24 h más fuertes, 40+), pero una ganadora se reduce a medida que crece: a +5%, +10% y +15% de la cuenta quita un cuarto si la lectura sigue fuerte, la mitad si se debilita o la lectura de 1 h se vuelve en contra, y el stop la sigue — primero a precio de entrada, luego a la mitad de la mejor ganancia. El margen liberado puede abrir una 4.ª posición, solo con lectura de 50 o más.'],
    decide(ctx) {
      const fresh = Object.entries(ctx.readings ?? {}).filter(([, r]) => r && Number.isFinite(r.score) && ctx.now - r.t < 6 * HOUR)
      if (!fresh.length) return null
      const R = Object.fromEntries(fresh)
      const eq = ctx.equity
      const keep = []
      for (const h of ctx.held ?? []) {
        const r = R[h.coin]
        if (!r) { keep.push({ coin: h.coin, side: h.side, why: 'no fresh call: kept' }); continue }   // unknown ≠ faded
        const s = h.side === 'long' ? r.score : -r.score
        if (s < 15) continue                                                                        // 1.0's exit
        const k = { coin: h.coin, side: h.side, why: `call still ${r.score > 0 ? '+' : ''}${r.score}` }
        const plan = scaleOut(h, s, ctx.fast?.[h.coin], eq, P, ctx.now)
        if (plan) Object.assign(k, plan)
        keep.push(k)
      }
      const strong = (n) => fresh.filter(([, r]) => Math.abs(r.score) >= n).sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score))
      const entry = ([coin, r]) => {
        const stopPct = Math.min(15, Math.max(3, 200 * (r.sigma || 0.03)))
        // A third of the account, as 1.0 sizes it (the 4th slot is not a quarter of everything) —
        // but never so much that the stop loses more than `risk` of the account. 1.0 sizes a call
        // with a 15% stop like one with a 5% stop: SOPH and CRDO each risked ~10% of the account,
        // and they, not the winner, are where the run from +19% back to +8% went.
        const third = eq * 0.98 * this.lev / this.slots
        const capped = P.risk && !(P.uncapAt && Math.abs(r.score) >= P.uncapAt)
        const notional = !(eq > 0) ? undefined : capped ? Math.min(third, P.risk * eq / (stopPct / 100)) : third
        return { coin, side: r.score > 0 ? 'long' : 'short', stopPct, notional, why: `Oracle 24h call ${r.score > 0 ? '+' : ''}${r.score}` }
      }
      const out = fill(keep, strong(40).map(entry), this.slots, ctx)
      // The 4th: only when a trim has freed the room (the runner caps it by free margin) and only strong.
      const trimmed = (ctx.held ?? []).some(h => (h.tier ?? 0) > 0 && out.some(o => o.coin === h.coin))
      if (trimmed && out.length >= this.slots && out.length < this.max) return fill(out, strong(P.fourth).map(entry), this.max, ctx)
      return out
    },
  }
}

function fill(keep, fresh, max, ctx) {
  const out = [...keep].slice(0, Math.max(max, keep.length))
  const have = new Set(out.map(x => x.coin))
  for (const f of fresh) {
    if (out.length >= max) break
    if (have.has(f.coin) || (ctx.cool?.[f.coin] ?? 0) > ctx.now) continue
    out.push(f); have.add(f.coin)
  }
  return out
}

/**
 * What to do with a position that is working: { trim: { frac, tier, why }, stopPx } or null.
 * h: { side, entryPx, mark, upnl, peakUpnl, tier } (agentrunner.js fills these in); s: the 24h
 * call's score on the position's side; fast: the 1h call; eq: the account's equity.
 */
export function scaleOut(h, s, fast, eq, P = ORACLE3, now = Date.now()) {
  if (!(eq > 0) || !(h.entryPx > 0) || !(h.mark > 0)) return null
  const long = h.side === 'long', dir = long ? 1 : -1
  // Measured on the size it OPENED at: after a trim the rest is smaller, and a step measured on what
  // is left would need a bigger move each time. "+$115 on a $1,000 account" is the move × the size.
  const sz0 = Math.abs(h.sz0 ?? h.szi ?? 0)
  if (!(sz0 > 0)) return null
  const move = dir * (h.mark - h.entryPx)
  const share = move * sz0 / eq
  const bestPx = h.bestPx > 0 ? (long ? Math.max(h.bestPx, h.mark) : Math.min(h.bestPx, h.mark)) : h.mark
  const out = {}
  const tier = h.tier ?? 0
  const next = P.steps[tier]
  const f1 = fast && Number.isFinite(fast.score) && now - (fast.t ?? 0) < 3 * HOUR ? dir * fast.score : null
  const against = f1 != null && f1 <= -P.against
  if (next && share >= next.at) {
    const frac = s >= P.strong && !against ? P.small : P.big
    const reason = against ? `1h call turned against (${fast.score > 0 ? '+' : ''}${fast.score})` : s >= P.strong ? `call still strong` : `call faded`
    out.trim = { frac, tier: tier + 1, why: `+${(share * 100).toFixed(1)}% of the account: ${Math.round(frac * 100)}% off, ${reason}` }
  }
  // The stop follows the steps taken (and the one being taken now): break-even at the first, then a
  // share of the best move seen. agentrunner.js only ever tightens it, never past the mark.
  // Oracle 4.0 (stopOnFade): not while the call is still strong and the 1h call agrees — a run like
  // BVIV's is left room to run, and the stop catches up the moment the call fades or turns.
  const done = out.trim ? out.trim.tier : tier
  const room = P.stopOnFade && s >= P.strong && !against
  if (done > 0 && !room) {
    const px = h.entryPx + P.steps[done - 1].lock * (bestPx - h.entryPx)
    if (long ? px < h.mark : px > h.mark) out.stopPx = px
  }
  return Object.keys(out).length ? out : null
}

export const oracle3 = makeOracle3()
export const oracle3x3 = makeOracle3(ORACLE3, {
  id: 'oracle3x3', name: 'Oracle 3.0x3', color: '#facc15', lev: 3,
  blurb: ['Oracle 3.0 at 3× leverage instead of 2×, and nothing else changed: the same entries, exits, profit-taking and 4th slot, on its own $1,000 so the two compare leverage alone. Positions are a third of the account at 3× — except that, like 3.0, a new one may lose at most 5% of the account at its stop, so a call with a wide stop is sized the same as in 3.0.',
          'El Oráculo 3.0 con apalancamiento 3× en vez de 2×, y nada más cambia: mismas entradas, salidas, toma de ganancias y 4.ª posición, con sus propios $1,000 para comparar solo el apalancamiento. Cada posición es un tercio de la cuenta a 3× — salvo que, como en 3.0, una nueva puede perder como mucho el 5% de la cuenta en su stop, así que una lectura con stop amplio se dimensiona igual que en 3.0.'],
})

/**
 * Oracle 4.0: "make those changes to the v4", after BVIV. 1.0 and 3.0 took the same +93 BVIV call
 * on 12-03; 1.0 held 11.48 and was +$617 when it reached $116, 3.0 opened 7.1 (its risk cap — BVIV's
 * stop was wide), trimmed three times, and the stop it had trailed up sold the rest at ~$95 on a dip:
 * +$184 in all. Two changes to 3.0, nothing else:
 *   - a call of 90 or more opens at the full third of the account, without the 5% risk cap;
 *   - the stop stays where it opened while the 24h call is still strong (40+) and the 1h call has
 *     not turned against it. Trims still happen; the stop catches up (break-even, then a share of
 *     the best move) once the call fades or turns.
 */
/**
 * Oracle 4.1 (2026-12-12): 4.0 was −23% in a week, 1 win in 10, with the largest losses its uncapped
 * 90+ calls stopping out. 4.1 keeps 4.0's stop rule (held while the call is strong) and puts a risk
 * cap back, at 7.5% rather than 3.0's 5%, so it separates the two changes 4.0 made at once.
 */
export const oracle41 = makeOracle3({ ...ORACLE3, risk: 0.075, stopOnFade: true }, {
  id: 'oracle41', name: 'Oracle 4.1', color: '#a78bfa',
  blurb: ['Oracle 4.0 with its risk cap back. The same entries, exits and profit-taking as 3.0, and 4.0\'s stop rule: the stop is not moved up while the 24h call is still strong and the 1-hour call agrees. Unlike 4.0, every new position — a 90+ call included — may lose at most 7.5% of the account at its stop.',
          'El Oráculo 4.0 con su tope de riesgo de vuelta. Mismas entradas, salidas y toma de ganancias que 3.0, y la regla de stop de 4.0: el stop no se sube mientras la lectura de 24 h siga fuerte y la de 1 h esté de acuerdo. A diferencia de 4.0, cada nueva posición — también una lectura de 90+ — puede perder como mucho el 7,5% de la cuenta en su stop.'],
})

export const oracle4 = makeOracle3({ ...ORACLE3, uncapAt: 90, stopOnFade: true }, {
  id: 'oracle4', name: 'Oracle 4.0', color: '#e879f9',
  blurb: ['Oracle 3.0 that lets a strong winner run. Same entries, exits and profit-taking at +5%, +10% and +15% of the account, with two changes: a call of 90 or more opens at the full third of the account (no 5% risk cap), and the stop is not moved up while the 24h call is still strong and the 1-hour call agrees — it catches up to break-even and then to a share of the best profit once the call fades or turns.',
          'El Oráculo 3.0 que deja correr a una ganadora fuerte. Mismas entradas, salidas y toma de ganancias a +5%, +10% y +15% de la cuenta, con dos cambios: una lectura de 90 o más abre con el tercio completo de la cuenta (sin el tope de riesgo del 5%), y el stop no se sube mientras la lectura de 24 h siga fuerte y la de 1 h esté de acuerdo — se pone al día (precio de entrada y luego parte de la mejor ganancia) cuando la lectura se debilita o se vuelve en contra.'],
})
