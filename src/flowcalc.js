/**
 * Whale Flows (Research): what known entities moved, on Hyperliquid and on-chain. Pure maths;
 * serve-prod gathers, src/flowsview.js draws.
 *
 * Asked for from a screenshot of an on-chain "top BTC outflows by entity" table that a tweet read
 * as "Coinbase sold 29,954 bitcoins". This says MOVED and NET FLOW, never "sold": a hot wallet's
 * outflow is withdrawals and custody shuffles as often as a sale, and an app people trade on
 * should not repeat that mistake.
 *
 * Hyperliquid: the change in each known account's perp position over the window, from snapshots
 * taken every 15 minutes. Net bought = longer (or less short); net sold = shorter. It misses a
 * round trip inside the window, and says so — it is net flow, not volume.
 *
 * On-chain BTC: each confirmed transaction's effect on the address (outputs to it − inputs from
 * it), summed over the window. Exact, as far back as the walk reached; past that, `partial`.
 */
export const HOUR = 3600e3
export const WINDOWS = { '24h': 24 * HOUR, '7d': 7 * 24 * HOUR }
export const KEEP_MS = 8 * 24 * HOUR          // snapshots older than the longest window, plus a day
export const DENSE_MS = 48 * HOUR             // every snapshot kept this recent; hourly before it
export const SLACK_MS = 20 * 60_000           // a snapshot this far inside the window still opens it

/** A clearinghouseState → { coin: [size, price] }, perp positions only. Size signed (short < 0). */
export function snapOf(cs) {
  const out = {}
  for (const ap of cs?.assetPositions ?? []) {
    const p = ap?.position ?? {}
    const sz = parseFloat(p.szi), val = Math.abs(parseFloat(p.positionValue))
    if (!p.coin || !Number.isFinite(sz) || sz === 0) continue
    out[p.coin] = [sz, Number.isFinite(val) && sz ? +(val / Math.abs(sz)).toPrecision(8) : null]
  }
  return out
}

/** Add a snapshot [t, snap] and thin: all of the last 48h, the first of each hour before, none past 8 days. */
export function addSnap(list, t, snap, now = t) {
  const all = [...(Array.isArray(list) ? list : []), [t, snap]].filter(s => Array.isArray(s) && now - s[0] <= KEEP_MS).sort((a, b) => a[0] - b[0])
  const out = [], hours = new Set()
  for (const s of all) {
    if (now - s[0] <= DENSE_MS) { out.push(s); continue }
    const h = Math.floor(s[0] / HOUR)
    if (!hours.has(h)) { hours.add(h); out.push(s) }
  }
  return out
}

/**
 * Net flow per window from one account's snapshots. null when there are not two snapshots yet:
 * "we have not been watching long enough" is not "it did nothing".
 * → { '24h': { from, partial, net, coins: [{ coin, dSz, usd, px }] (largest first) }, ... }
 */
export function hlFlows(snaps, now = Date.now()) {
  const s = (Array.isArray(snaps) ? snaps : []).filter(x => Array.isArray(x) && x[1]).sort((a, b) => a[0] - b[0])
  if (s.length < 2) return null
  const last = s.at(-1)
  const out = {}
  for (const [w, ms] of Object.entries(WINDOWS)) {
    const start = now - ms
    // The baseline: the last snapshot taken by the window's start (a little slack: rounds are 15
    // minutes apart). None that old yet: the earliest there is, and the window is partial.
    const before = s.filter(x => x[0] <= start + SLACK_MS).at(-1)
    const first = before ?? s[0]
    if (first === last) { out[w] = null; continue }
    const partial = !before
    const coins = []
    for (const coin of new Set([...Object.keys(first[1]), ...Object.keys(last[1])])) {
      const a = first[1][coin]?.[0] ?? 0, b = last[1][coin]?.[0] ?? 0
      const dSz = b - a
      if (!dSz) continue
      const px = last[1][coin]?.[1] ?? first[1][coin]?.[1] ?? null
      coins.push({ coin, dSz: +dSz.toPrecision(10), px, usd: px != null ? dSz * px : null })
    }
    coins.sort((x, y) => Math.abs(y.usd ?? 0) - Math.abs(x.usd ?? 0))
    out[w] = { from: first[0], to: last[0], partial, net: coins.reduce((t, c) => t + (c.usd ?? 0), 0), coins }
  }
  return out
}

/** One coin's net across every account, per window: { '24h': [{ coin, usd, buyers, sellers }] }. */
export function byCoin(rows) {
  const out = {}
  for (const w of Object.keys(WINDOWS)) {
    const m = new Map()
    for (const r of rows ?? []) for (const c of r?.flows?.[w]?.coins ?? []) {
      if (c.usd == null) continue
      const e = m.get(c.coin) ?? { coin: c.coin, usd: 0, buyers: 0, sellers: 0 }
      e.usd += c.usd; if (c.dSz > 0) e.buyers++; else e.sellers++
      m.set(c.coin, e)
    }
    out[w] = [...m.values()].sort((a, b) => Math.abs(b.usd) - Math.abs(a.usd))
  }
  return out
}

// ── on-chain BTC (mempool.space's Esplora API) ─────────────────────────────────
/** One transaction's effect on an address, in satoshis: received − spent. */
export function btcTxDelta(tx, addr) {
  let d = 0
  for (const o of tx?.vout ?? []) if (o?.scriptpubkey_address === addr) d += o.value ?? 0
  for (const i of tx?.vin ?? []) if (i?.prevout?.scriptpubkey_address === addr) d -= i.prevout.value ?? 0
  return d
}

/**
 * Moved in/out per window from an address's confirmed transactions, newest first.
 * complete: the walk reached a transaction older than the longest window, or the start of the
 * address's history; otherwise a window reaching past the oldest transaction seen is `partial`.
 * → { '24h': { in, out, net, txs, partial } } in BTC
 */
export function btcFlows(txs, addr, now = Date.now(), complete = false) {
  const conf = (txs ?? []).filter(t => t?.status?.confirmed && t.status.block_time)
  const oldest = conf.length ? Math.min(...conf.map(t => t.status.block_time * 1000)) : Infinity
  const out = {}
  for (const [w, ms] of Object.entries(WINDOWS)) {
    const start = now - ms
    let inn = 0, outt = 0, n = 0
    for (const t of conf) {
      if (t.status.block_time * 1000 < start) continue
      const d = btcTxDelta(t, addr)
      if (d > 0) inn += d; else outt -= d
      n++
    }
    out[w] = { in: inn / 1e8, out: outt / 1e8, net: (inn - outt) / 1e8, txs: n, partial: !complete && oldest > start }
  }
  return out
}
