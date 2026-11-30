// Trade Journal, driven through the real app on the phone shell (430×930): "yes build the trade
// journal". Hermetic: Hyperliquid and our /outlook-at are stubbed. A wallet with three trades in
// its fills — an ETH long won, a BTC short lost after being in profit, and a SOL position that was
// already open when the history starts (its entry unknown, so not written up). Checks the list,
// one trade's write-up (chart, numbers, the Oracle at entry), tags and a note kept per wallet, and
// the review.
// Run:  npm run test:browser   (expects a dev server; --port=NNNN)
import { chromium } from 'playwright'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i
let pass = 0, fail = 0
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log('  ' + (c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' → ' + JSON.stringify(x).slice(0, 400))) }
const until = async (label, fn, ms = 30000) => {
  const t0 = Date.now()
  for (;;) { try { if (await fn()) return true } catch {} if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false } await new Promise(r => setTimeout(r, 150)) }
}
const A = '0x1234567890abcdef1234567890abcdef12345678'
const H = 3600e3, now = Date.now()
const T0 = Math.floor((now - 3 * 24 * H) / 300000) * 300000
let tid = 0
const F = (coin, side, sz, px, start, time, closedPnl = 0, fee = 0.05) => ({ coin, side, sz: String(sz), px: String(px), startPosition: String(start), time, closedPnl: String(closedPnl), fee: String(fee), oid: ++tid, tid: ++tid, dir: '', hash: '0x0', crossed: true, feeToken: 'USDC' })
const FILLS = [
  F('SOL', 'A', 3, 20, 3, T0 - 5 * H, 6),                            // closes a position opened before the history
  F('ETH', 'B', 2, 100, 0, T0),                                      // ETH long, 2h
  F('ETH', 'A', 2, 104, 2, T0 + 2 * H, 8),
  F('BTC', 'A', 0.01, 1000, 0, T0 + 5 * H),                          // BTC short, 6h, closed red
  F('BTC', 'B', 0.01, 1030, -0.01, T0 + 11 * H, -0.3),
].reverse()   // Hyperliquid sends newest first
// Candles: ETH climbs 100 → ~106; BTC dips to 980 (the short was in profit) then rises to 1035.
function candles(req) {
  const ms = { '5m': 300000, '15m': 900000, '1h': H }[req.interval] ?? 300000
  const out = []
  for (let t = Math.ceil(req.startTime / ms) * ms; t <= req.endTime; t += ms) {
    const x = (t - T0) / H
    const c = req.coin === 'ETH' ? 100 + Math.max(0, Math.min(6, x * 3)) : 1000 - 20 * Math.sin(Math.max(0, x - 5) / 3) + Math.max(0, x - 9) * 15
    out.push({ t, T: t + ms - 1, s: req.coin, i: req.interval, o: String(c), c: String(c), h: String(c + 0.5), l: String(c - 0.5), v: '1', n: 1 })
  }
  return out
}
const EMPTY_MARGIN = { accountValue: '1000', totalNtlPos: '0', totalRawUsd: '1000', totalMarginUsed: '0' }
const EMPTY_STATE = { marginSummary: EMPTY_MARGIN, crossMarginSummary: EMPTY_MARGIN, crossMaintenanceMarginUsed: '0', withdrawable: '1000', assetPositions: [], time: now }
const UNI = [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }, { name: 'SOL', szDecimals: 2, maxLeverage: 20 }]
const HL = {
  clearinghouseState: EMPTY_STATE, spotClearinghouseState: { balances: [] }, allMids: { BTC: '1030', ETH: '104', SOL: '20' },
  frontendOpenOrders: [], userFunding: [], userFills: FILLS, userFillsByTime: FILLS, userNonFundingLedgerUpdates: [], subAccounts: [],
  extraAgents: [], allPerpMetas: [{ universe: UNI }], outcomeMeta: {}, perpDexs: [null],
  portfolio: ['day', 'week', 'month', 'allTime'].map(w => [w, { accountValueHistory: [], pnlHistory: [], vlm: '0' }]),
  webData2: { clearinghouseState: EMPTY_STATE, openOrders: [], agentAddress: null },
  meta: { universe: UNI }, spotMeta: { tokens: [], universe: [] },
  metaAndAssetCtxs: [{ universe: UNI }, UNI.map(() => ({ funding: '0', openInterest: '0', prevDayPx: '100', dayNtlVlm: '0', premium: '0', oraclePx: '100', markPx: '100', midPx: '100', impactPxs: ['100', '100'] }))],
}
const oracleAsks = []

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true })
try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
await ctx.route(HL_HOST, (route) => {
  let b = {}
  try { b = JSON.parse(route.request().postData() || '{}') } catch {}
  if (b.type === 'candleSnapshot') return route.fulfill({ status: 200, contentType: 'application/json', json: candles(b.req) })
  return route.fulfill({ status: 200, contentType: 'application/json', json: HL[b.type] ?? {} })
})
// The Oracle's log: ETH's entry had a +45 call (with the long); BTC's, none logged.
await ctx.route(/\/outlook-at\?/, (route) => {
  const q = new URL(route.request().url()).searchParams.get('q') ?? ''
  const asks = q.split(',').filter(Boolean)
  oracleAsks.push(...asks)
  return route.fulfill({ status: 200, contentType: 'application/json', json: { calls: asks.map(a => a.startsWith('ETH:') ? { t: T0 - H, score: 45, lean: 'up' } : null) } })
})
await ctx.route(/\/api\//, r => r.fulfill({ status: 503, contentType: 'application/json', json: { ok: false } }))
const p = await ctx.newPage()
const errs = []
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null
const shoot = (name) => SHOTS ? p.screenshot({ path: SHOTS + '/' + name + '.png' }) : null
p.on('pageerror', e => errs.push(e.message))
await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
await p.evaluate(() => { localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1') })
await p.reload({ waitUntil: 'domcontentloaded' })
await until('boot', () => p.evaluate(() => typeof window.__openJournal === 'function' && typeof window.loadDashboard === 'function'))
await p.evaluate((x) => { document.getElementById('walletInput').value = x; return window.loadDashboard() }, A)
await until('the account', () => p.evaluate((x) => String(localStorage.getItem('walletAddr') || '').toLowerCase() === x, A))
await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))

console.log('\n-- the list --')
ok('More has a Trade Journal button', await p.evaluate(() => [...document.querySelectorAll('#mobMoreDrawer button')].some(b => /Trade Journal/.test(b.textContent))))
await until('the fills', () => p.evaluate(() => document.querySelectorAll('#journalOverlay .jn-row').length > 0 || (window.__openJournal(), false)), 30000)
const rows = await p.evaluate(() => [...document.querySelectorAll('#journalOverlay .jn-row')].map(r => r.innerText.replace(/\s+/g, ' ')))
ok('two trades: the SOL one opened before the history is left out', rows.length === 2 && !rows.some(r => /SOL/.test(r)), rows)
ok('newest first: the BTC short, then the ETH long', /BTC/.test(rows[0]) && /SHORT/.test(rows[0]) && /ETH/.test(rows[1]) && /LONG/.test(rows[1]), rows)
ok('each with its result after fees', /−\$0\.40/.test(rows[0]) && /\+\$7\.90/.test(rows[1]), rows)
await until('the Oracle answers', () => p.evaluate(() => /🔮 with/.test(document.getElementById('journalOverlay').innerText)))
ok('the ETH row shows it was with the Oracle', /🔮 with/.test(await p.evaluate(() => document.querySelectorAll('#journalOverlay .jn-row')[1].innerText)))
ok('our server was asked for the call at each entry', oracleAsks.some(a => a === 'ETH:' + T0) && oracleAsks.some(a => a === 'BTC:' + (T0 + 5 * H)), oracleAsks)
const box = await p.evaluate(() => { const r = document.getElementById('journalOverlay').getBoundingClientRect(); return [r.width, r.height, document.getElementById('journalOverlay').scrollWidth] })
ok('full screen, no sideways scroll', box[0] === 430 && box[1] === 930 && box[2] <= 430, box)

console.log('\n-- one trade --')
await p.click('#journalOverlay .jn-row >> nth=0')
await until('the chart', () => p.evaluate(() => !!document.querySelector('#jnChart canvas')))
ok('the chart draws', await p.evaluate(() => !!document.querySelector('#jnChart canvas')))
await until('numbers', () => p.evaluate(() => /Best in your favour\s*\+/.test(document.getElementById('jnNums').innerText)))
const nums = await p.evaluate(() => document.getElementById('jnNums').innerText.replace(/\s+/g, ' '))
ok('entry → exit, largest size', /1,000\.00 → 1,030\.00/.test(nums) && /\$10/.test(nums), nums)
ok('how far it went for and against the short', /Worst against you −\d+\.\d\d% · −\$0\.\d\d/.test(nums) && /Best in your favour \+\d+\.\d\d% · \+\$0\.\d\d/.test(nums), nums)
ok('and that it was in profit and closed at a loss', /in profit, and closed at a loss/.test(nums), nums)
await shoot('jn-trade')
ok('the Oracle: not logged then, said so (not a neutral call)', /Not logged then/.test(await p.evaluate(() => document.getElementById('jnOracle').innerText)))
await p.click('[data-jn="tag"][data-v="revenge"]')
await p.fill('#jnNote', 'chased the bounce')
await p.click('[data-jn="back"]')
const saved = await p.evaluate((x) => JSON.parse(localStorage.getItem('hliq_journal_' + x) || '{}'), A)
const id = Object.keys(saved)[0]
ok('the tag and the note are kept for this wallet', id?.includes('|BTC|') && saved[id].tags?.includes('revenge') && saved[id].note === 'chased the bounce', saved)
ok('and the row shows the tag', /Revenge/.test(await p.evaluate(() => document.querySelectorAll('#journalOverlay .jn-row')[0].innerText)))
await p.click('#journalOverlay .jn-row >> nth=1')
await until('eth', () => p.evaluate(() => /\+45/.test(document.getElementById('jnOracle')?.innerText ?? '')))
ok('the ETH long: the Oracle\'s +45 call, with your trade', /\+45.*with your trade/.test(await p.evaluate(() => document.getElementById('jnOracle').innerText)))
await p.click('[data-jn="tag"][data-v="breakout"]')
await p.click('[data-jn="back"]')

console.log('\n-- the review --')
await p.click('[data-jn="view"][data-v="review"]')
await until('measured', () => p.evaluate(() => /of 2 trades were in profit/.test(document.getElementById('journalOverlay').innerText)))
const rv = await p.evaluate(() => document.getElementById('journalOverlay').innerText.replace(/\s+/g, ' '))
ok('totals for the week', /Trades 2/.test(rv) && /Won 50%/.test(rv), rv.slice(0, 300))
ok('the takeaway names the tag that made money and the one that lost', /Your Breakout trades made \$7\.90; your Revenge trades lost \$0\.40\./.test(rv), rv.slice(0, 500))
ok('split by the Oracle at entry, unknown kept apart', /With the Oracle 1 100%/.test(rv) && /Not logged then 1 0%/.test(rv), rv)
ok('green then red, counted', /1 of 2 trades were in profit at some point and closed at a loss/.test(rv), rv)
await shoot('jn-review')
await p.click('[data-jn="close"]')
ok('× closes it', await p.evaluate(() => getComputedStyle(document.getElementById('journalOverlay')).display === 'none'))
ok('no page errors', !errs.length, errs)

await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
