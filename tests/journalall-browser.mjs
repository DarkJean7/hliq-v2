// Trade Journal in All Accounts: "make trade journal; work in all accounts". It used to say "pick
// one account". Two wallets, each long ETH at the same time and closed at different moments: the
// combined view's journal lists two trades, each labelled with its wallet, and a tag set on one
// lands under THAT wallet's key — never the "__all_accounts__" sentinel, never the other wallet.
// Hermetic: the exchange is stubbed per user, our server is offline.
// Run:  npm run test:browser   (expects a dev server; --port=NNNN)
import { chromium } from 'playwright'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i
const A = '0xaa7Ad5Fa4D99D9BF3397232Df7F4523853538159', B = '0xbb11223344556677889900aabbccddeeff001122'
let pass = 0, fail = 0
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log('  ' + (c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' → ' + JSON.stringify(x).slice(0, 400))) }
const until = async (label, fn, ms = 30000) => {
  const t0 = Date.now()
  for (;;) { try { if (await fn()) return true } catch {} if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false } await new Promise(r => setTimeout(r, 200)) }
}

const now = Date.now(), H = 3600e3
const fill = (side, sz, px, start, time, closedPnl, oid) => ({ coin: 'ETH', side, sz: String(sz), px: String(px), startPosition: String(start), time, closedPnl: String(closedPnl), fee: '0.1', oid, tid: oid, hash: '0x0', dir: '', crossed: true })
const FILLS = {
  [A.toLowerCase()]: [fill('A', 1, 3100, 1, now - 2 * H, 100, 11), fill('B', 1, 3000, 0, now - 5 * H, 0, 10)],
  [B.toLowerCase()]: [fill('A', 2, 2950, 2, now - 1 * H, -100, 21), fill('B', 2, 3000, 0, now - 4 * H, 0, 20)],
}
const UNI = [{ name: 'ETH', szDecimals: 4, maxLeverage: 25 }]
const M0 = { accountValue: '1000', totalNtlPos: '0', totalRawUsd: '1000', totalMarginUsed: '0' }
const ST = { marginSummary: M0, crossMarginSummary: M0, crossMaintenanceMarginUsed: '0', withdrawable: '1000', assetPositions: [], time: now }
const WIN = { accountValueHistory: [], pnlHistory: [], vlm: '0' }
const CTX = { funding: '0', openInterest: '0', prevDayPx: '3000', dayNtlVlm: '0', premium: '0', oraclePx: '3000', markPx: '3000', midPx: '3000', impactPxs: ['3000', '3000'] }
const HL = {
  clearinghouseState: ST, spotClearinghouseState: { balances: [] }, allMids: { ETH: '3000' },
  frontendOpenOrders: [], userFunding: [], userNonFundingLedgerUpdates: [], subAccounts: [], candleSnapshot: [],
  extraAgents: [], allPerpMetas: [{ universe: UNI }], perpDexs: [null], outcomeMeta: {},
  portfolio: ['day', 'week', 'month', 'allTime'].map(w => [w, WIN]),
  webData2: { clearinghouseState: ST, openOrders: [], agentAddress: null },
  meta: { universe: UNI }, spotMeta: { tokens: [], universe: [] }, metaAndAssetCtxs: [{ universe: UNI }, [CTX]],
}

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true })
try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
await ctx.route('**/api/**', r => r.fulfill({ status: 503, body: 'offline in test' }))
await ctx.route(/\/outlook-at\?/, r => r.fulfill({ status: 200, contentType: 'application/json', json: { calls: [] } }))
await ctx.route(HL_HOST, (route) => {
  let b = {}
  try { b = JSON.parse(route.request().postData() || '{}') } catch {}
  if (b.type === 'userFills' || b.type === 'userFillsByTime') {
    const all = FILLS[String(b.user ?? '').toLowerCase()] ?? []
    return route.fulfill({ status: 200, contentType: 'application/json', json: all.filter(f => !b.startTime || f.time >= b.startTime) })
  }
  return route.fulfill({ status: 200, contentType: 'application/json', json: HL[b.type] ?? {} })
})
const p = await ctx.newPage()
const errs = []
p.on('pageerror', e => errs.push(e.message))
await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
await p.evaluate(({ A, B }) => {
  localStorage.clear()
  localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1')
  localStorage.setItem('savedWallets', JSON.stringify([{ addr: A, label: 'Main' }, { addr: B, label: 'Bot' }]))
}, { A, B })
await p.reload({ waitUntil: 'domcontentloaded' })
await until('boot', () => p.evaluate(() => !!window.loadDashboard && !!window.__goAllAccounts))
await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
await p.evaluate((a) => { document.getElementById('walletInput').value = a; return window.loadDashboard() }, A)
await until('the account', () => p.evaluate(() => document.getElementById('dashboard')?.classList.contains('active')))
await p.evaluate(() => window.__goAllAccounts())
await until('the combined view', () => p.evaluate(() => localStorage.getItem('walletAddr') === '__all_accounts__' || !!window.__getTradeAcct?.()), 45000)

console.log('\n-- the journal in All Accounts --')
// Each open reads the fills afresh: open until both wallets' histories have arrived.
const rowsNow = () => p.evaluate(() => [...document.querySelectorAll('#journalOverlay .jn-row')].map(r => r.innerText.replace(/\s+/g, ' ')))
await until('both wallets\' trades', async () => { await p.evaluate(() => window.__openJournal()); await new Promise(r => setTimeout(r, 400)); return (await rowsNow()).length >= 2 }, 45000)
const rows = await rowsNow()
const head = await p.evaluate(() => document.querySelector('#journalOverlay .jn-title')?.innerText ?? '')
ok('not refused: no "pick one account"', !/per account/i.test(await p.evaluate(() => document.getElementById('journalOverlay').innerText)))
ok('two trades, one per wallet (the same coin, open at once, never merged)', rows.length === 2, rows)
ok('newest close first, each labelled with its wallet', /Bot/.test(rows[0]) && /−\$100\.20/.test(rows[0]) && /Main/.test(rows[1]) && /\+\$99\.80/.test(rows[1]), rows)
ok('the header says All Accounts', /All Accounts/.test(head), head)

console.log('\n-- a tag goes to its own wallet --')
await p.click('#journalOverlay .jn-row >> nth=0')
await until('the write-up', () => p.evaluate(() => !!document.getElementById('jnNums')))
ok('the write-up names the wallet', /Bot/.test(await p.evaluate(() => document.querySelector('#journalOverlay .jn-body').innerText.slice(0, 200))))
await p.click('#journalOverlay [data-jn="tag"][data-v="revenge"]')
const keys = await p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('hliq_journal_')).map(k => [k, localStorage.getItem(k)]))
const bKey = 'hliq_journal_' + B.toLowerCase()
ok('saved under the Bot wallet\'s key', keys.some(([k, v]) => k === bKey && /revenge/.test(v)), keys)
ok('nothing under the sentinel or the other wallet', !keys.some(([k]) => /all_accounts/.test(k) || k === 'hliq_journal_' + A.toLowerCase()), keys)
await p.click('#journalOverlay [data-jn="back"]')
await p.evaluate(() => window.__openJournal())
await until('rows again', async () => (await rowsNow()).length >= 2)
ok('reopened, the tag is still on its trade', /Revenge/i.test((await rowsNow())[0] ?? ''), await rowsNow())
ok('no page errors', !errs.length, errs)

await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
