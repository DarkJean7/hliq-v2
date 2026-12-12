/**
 * Open interest over time, per market. Hyperliquid publishes only the current figure
 * (metaAndAssetCtxs), so the server samples it (serve-prod.js, every 15 minutes) and keeps
 * three days. Asked for the Trade tab's suggestion: "lets also update the signals card to be
 * more relevant. i want for it to literally give me suggestion. for that it may require new data".
 *
 * Why OI matters to a suggestion: price and OI moving together say who is acting.
 *   price up,   OI up   → new positions opening into the move (new longs, or shorts adding)
 *   price up,   OI down → positions closing: shorts covering, a squeeze rather than demand
 *   price down, OI up   → new positions opening into the drop (new shorts)
 *   price down, OI down → longs closing: capitulation, often late in a fall
 *
 * OI is kept in the coin's own units, not dollars. Dollar OI rises with price on its own, so
 * a rally with no new positions at all would read as "OI up" — exactly the confusion that
 * makes a squeeze look like demand. Base units change only when positions do.
 *
 * Pure: the store is a plain object; the clock and the readings are passed in.
 */

export const OI_KEEP_MS = 3 * 24 * 3600e3
export const OI_EVERY_MS = 15 * 60_000

/** metaAndAssetCtxs [meta, ctxs] → [{ coin, oi, px, funding }]. A row that does not parse is skipped. */
export function rowsOf(pair) {
  const uni = pair?.[0]?.universe ?? [], ctxs = pair?.[1] ?? []
  const out = []
  for (let i = 0; i < uni.length; i++) {
    const c = ctxs[i], name = uni[i]?.name
    if (!name || !c || uni[i]?.isDelisted) continue
    const oi = parseFloat(c.openInterest), px = parseFloat(c.markPx), funding = parseFloat(c.funding)
    if (!(oi >= 0) || !(px > 0)) continue
    out.push({ coin: name, oi, px, funding: Number.isFinite(funding) ? funding : null })
  }
  return out
}

/**
 * One reading folded into the store. A reading within half an interval of the last one
 * replaces it (two workers, or a restart, must not double the density); older than
 * OI_KEEP_MS is dropped.
 */
export function addSample(store, t, rows) {
  const s = store && typeof store === 'object' ? store : { coins: {} }
  s.coins ??= {}
  for (const r of rows ?? []) {
    const arr = s.coins[r.coin] ?? (s.coins[r.coin] = [])
    const pt = [t, +r.oi.toPrecision(8), +r.px.toPrecision(8), r.funding]
    if (arr.length && t - arr[arr.length - 1][0] < OI_EVERY_MS / 2) arr[arr.length - 1] = pt
    else arr.push(pt)
    while (arr.length && t - arr[0][0] > OI_KEEP_MS) arr.shift()
  }
  s.at = t
  return s
}

/**
 * How OI and price changed over the last `hours`: { oiPct, pxPct, from, to } in percent, or
 * null when there is no reading that old (within a 40-minute slack). Not known is not zero.
 */
export function change(series, hours, now = series?.at?.(-1)?.[0]) {
  if (!Array.isArray(series) || series.length < 2) return null
  const last = series[series.length - 1]
  const want = now - hours * 3600e3, slack = 40 * 60_000
  let best = null
  for (const p of series) { if (Math.abs(p[0] - want) <= slack && (!best || Math.abs(p[0] - want) < Math.abs(best[0] - want))) best = p }
  if (!best || !(best[1] > 0) || !(best[2] > 0)) return null
  return { oiPct: (last[1] / best[1] - 1) * 100, pxPct: (last[2] / best[2] - 1) * 100, from: best[0], to: last[0] }
}

/** Who is acting, from a change(): 'newLongs' | 'covering' | 'newShorts' | 'capitulation' | 'quiet'. */
export function flowOf(ch, minOi = 1, minPx = 0.5) {
  if (!ch) return null
  const oiUp = ch.oiPct >= minOi, oiDn = ch.oiPct <= -minOi
  const pxUp = ch.pxPct >= minPx, pxDn = ch.pxPct <= -minPx
  if (pxUp && oiUp) return 'newLongs'
  if (pxUp && oiDn) return 'covering'
  if (pxDn && oiUp) return 'newShorts'
  if (pxDn && oiDn) return 'capitulation'
  return 'quiet'
}

/** What the endpoint sends for one coin: its readings, thinned to at most one every 30 minutes. */
export function seriesFor(store, coin) {
  const arr = store?.coins?.[coin]
  if (!Array.isArray(arr)) return null
  const out = []
  for (const p of arr) if (!out.length || p[0] - out[out.length - 1][0] >= 29 * 60_000) out.push(p)
  if (out.length && out[out.length - 1] !== arr[arr.length - 1]) out.push(arr[arr.length - 1])
  return out
}
