// Preload for tests/suites/copyhip3.test.mjs: puts a stubbed Hyperliquid in front of fetch, so
// strategies/copytrade.js runs unchanged and nothing reaches the network. One builder dex
// ("xyz", perpDexs index 1) beside the main dex. Every /info and /exchange body is appended to
// HL_STUB_LOG as a JSON line; the account's positions live in HL_STUB_POS (asset id → szi).
import fs from 'node:fs'

const LOG = process.env.HL_STUB_LOG
const MAIN = [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }]
const XYZ = [
  { name: 'xyz:TSLA', szDecimals: 3, maxLeverage: 10, onlyIsolated: true },
  { name: 'xyz:NVDA', szDecimals: 3, maxLeverage: 5, marginMode: 'strictIsolated' },
]
const coinOf = { 0: 'BTC', 110000: 'xyz:TSLA', 110001: 'xyz:NVDA' }
const pos = { 110000: 2 }   // the copy already holds 2 TSLA on the builder dex
const MIDS = { main: { BTC: '100000' }, xyz: { 'xyz:TSLA': '400', 'xyz:NVDA': '200' } }

const real = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const u = String(url?.url ?? url)
  if (!/hyperliquid/i.test(u)) return real(url, init)
  const b = JSON.parse(init?.body ?? '{}')
  fs.appendFileSync(LOG, JSON.stringify(b) + '\n')
  const j = (x) => new Response(JSON.stringify(x), { status: 200, headers: { 'content-type': 'application/json' } })
  if (u.endsWith('/exchange')) {
    const a = b.action ?? {}
    if (a.type === 'order') {
      const st = a.orders.map(o => {
        const sz = +o.s
        pos[o.a] = +((pos[o.a] ?? 0) + (o.b ? sz : -sz)).toFixed(8)
        return { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } }
      })
      return j({ status: 'ok', response: { type: 'order', data: { statuses: st } } })
    }
    return j({ status: 'ok', response: { type: 'default' } })
  }
  const dex = b.dex ?? ''
  switch (b.type) {
    case 'meta': return j({ universe: dex === 'xyz' ? XYZ : dex ? [] : MAIN })
    case 'perpDexs': return j([null, { name: 'xyz' }])
    case 'allMids': return j(dex === 'xyz' ? MIDS.xyz : dex ? {} : MIDS.main)
    case 'clearinghouseState': {
      const ap = Object.entries(pos).filter(([id, s]) => s && (dex === 'xyz' ? +id >= 110000 : !dex && +id < 100000))
        .map(([id, s]) => ({ position: { coin: coinOf[id], szi: String(s) } }))
      return j({ assetPositions: ap, marginSummary: { accountValue: '1000' }, withdrawable: '1000' })
    }
  }
  return j({})
}
