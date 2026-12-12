/**
 * Retired Bot Pit bots, and the dated reviews that may retire one.
 *
 * "do it but has retired and have a button to see the retired bots" (2026-12-12). A retired bot
 * closes what it holds once, at the mark, and never trades again; its record stays, frozen, and the
 * arena lists it behind a "Show retired bots" button instead of in the standings.
 *
 * Two kinds:
 *   RETIRED  decided: retired the first run after `at`.
 *   REVIEWS  a test with a date: on `at` the rule is checked once. Failing it retires the bot;
 *            passing it is written in the journal and the bot carries on.
 *
 * Pure: the runner (src/agentrunner.js) passes curves in and acts on the answer, so the rules can
 * be asserted without a paper store (tests/suites/agentretire.test.mjs).
 */

const D = (y, m, d) => Date.UTC(y, m - 1, d)

export const RETIRED = {
  // Bot Pit v1, each replaced by its 2.0 and losing to it (Nov 24 – Dec 12 2026).
  momentum: { at: D(2026, 12, 12), why: ['Retired: −28% since Nov 24, 2 wins in 12. Momentum 2.0 replaces it.', 'Retirado: −28% desde el 24 nov, 2 ganadas de 12. Lo sustituye Momentum 2.0.'] },
  bear:     { at: D(2026, 12, 12), why: ['Retired: −15%, lost all 4 closed trades. Bear 2.0 replaces it.', 'Retirado: −15%, perdió sus 4 operaciones cerradas. Lo sustituye Bear 2.0.'] },
  bull:     { at: D(2026, 12, 12), why: ['Retired: −10%, lost all 3 closed trades. Bull 2.0 replaces it.', 'Retirado: −10%, perdió sus 3 operaciones cerradas. Lo sustituye Bull 2.0.'] },
  dip:      { at: D(2026, 12, 12), why: ['Retired: −10% since Nov 24. Dip buyer 2.0 replaces it.', 'Retirado: −10% desde el 24 nov. Lo sustituye Dip buyer 2.0.'] },
  breakout: { at: D(2026, 12, 12), why: ['Retired: −8%, 1 win in 5. Breakout 2.0 replaces it.', 'Retirado: −8%, 1 ganada de 5. Lo sustituye Breakout 2.0.'] },
  rekt01:   { at: D(2026, 12, 12), why: ['Retired: −10%, 1 win in 9.', 'Retirado: −10%, 1 ganada de 9.'] },
  // Lifting the risk cap on 90+ calls made its stops large (OP −$51, MERL −$47, ZHIPU −$44, CIFR
  // −$41): −23% from Dec 5 while 3.0 stayed ahead over the same week. Oracle 4.1 keeps its stop
  // rule with the cap back, to tell which of the two changes did it.
  oracle4:  { at: D(2026, 12, 12), why: ['Retired: −23% since Dec 5, 1 win in 10. Uncapped 90+ calls made its stops too large. Oracle 4.1 keeps its stop rule with a 7.5% risk cap.', 'Retirado: −23% desde el 5 dic, 1 ganada de 10. Las lecturas 90+ sin tope hicieron sus stops demasiado grandes. Oracle 4.1 mantiene su regla de stop con un tope de riesgo del 7,5%.'] },
}

export const REVIEWS = {
  // Does 3× add anything over 2×? Compared over the SAME window — 3.0x3's own — not from each
  // bot's own start, which is what made 1.0's +109% look like a better bot.
  oracle3x3: { at: D(2026, 12, 19), vs: 'oracle3', what: ['behind Oracle 3.0 over the same days', 'por detrás de Oracle 3.0 en los mismos días'] },
  // Fixed on Dec 12 (it read an unfinished candle). Two weeks of real trades, then: up or out.
  breakout2: { at: D(2026, 12, 26), below: 0, what: ['below where it started', 'por debajo de donde empezó'] },
}

/** The value of a [[t, v], …] curve at time t: the last point at or before it. Null before the first. */
export function curveAt(curve, t) {
  let v = null
  for (const [ct, cv] of curve ?? []) { if (ct > t) break; v = cv }
  return v
}

/** % change of a curve from time `from` to its last point. Null when either end is missing. */
export function retSince(curve, from) {
  const a = curveAt(curve, from) ?? curve?.[0]?.[1], b = curve?.at(-1)?.[1]
  return a > 0 && b > 0 ? (b / a - 1) * 100 : null
}

/**
 * A review's verdict, or null when it cannot be judged yet (the date has not come, or a curve is
 * missing — unknown is not a failure). `curves` maps a bot id to its [[t, equity], …].
 * → { retire: boolean, why: [en, es] }
 */
export function reviewVerdict(id, rule, curves, now) {
  if (!rule || now < rule.at) return null
  const mine = curves[id]
  if (!mine?.length) return null
  const since = mine[0][0]
  const me = retSince(mine, since)
  if (me == null) return null
  const f = (x) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}%`
  if (rule.vs) {
    const other = retSince(curves[rule.vs], since)
    if (other == null) return null
    const retire = me < other
    return { retire, why: retire
      ? [`Retired by its review: ${f(me)} against ${f(other)} for ${rule.vs} over the same days.`, `Retirado en su revisión: ${f(me)} frente a ${f(other)} de ${rule.vs} en los mismos días.`]
      : [`Review passed: ${f(me)} against ${f(other)} for ${rule.vs} over the same days. It stays.`, `Revisión superada: ${f(me)} frente a ${f(other)} de ${rule.vs} en los mismos días. Se queda.`] }
  }
  if (rule.below != null) {
    const retire = me < rule.below
    return { retire, why: retire
      ? [`Retired by its review: ${f(me)} since it started.`, `Retirado en su revisión: ${f(me)} desde que empezó.`]
      : [`Review passed: ${f(me)} since it started. It stays.`, `Revisión superada: ${f(me)} desde que empezó. Se queda.`] }
  }
  return null
}
