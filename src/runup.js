/**
 * INSOLVENT TERMINAL — max upside: the best the curve ever got, measured from where it STARTED.
 *
 * "in the whole app we have some instances where it displays the max drawdown, lets also include
 * max upside". It first shipped as the strict mirror of drawdown — the largest rise from a low to
 * a later high — and that read as a bug: Dip buyer showed "+35%" beside a chart whose best point
 * was +21%, because it fell to −10% first and the 35% was measured from that low ($900 → $1,210).
 * "do number 2": upside is now the highest the curve reached above its starting value, the same
 * number the "return since start" chart peaks at. A curve that never got above its start has an
 * upside of 0, not "unknown".
 *
 * Two shapes, because the app keeps two kinds of curve:
 *   maxRunupPct  — an EQUITY curve (balance over time): the best point as a percent of the
 *                  starting balance.
 *   maxRunupUsd  — a PnL curve (dollars made so far): the best point above the first, in
 *                  dollars, and when. A PnL curve can sit at or below zero, so it has no percent.
 * Both take [[t, v]], [{ x, y }] or bare-number points, skip anything not finite, and need two.
 */

// [t, v], { x, y }, or a bare value (a portfolio's equity is a plain list of numbers).
const pt = (p) => typeof p === 'number' ? [NaN, p] : Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p?.x), Number(p?.y)]

/** Highest point of an equity curve above its start, in percent of the start. Null under two points. */
export function maxRunupPct(curve) {
  const pts = (curve ?? []).map(pt).filter(([, v]) => Number.isFinite(v))
  if (pts.length < 2) return null
  const start = pts[0][1]
  if (!(start > 0)) return null
  let up = 0
  for (const [, v] of pts) up = Math.max(up, (v - start) / start * 100)
  return up
}

/** Highest point of a PnL curve above its first point, in dollars, with when (from = the start). */
export function maxRunupUsd(curve) {
  const pts = (curve ?? []).map(pt).filter(([, v]) => Number.isFinite(v))
  if (pts.length < 2) return null
  const [from, low] = pts[0]
  let rise = 0, to = null
  for (const [t, v] of pts) if (v - low > rise) { rise = v - low; to = t }
  return { rise, from: to == null ? null : from, to, low }
}
