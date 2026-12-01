// Explorer, driven through the real app on the phone shell (430×930): "lets add in community tab
// a new tab to search and view accounts stats in a beautiful way. add an avatar placeholder".
// Hermetic: Hyperliquid is stubbed. Search by address and by a well-known name, the profile's
// numbers, chart, positions and trades, the avatar placeholder, and "recently viewed".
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
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null
const X = '0x9999999999999999999999999999999999999999'
const now = Date.now(), H = 3600e3, D = 24 * H
const curve = (n, step, a, b) => Array.from({ length: n }, (_, i) => [now - (n - 1 - i) * step, String(i === n - 1 ? b : a + (b - a) * i / (n - 1) + Math.sin(i / 3) * (b - a) * 0.05)])
const PORTFOLIO = [
  ['day', { accountValueHistory: curve(24, H, 248000, 252340), pnlHistory: curve(24, H, 0, 4340), vlm: '120000' }],
  ['week', { accountValueHistory: curve(42, 4 * H, 230000, 252340), pnlHistory: curve(42, 4 * H, 0, 12000), vlm: '900000' }],
  ['month', { accountValueHistory: curve(30, D, 200000, 252340), pnlHistory: curve(30, D, 0, 52340), vlm: '4000000' }],
  ['allTime', { accountValueHistory: curve(60, 5 * D, 100000, 252340), pnlHistory: curve(60, 5 * D, 0, 152340), vlm: '38000000' }],
]
let tid = 0
const fill = (coin, side, sz, px, t, closedPnl = 0, oid = ++tid) => ({ coin, side, sz: String(sz), px: String(px), time: t, closedPnl: String(closedPnl), fee: '1.2', oid, tid: ++tid, dir: side === 'B' ? 'Open Long' : 'Close Long', startPosition: '0', hash: '0x0', crossed: true, feeToken: 'USDC' })
const FILLS = [
  fill('BTC', 'B', 1, 90000, now - 5 * D), fill('BTC', 'A', 1, 93000, now - 4 * D, 3000),
  fill('HYPE', 'B', 500, 30, now - 3 * D), fill('HYPE', 'A', 500, 28, now - 2 * D, -1000),
  fill('ETH', 'B', 10, 3000, now - D), fill('ETH', 'A', 10, 3100, now - 3 * H, 1000),
].reverse()
const UNI = [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }, { name: 'HYPE', szDecimals: 2, maxLeverage: 10 }]
const CS = { marginSummary: { accountValue: '252340' }, crossMaintenanceMarginUsed: '1000', withdrawable: '100000', time: now, assetPositions: [
  { type: 'oneWay', position: { coin: 'BTC', szi: '1.5', entryPx: '91000', positionValue: '139500', unrealizedPnl: '3000', leverage: { type: 'cross', value: 5 }, liquidationPx: '60000', marginUsed: '27900', returnOnEquity: '0.1' } },
  { type: 'oneWay', position: { coin: 'HYPE', szi: '-1000', entryPx: '28', positionValue: '29000', unrealizedPnl: '-1000', leverage: { type: 'cross', value: 3 }, liquidationPx: '40', marginUsed: '9600', returnOnEquity: '-0.1' } },
] }
const asks = []
const HL = {
  allMids: { BTC: '93000', ETH: '3100', HYPE: '29' }, meta: { universe: UNI }, spotMeta: { tokens: [], universe: [] }, perpDexs: [null], allPerpMetas: [{ universe: UNI }],
  metaAndAssetCtxs: [{ universe: UNI }, UNI.map(() => ({ funding: '0', openInterest: '0', prevDayPx: '1', dayNtlVlm: '0', premium: '0', oraclePx: '1', markPx: '1', midPx: '1', impactPxs: ['1', '1'] }))],
  candleSnapshot: [], outcomeMeta: {},
}

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true })
try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
await ctx.route(HL_HOST, (route) => {
  let b = {}
  try { b = JSON.parse(route.request().postData() || '{}') } catch {}
  if (b.user && b.user.toLowerCase() === X) {
    asks.push(b.type)
    if (b.type === 'portfolio') return route.fulfill({ status: 200, contentType: 'application/json', json: PORTFOLIO })
    if (b.type === 'clearinghouseState') return route.fulfill({ status: 200, contentType: 'application/json', json: b.dex ? { assetPositions: [] } : CS })
    if (b.type === 'userFillsByTime') return route.fulfill({ status: 200, contentType: 'application/json', json: FILLS })
  }
  return route.fulfill({ status: 200, contentType: 'application/json', json: HL[b.type] ?? {} })
})
await ctx.route(/\/api\//, r => r.fulfill({ status: 503, contentType: 'application/json', json: { ok: false } }))
const p = await ctx.newPage()
const errs = []
p.on('pageerror', e => errs.push(e.message))
const shoot = (n) => SHOTS ? p.screenshot({ path: SHOTS + '/' + n + '.png' }) : null
await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
await p.evaluate(() => { localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1'); localStorage.removeItem('hliq_explorer_recent') })
await p.reload({ waitUntil: 'domcontentloaded' })
await until('boot', () => p.evaluate(() => typeof window.__openExplorer === 'function'))
await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))

console.log('\n-- search --')
ok('More has Explorer, beside the Leaderboard and Bot Pit', await p.evaluate(() => [...document.querySelectorAll('#mobMoreDrawer button')].some(b => /^Explorer$/.test(b.textContent.trim()))))
await p.evaluate(() => [...document.querySelectorAll('#mobMoreDrawer button')].find(b => /^Explorer$/.test(b.textContent.trim())).click())
await until('the search', () => p.evaluate(() => !!document.getElementById('exQ')))
ok('the well-known accounts are listed to start from', await p.evaluate(() => /Well-known accounts/i.test(document.getElementById('explorerOverlay').innerText) && document.querySelectorAll('.ex-row').length > 3))
ok('each with its avatar placeholder', await p.evaluate(() => document.querySelectorAll('.ex-row .ex-av svg').length === document.querySelectorAll('.ex-row').length))
await p.fill('#exQ', 'abrax')
await until('matches', () => p.evaluate(() => /Abraxas/.test(document.getElementById('exMatches').innerText)))
ok('typing a name finds it', await p.evaluate(() => /Abraxas Capital/.test(document.getElementById('exMatches').innerText)))
await shoot('ex-search')
await p.fill('#exQ', X.toUpperCase().replace('0X', '0x'))
await p.press('#exQ', 'Enter')

console.log('\n-- the profile --')
await until('the profile', () => p.evaluate(() => /Account value/.test(document.getElementById('explorerOverlay').innerText)))
const tx = await p.evaluate(() => document.getElementById('explorerOverlay').innerText.replace(/\s+/g, ' '))
ok('a big avatar placeholder in the header', await p.evaluate(() => { const a = document.querySelector('.ex-hero .ex-av'); return !!a && a.getBoundingClientRect().width === 72 && /gradient/.test(a.style.background) }))
ok('unnamed, with its short address to copy', /Unnamed account/.test(tx) && /0x9999…9999/.test(tx), tx.slice(0, 200))
ok('value, all-time PnL and ROE (152,340 on a 100,000 start)', /\$252\.3K/.test(tx) && /\+\$152\.3K/.test(tx) && /ROE \+152\.3%/.test(tx), tx.slice(0, 400))
ok('PnL by period', /24h \+\$4,340/.test(tx) && /30d \+\$52,340/.test(tx), tx.slice(0, 500))
await until('chart', () => p.evaluate(() => !!document.querySelector('#exChart canvas')))
ok('the value chart draws', await p.evaluate(() => !!document.querySelector('#exChart canvas')))
await until('trades', () => p.evaluate(() => /Winning closes/.test(document.getElementById('explorerOverlay').innerText)))
const tx2 = await p.evaluate(() => document.getElementById('explorerOverlay').innerText.replace(/\s+/g, ' '))
ok('its last 30 days: 6 orders, 2 of 3 closes won', /Trades \(orders\) 6/.test(tx2) && /Winning closes 67% 2\/3/.test(tx2), tx2.slice(0, 900))
ok('the markets it trades most', /TRADES MOST BTC/i.test(tx2) || /Trades most BTC/.test(tx2), tx2)
ok('open positions with side, leverage and PnL', /BTC LONG 5×/.test(tx2) && /HYPE SHORT 3×/.test(tx2) && /\+\$3,000/.test(tx2), tx2)
ok('latest trades', /Latest trades/i.test(tx2) && /Close Long/.test(tx2))
ok('read-only: portfolio, positions and fills, nothing else of its', ['portfolio', 'clearinghouseState', 'userFillsByTime'].every(k => asks.includes(k)) && asks.every(k => ['portfolio', 'clearinghouseState', 'userFillsByTime'].includes(k)), asks)
ok('no sideways scroll', await p.evaluate(() => document.querySelector('#explorerOverlay .ex-body').scrollWidth <= 430))
await shoot('ex-profile')
await p.evaluate(() => document.querySelector('#explorerOverlay .ex-body').scrollTo(0, 9999))
await shoot('ex-profile2')
await p.click('[data-ex="kind"][data-v="pnl"]')
await until('pnl chart', () => p.evaluate(() => !!document.querySelector('#exChart canvas') && document.querySelector('[data-ex="kind"][data-v="pnl"]').classList.contains('on')))
ok('switches to the PnL chart', await p.evaluate(() => document.querySelector('[data-ex="kind"][data-v="pnl"]').classList.contains('on')))
const n0 = asks.length
await p.click('[data-ex="search"]')
ok('it is in "Recently viewed"', await p.evaluate((x) => /Recently viewed/i.test(document.getElementById('explorerOverlay').innerText) && !!document.querySelector(`.ex-row[data-v="${x}"]`), X))
await p.click(`.ex-row[data-v="${X}"]`)
await until('again', () => p.evaluate(() => /Winning closes/.test(document.getElementById('explorerOverlay').innerText)))
ok('opening it again within two minutes asks nothing new', asks.length === n0, asks.slice(n0))
await p.click('[data-ex="close"]')
ok('× closes it', await p.evaluate(() => getComputedStyle(document.getElementById('explorerOverlay')).display === 'none'))
ok('no page errors', !errs.length, errs)

await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
