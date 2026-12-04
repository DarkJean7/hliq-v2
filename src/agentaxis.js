// The Bot Pit chart's percentage scale.
//
// Its own module for two reasons. It is the one piece of the chart with a rule worth pinning, and
// src/agentsview.js imports its stylesheet, so a Node suite cannot load it at all — the axis
// would have been testable only by reading the source as text.
/**
 * The chart's percentage scale, from the [t, pct] points it has to fit.
 *
 * Its own function because the property that matters is about SUCCESSIVE calls, which is only
 * testable if it can be called twice: a gridline, once drawn, keeps its value and its place
 * until the data leaves the band entirely, and then the new one is added above or below the ones
 * already there. tests/suites/agentaxis.test.mjs walks a bot from 0% to 60% and asserts that.
 *
 * Zero is always on the scale, so "did it make money" is read against a line rather than guessed.
 */
export function pctAxis(pts, H = 220) {
  let lo = 0, hi = 0
  for (const p of pts) { const v = p[1]; if (v < lo) lo = v; if (v > hi) hi = v }   // not spread: a long curve is a long argument list
  const step = niceStep((hi - lo) / Math.max(4, Math.round(H / 60)))   // more lines on the taller, expanded chart
  lo = Math.floor(lo / step) * step
  hi = Math.ceil(hi / step) * step
  if (!(hi - lo > 0)) hi = lo + step            // every bot still exactly flat at 0%
  const ticks = []
  // From the snapped edge, so the first and last gridlines are the chart's own edges and are
  // always drawn — <= hi + a crumb, because 0.1 + 0.2 arithmetic would drop the top line.
  for (let v = lo; v <= hi + step * 1e-6; v += step) ticks.push(+v.toFixed(6))
  return { lo, hi, step, ticks }
}
function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-6)))
  const n = raw / p
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p
}
