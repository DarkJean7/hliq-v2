/**
 * Performance lines for the leaderboard's mini chart (src/lbchart.js): one % series per account,
 * comparable across accounts of any size.
 *
 * Return, not dollars: a whale and a $200 wallet on one dollar axis is a flat line and a cliff.
 * And CHAINED, period by period, not "PnL ÷ today's value": a deposit is not a gain, so each step
 * is that step's PnL change over the value the account had going into it. Hyperliquid's
 * portfolio gives both curves (accountValueHistory, pnlHistory) on the same timestamps; a paper
 * account gives its equity samples and the deposits in its ledger.
 *
 * Pure: no I/O. Points are [t, pct], oldest first, at most MAX_POINTS.
 */
export const MAX_POINTS = 90
export const WINDOWS = ['month', 'allTime']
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
export function hlSeries(portfolio, window = 'month') {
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

/** Every window of one Hyperliquid portfolio: { month: [...], allTime: [...] } (missing ones left out). */
export function hlSeriesAll(portfolio) {
  const out = {}
  for (const w of WINDOWS) { const s = hlSeries(portfolio, w); if (s) out[w] = s }
  return out
}

/**
 * A paper store (src/paper.js) → { month, allTime }. Its equity samples, with the deposits and
 * withdrawals in its ledger taken out of the step they fall in.
 */
export function paperSeriesAll(store, now = Date.now()) {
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
  const out = {}
  const m = series(now - 30 * 864e5), a = series(-Infinity)
  if (m) out.month = m
  if (a) out.allTime = a
  return out
}
