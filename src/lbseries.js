/**
 * Performance lines for the leaderboard's mini chart (src/lbchart.js): one % series per account,
 * comparable across accounts of any size.
 *
 * THREE metrics, one per leaderboard sort, because the chart follows the sort: "the chart is not
 * changing based on the type of sort selected (roe, net pnl, value)". It used to draw return and
 * only return, so sorting by Net PnL showed percentages, and on a board whose accounts all fit on
 * the chart (the Real board has five, the chart draws ten) re-sorting changed nothing at all.
 *
 *   roe    chained return, %. CHAINED period by period, not "PnL ÷ today's value": a deposit is
 *          not a gain, so each step is that step's PnL change over the value going into it.
 *   net    cumulative profit, $.
 *   value  account value, $.
 *
 * Return is still the only one that compares accounts of different sizes honestly -- a whale and
 * a $200 wallet on one dollar axis is a flat line and a cliff -- which is why it stays the
 * default and why the two dollar metrics are drawn only when their sort is the one chosen.
 *
 * Hyperliquid's portfolio gives both curves (accountValueHistory, pnlHistory) on the same
 * timestamps, so the dollar metrics are already there and cost nothing to add; a paper account
 * gives its equity samples and the deposits in its ledger.
 *
 * Pure: no I/O. Points are [t, number], oldest first, at most MAX_POINTS.
 */
export const MAX_POINTS = 90
/** The sorts a board offers, and so the metrics the chart can draw (src/main.js _lbSortBy). */
export const METRICS = ['roe', 'net', 'value']
/**
 * All time only. The chart stopped offering 30 days ("make the chart only all time. remove
 * 30days") but both windows were still computed and shipped, and nothing read the monthly one.
 * Dropping it pays for the two metrics added here: three series an account instead of two.
 */
export const WINDOWS = ['allTime']
const STEP_LO = -0.95, STEP_HI = 5   // one step can lose almost all, not more; a step from ~$0 is not +10,000%

/** Keep at most n points, evenly, always the first and the last. */
export function thin(points, n = MAX_POINTS) {
  if (points.length <= n) return points
  const out = []
  for (let i = 0; i < n; i++) out.push(points[Math.round(i * (points.length - 1) / (n - 1))])
  return out
}

/** Chain steps: [[t, step]] → [[t, cumulative %]], starting at 0. */
function chain(t0, steps) {
  let c = 1
  const out = [[t0, 0]]
  for (const [t, r] of steps) { c *= 1 + Math.min(STEP_HI, Math.max(STEP_LO, r)); out.push([t, +((c - 1) * 100).toFixed(3)]) }
  return out
}

/** A Hyperliquid portfolio window → % series, or null when there is not enough to draw. */
export function hlSeries(portfolio, window = 'allTime') {
  const w = (Array.isArray(portfolio) ? portfolio : []).find(p => p?.[0] === window)?.[1]
  const av = w?.accountValueHistory ?? [], pnl = w?.pnlHistory ?? []
  if (av.length < 2 || pnl.length < 2) return null
  const pnlAt = new Map(pnl.map(([t, v]) => [Number(t), parseFloat(v)]))
  const pts = av.map(([t, v]) => [Number(t), parseFloat(v), pnlAt.get(Number(t))]).filter(p => Number.isFinite(p[1]) && Number.isFinite(p[2]))
  if (pts.length < 2) return null
  const steps = []
  for (let i = 1; i < pts.length; i++) {
    const base = pts[i - 1][1]
    // No capital going in (an emptied account): nothing to measure against, so no step.
    steps.push([pts[i][0], base > 1 ? (pts[i][2] - pts[i - 1][2]) / base : 0])
  }
  return thin(chain(pts[0][0], steps))
}

/** One of a portfolio window's own dollar curves, thinned. Null when it is too short to draw. */
export function hlDollars(portfolio, window, field) {
  const w = (Array.isArray(portfolio) ? portfolio : []).find(p => p?.[0] === window)?.[1]
  const pts = (w?.[field] ?? []).map(([t, v]) => [Number(t), parseFloat(v)]).filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]))
  return pts.length < 2 ? null : thin(pts)
}

/**
 * One Hyperliquid portfolio → { allTime: { roe, net, value } }, windows and metrics it cannot
 * draw left out. A window with no return series is dropped whole: the dollar curves without it
 * would be a chart that cannot answer the question the board is sorted by.
 */
export function hlMetricsAll(portfolio) {
  const out = {}
  for (const w of WINDOWS) {
    const roe = hlSeries(portfolio, w)
    if (!roe) continue
    const m = { roe }
    const net = hlDollars(portfolio, w, 'pnlHistory')
    const value = hlDollars(portfolio, w, 'accountValueHistory')
    if (net) m.net = net
    if (value) m.value = value
    out[w] = m
  }
  return out
}

/**
 * A paper store (src/paper.js) → { allTime: { roe, net, value } }. Its equity samples, with the
 * deposits and withdrawals in its ledger taken out of the step they fall in.
 *
 * `net` is worked out here rather than read: a paper account keeps no PnL curve, so profit is
 * what the equity has done MINUS the money put in. Without that subtraction a $500 top-up would
 * read as $500 of profit, which is the same mistake the chained return exists to avoid.
 */
export function paperMetricsAll(store, now = Date.now()) {
  const eq = (Array.isArray(store?.equity) ? store.equity : []).map(([t, v]) => [Number(t), Number(v)]).filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1])).sort((a, b) => a[0] - b[0])
  if (eq.length < 2) return {}
  const flows = (Array.isArray(store?.ledger) ? store.ledger : []).map(l => {
    const d = l?.delta ?? {}
    const usd = parseFloat(d.usdc ?? 0)
    return [Number(l?.time), d.type === 'deposit' ? usd : d.type === 'withdraw' ? -usd : 0]
  }).filter(([t, v]) => Number.isFinite(t) && v)
  const series = (from) => {
    const pts = eq.filter(p => p[0] >= from)
    if (pts.length < 2) return null
    const steps = []
    for (let i = 1; i < pts.length; i++) {
      const [t0, v0] = pts[i - 1], [t1, v1] = pts[i]
      const flow = flows.reduce((s, [t, v]) => (t > t0 && t <= t1 ? s + v : s), 0)
      steps.push([t1, v0 > 1 ? (v1 - v0 - flow) / v0 : 0])
    }
    return thin(chain(pts[0][0], steps))
  }
  // Profit in dollars: equity less the capital that went in since the first sample.
  const netOf = (from) => {
    const pts = eq.filter(p => p[0] >= from)
    if (pts.length < 2) return null
    const t0 = pts[0][0], v0 = pts[0][1]
    let flow = 0, i = 0
    const sorted = [...flows].sort((a, b) => a[0] - b[0])
    return thin(pts.map(([t, v]) => {
      while (i < sorted.length && sorted[i][0] <= t) { if (sorted[i][0] > t0) flow += sorted[i][1]; i++ }
      return [t, +(v - v0 - flow).toFixed(2)]
    }))
  }
  const out = {}
  const roe = series(-Infinity)
  if (roe) {
    const m = { roe }
    const net = netOf(-Infinity)
    const value = eq.length >= 2 ? thin(eq.map(([t, v]) => [t, +v.toFixed(2)])) : null
    if (net) m.net = net
    if (value) m.value = value
    out.allTime = m
  }
  return out
}
