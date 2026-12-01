// Leverage in History and the Trade Journal, end to end on the phone shell: "can we include the
// amount of leverage used in history and in trade journal?" (the setting, recorded from now on).
// On a paper account, through the app's own order path (src/trading.js, as served): open a BTC
// long at 7× isolated, close it, and the History row of the opening order says "7× isolated",
// the closing one says nothing (an exit goes in at no leverage), and the Journal's write-up of the
// round trip says "7× isolated". Hermetic: Hyperliquid is stubbed and paper sync is off.
// Run:  npm run test:browser   (expects a dev server; --port=NNNN)
import { chromium } from 'playwright'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i
let pass = 0, fail = 0
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log('  ' + (c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' → ' + JSON.stringify(x).slice(0, 400))) }
const until = async (label, fn, ms = 25000) => {
  const t0 = Date.now()
  for (;;) { try { if (await fn()) return true } catch {} if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false } await new Promise(r => setTimeout(r, 150)) }
}
const UNI = [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }]
const HL = {
  allMids: { BTC: '100000' }, meta: { universe: UNI }, spotMeta: { tokens: [], universe: [] }, perpDexs: [null], allPerpMetas: [{ universe: UNI }],
  metaAndAssetCtxs: [{ universe: UNI }, [{ funding: '0', openInterest: '0', prevDayPx: '100000', dayNtlVlm: '0', premium: '0', oraclePx: '100000', markPx: '100000', midPx: '100000', impactPxs: ['100000', '100000'] }]],
  candleSnapshot: [], outcomeMeta: {},
}
const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true })
try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
await ctx.route(HL_HOST, (route) => {
  let b = {}
  try { b = JSON.parse(route.request().postData() || '{}') } catch {}
  return route.fulfill({ status: 200, contentType: 'application/json', json: HL[b.type] ?? {} })
})
await ctx.route('**/paper/sync', r => r.fulfill({ status: 503, contentType: 'application/json', json: { ok: false } }))
await ctx.route(/\/api\//, r => r.fulfill({ status: 503, contentType: 'application/json', json: { ok: false } }))
await ctx.route(/\/outlook-at\?/, r => r.fulfill({ status: 200, contentType: 'application/json', json: { calls: [] } }))
const p = await ctx.newPage()
const errs = []
p.on('pageerror', e => errs.push(e.message))
await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
await p.evaluate(() => {
  localStorage.clear()
  localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1')
  localStorage.setItem('hliq_paper_v2', JSON.stringify({ balance: 10000, positions: [], orders: [], fills: [], equity: [], deposited: 10000, ledger: [], nextOid: 1000, created: Date.now() }))
})
await p.reload({ waitUntil: 'domcontentloaded' })
await until('boot', () => p.evaluate(() => !!window.__goPaper && typeof window.__openJournal === 'function'))
await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
await p.evaluate(() => window.__goPaper('main'))

console.log('\n-- an order through the app\'s own path --')
// On a dev server the orders go through src/trading.js itself. CI serves the BUILT app, where
// there is no /src to import — that import is what failed CI and held back this change's deploy.
// There, the account starts from what those two orders leave behind (two fills, one record), and
// the recording is pinned by tests/suites/levlog.test.mjs instead.
// --built forces that path on a dev server, to check it without a build.
const r = await p.evaluate(async (forceBuilt) => {
  let T = null
  try { if (!forceBuilt) T = await import('/src/trading.js') } catch {}
  if (!T) return { built: true }
  const open = await T.placeMarketOrder({ coin: 'BTC', isBuy: true, sz: 0.01, markPrice: 100000, leverage: 7, isIsolated: true })
  await new Promise(r => setTimeout(r, 1100))
  const close = await T.closePosition({ coin: 'BTC', isBuy: false, sz: 0.01, markPrice: 100000 })
  return { open: JSON.stringify(open).slice(0, 200), close: JSON.stringify(close).slice(0, 200), log: localStorage.getItem('hliq_levlog_v1') }
}, process.argv.includes('--built'))
if (r.built) {
  console.log('  (built app: no source modules, so starting from the fills and record two orders leave)')
  await p.evaluate(() => {
    const t = Date.now() - 60e3
    const s = JSON.parse(localStorage.getItem('hliq_paper_v2'))
    s.fills = [
      { coin: 'BTC', px: '100030', sz: '0.01', side: 'A', time: t + 1100, closedPnl: '-0.6', startPosition: '0.01', dir: 'Close Long', oid: 1001, tid: 'p1001', fee: '0.45', hash: '0x0' },
      { coin: 'BTC', px: '100030', sz: '0.01', side: 'B', time: t, closedPnl: '0', startPosition: '0', dir: 'Open Long', oid: 1000, tid: 'p1000', fee: '0.45', hash: '0x0' },
    ]
    s.nextOid = 1002
    localStorage.setItem('hliq_paper_v2', JSON.stringify(s))
    localStorage.setItem('hliq_levlog_v1', JSON.stringify({ 'paper:main|1000': { l: 7, c: false, t } }))
  })
  await p.reload({ waitUntil: 'domcontentloaded' })
  await until('boot again', () => p.evaluate(() => !!window.__goPaper && typeof window.__openJournal === 'function'))
  await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
} else {
  ok('the opening order is recorded at 7× isolated, under this paper account', /"paper:main\|\d+":\{"l":7,"c":false/.test(r.log ?? ''), r)
  ok('the close is not (it went in at no leverage of its own)', Object.keys(JSON.parse(r.log || '{}')).length === 1, r.log)
}

console.log('\n-- History --')
// The orders went in behind the app's back (straight through trading.js): re-entering the account
// reads it again, as the app does after its own order flow.
await p.evaluate(() => window.__goPaper('main'))
await p.evaluate(() => window.mobVGoTab?.('trades') ?? window.__mobMoreTab?.('trades'))
await until('the history rows', () => p.evaluate(() => document.querySelectorAll('.mob-v-row .lev-pill').length > 0), 15000)
const rows = await p.evaluate(() => [...document.querySelectorAll('.mob-v-row')].map(x => x.innerText.replace(/\s+/g, ' ')).filter(t => /BTC/.test(t)))
ok('the opening order\'s row says 7× isolated', rows.some(t => /BUY 7× isolated/.test(t)), rows)
ok('the closing row says nothing about leverage', rows.some(t => /SELL/.test(t) && !/×/.test(t)), rows)

console.log('\n-- the Trade Journal --')
await p.evaluate(() => window.__openJournal())
await until('the journal row', () => p.evaluate(() => document.querySelectorAll('#journalOverlay .jn-row').length > 0))
ok('the trade\'s row: LONG 7×', /LONG 7×/.test(await p.evaluate(() => document.querySelector('#journalOverlay .jn-row').innerText)))
await p.click('#journalOverlay .jn-row >> nth=0')
await until('the write-up', () => p.evaluate(() => !!document.getElementById('jnNums')))
ok('the write-up: Leverage (setting) 7× isolated', /Leverage \(setting\)\s*7× isolated/.test(await p.evaluate(() => document.getElementById('jnNums').innerText)))
ok('no page errors', !errs.length, errs)

await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
