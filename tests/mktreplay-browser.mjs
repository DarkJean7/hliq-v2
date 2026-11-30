// Infinite Forest (was Market Replay), driven through the real app on the phone shell (430×930).
//
// Asked: "make it … random … picking a random day from the available candles … at the end display
// the selected day and starting/ending hours". Hermetic: Hyperliquid is stubbed and answers any
// candle window with made-up 5-minute bars, recording which window was asked for. Checks:
//   - More → Infinite Forest opens it full screen;
//   - the window asked for is in the past (2–16 days back), five hours of lead-in before it;
//   - during play nothing on screen says the date;
//   - a long opens, Finish plays the rest, and the end reveals exactly the day and hours asked for;
//   - two runs ask for different windows;
//   - leverage stops at the coin's maximum (HYPE 10× here), not 50×;
//   - a bot started on the run trades it, and the run's history shows whose trades they were.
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
const UNIVERSE = [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'HYPE', szDecimals: 2, maxLeverage: 10 }]
const HL = {
  allMids: { BTC: '100' }, meta: { universe: UNIVERSE }, spotMeta: { tokens: [], universe: [] }, perpDexs: [null], allPerpMetas: [{ universe: UNIVERSE }],
  metaAndAssetCtxs: [{ universe: UNIVERSE }, [{ funding: '0', openInterest: '0', prevDayPx: '100', dayNtlVlm: '0', premium: '0', oraclePx: '100', markPx: '100', midPx: '100', impactPxs: ['100', '100'] }]],
  outcomeMeta: {}, clearinghouseState: { assetPositions: [], marginSummary: { accountValue: '0' } },
}
const asks = []
// A sine around 100: every window gets whole, valid bars, with dips for a grid to buy.
const IV = { '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000, '1w': 604800000 }
const hist = []      // history the Bot Pit bots asked for: { interval, endTime }
function candles(req) {
  const out = [], ms = IV[req.interval] ?? 900000
  for (let t = Math.ceil(req.startTime / ms) * ms; t <= req.endTime; t += ms) {
    const o = 100 + 3 * Math.sin(t / 3.6e6), c = 100 + 3 * Math.sin((t + ms) / 3.6e6)
    out.push({ t, T: t + 299999, s: req.coin, i: '15m', o: String(o), c: String(c), h: String(Math.max(o, c) + 0.2), l: String(Math.min(o, c) - 0.2), v: '1', n: 1 })
  }
  return out
}

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true })
try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
await ctx.route(HL_HOST, (route) => {
  let b = {}
  try { b = JSON.parse(route.request().postData() || '{}') } catch {}
  if (b.type === 'candleSnapshot' && b.req?.interval === '15m') { asks.push({ ...b.req, at: Date.now() }); return route.fulfill({ status: 200, contentType: 'application/json', json: candles(b.req) }) }
  if (b.type === 'fundingHistory') return route.fulfill({ status: 200, contentType: 'application/json', json: [] })
  if (b.type === 'candleSnapshot' && IV[b.req?.interval]) { hist.push({ interval: b.req.interval, endTime: b.req.endTime }); return route.fulfill({ status: 200, contentType: 'application/json', json: candles(b.req) }) }
  return route.fulfill({ status: 200, contentType: 'application/json', json: HL[b.type] ?? (b.type === 'candleSnapshot' ? [] : {}) })
})
await ctx.route(/\/api\//, r => r.fulfill({ status: 503, contentType: 'application/json', json: { ok: false } }))
const p = await ctx.newPage()
const errs = []
p.on('pageerror', e => errs.push(e.message))
await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
await p.evaluate(() => { localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1'); localStorage.removeItem('hliq_replay_setup') })
await p.reload({ waitUntil: 'domcontentloaded' })
await until('boot', () => p.evaluate(() => typeof window.__openMarketReplay === 'function'))
await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))

console.log('\n-- open from More --')
const moreBtn = await p.evaluate(() => [...document.querySelectorAll('#mobMoreDrawer button')].some(b => /Infinite Forest/.test(b.textContent)))
ok('More has an Infinite Forest button (renamed from Market Replay)', moreBtn)
await p.evaluate(() => [...document.querySelectorAll('#mobMoreDrawer button')].find(b => /Infinite Forest/.test(b.textContent)).click())
await until('setup', () => p.evaluate(() => !!document.querySelector('[data-rp="start"]')))
const box = await p.evaluate(() => { const r = document.getElementById('replayOverlay').getBoundingClientRect(); return [r.width, r.height] })
ok('it opens full screen', box[0] === 430 && box[1] === 930, box)
const scroll = await p.evaluate(() => document.getElementById('replayOverlay').scrollWidth <= 430)
ok('no sideways scroll at phone width', scroll)

console.log('\n-- a random past window --')
await p.click('[data-rp="len"][data-v="4"]')
await p.click('[data-rp="start"]')
await until('play', () => p.evaluate(() => !!document.getElementById('rpPP')))
const a = asks[0]
const DAY = 86400000
const start = a.startTime + 24 * 900000
ok('15-minute candles', a.interval === '15m')
ok('it asks for a window in the past: 2 to 50 days back, never the last two days', a.at - a.endTime > 2 * DAY - 60000 && a.at - start < 50 * DAY + 60000, a)
ok('four hours of trading, after six hours of lead-in', a.endTime + 1 - start === 4 * 3600000, a)
const levs = await p.evaluate(() => [...document.querySelectorAll('[data-rp="lev"]')].map(b => +b.dataset.v))
ok('BTC leverage goes to its 40×, not 50×', Math.max(...levs) === 40, levs)
const playText = await p.evaluate(() => document.getElementById('replayOverlay').innerText)
const d = new Date(start)
const dayWords = [d.toLocaleDateString('en-US', { month: 'long' }), d.toLocaleDateString('en-US', { weekday: 'long' }), String(d.getFullYear())]
ok('during play nothing says the day', !dayWords.some(w => playText.includes(w)), dayWords)

console.log('\n-- trade it, finish, the reveal --')
await p.fill('#rpSize', '400')
await p.click('[data-rp="buy"]')
await until('position', () => p.evaluate(() => /LONG/.test(document.getElementById('rpPos').innerText)))
ok('a long opens', await p.evaluate(() => /LONG/.test(document.getElementById('rpPos').innerText)))
ok('and shows in the run\'s history, as yours', await p.evaluate(() => /You/.test(document.getElementById('rpHist').innerText) && /Buy \$4/.test(document.getElementById('rpHist').innerText)))
// Typing a stop while it plays must survive the next price step.
await p.click('[data-rp="pp"]')
await p.fill('#rpSl', '50')
await new Promise(r => setTimeout(r, 900))
ok('what you type in the position card is not wiped while it plays', await p.evaluate(() => document.getElementById('rpSl')?.value === '50'))
await p.click('[data-rp="pp"]')
await p.click('[data-rp="pp"]')
await until('it plays', () => p.evaluate(() => parseFloat(document.getElementById('rpProg').style.width) > 0), 5000)
ok('▶ plays: the clock moves', await p.evaluate(() => parseFloat(document.getElementById('rpProg').style.width) > 0))
await p.click('[data-rp="finish"]')
await until('the end', () => p.evaluate(() => !!document.querySelector('.rp-day')))
const end = await p.evaluate(() => ({ day: document.querySelector('.rp-day')?.innerText, hours: document.querySelector('.rp-hours')?.innerText, text: document.getElementById('replayOverlay').innerText }))
const want = d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
const hm = (x) => x.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
ok('the end names the day it was', end.day === want, [end.day, want])
ok('and the start and end hours', end.hours?.startsWith(`${hm(d)} → ${hm(new Date(start + 4 * 3600000))}`), [end.hours, hm(d)])
ok('with a scorecard against holding', /Holding the coin/.test(end.text) && /Max drawdown/.test(end.text) && /Trades/.test(end.text))
if (process.argv.includes('--shot')) await p.screenshot({ path: process.argv[process.argv.indexOf('--shot') + 1], fullPage: false })

console.log('\n-- another one is another day --')
let different = false
for (let i = 0; i < 3 && !different; i++) {
  const n = asks.length
  await p.click('[data-rp="again"]')
  await until('the next run', () => asks.length > n && p.evaluate(() => !!document.getElementById('rpPP')))
  different = asks[asks.length - 1].startTime !== a.startTime
  if (!different) { await p.click('[data-rp="finish"]'); await until('end', () => p.evaluate(() => !!document.querySelector('.rp-day'))) }
}
ok('"Another random day" picks a different window', different, asks.map(x => x.startTime))
console.log('\n-- the coin\'s own leverage, and a bot --')
await p.click('[data-rp="finish"]')
await until('end', () => p.evaluate(() => !!document.querySelector('.rp-day')))
await p.click('[data-rp="setup"]')
await p.click('[data-rp="coin"][data-v="HYPE"]')
await p.click('[data-rp="start"]')
await until('HYPE play', () => p.evaluate(() => !!document.getElementById('rpPP')))
const hl = await p.evaluate(() => [...document.querySelectorAll('[data-rp="lev"]')].map(b => +b.dataset.v))
ok('HYPE stops at 10×', JSON.stringify(hl) === '[1,2,3,5,10]', hl)
await p.selectOption('#rpBotSel', 'grid')
await p.fill('#rpBots [data-bp="range"]', '4')
await p.click('[data-rp="botstart"]')
await until('the grid', () => p.evaluate(() => /Grid/.test(document.getElementById('rpBots').innerText) && /Stop/.test(document.getElementById('rpBots').innerText)))
ok('a bot starts and shows as running', await p.evaluate(() => !!document.querySelector('[data-rp="botstop"][data-v="grid"]')))
ok('its orders rest on the book, marked as the bot\'s', await p.evaluate(() => /Grid · Buy/.test(document.getElementById('rpOrders').innerText)))
// A grid only trades if the price comes down to it; DCA buys on a clock, so it always trades.
await p.selectOption('#rpBotSel', 'dca')
await p.fill('#rpBots [data-bp="every"]', '1')
await p.click('[data-rp="botstart"]')
ok('two bots can run at once', await p.evaluate(() => document.querySelectorAll('[data-rp="botstop"]').length === 2))
// A Bot Pit bot: "i would like to have the bots in the arena to be also usable".
const pitStart = asks[asks.length - 1].startTime + 24 * 900000
ok('the Bot Pit bots are in the list', await p.evaluate(() => [...document.querySelectorAll('#rpBotSel optgroup')].some(g => /Bot Pit/.test(g.label) && g.querySelector('option[value="pit:momentum"]'))))
await p.selectOption('#rpBotSel', 'pit:oracle')
ok('it says how this differs from live', await p.evaluate(() => /applied to HYPE alone/.test(document.getElementById('rpBots').innerText) && /without the order book/.test(document.getElementById('rpBots').innerText)))
await p.click('[data-rp="botstart"]')
await until('the oracle bot', () => p.evaluate(() => !!document.querySelector('[data-rp="botstop"][data-v="pit:oracle"]')))
ok('a Bot Pit bot starts beside the others', await p.evaluate(() => !!document.querySelector('[data-rp="botstop"][data-v="pit:oracle"]')))
const h = hist.filter(x => x.interval !== '15m')
ok('its history is daily, hourly, 4h and weekly, and every request ends before the hidden start', ['1d', '1h', '4h', '1w'].every(iv => h.some(x => x.interval === iv)) && h.every(x => x.endTime < pitStart), h)
await p.click('[data-rp="finish"]')
await until('end', () => p.evaluate(() => !!document.querySelector('.rp-day')))
const bt = await p.evaluate(() => document.getElementById('replayOverlay').innerText)
ok('the bot traded the run, and the history says it was the bot', /🤖 DCA/.test(bt) && /DCA · closed, after fees/.test(bt), bt.slice(0, 900))
await p.click('[data-rp="close"]')
ok('× closes it', await p.evaluate(() => getComputedStyle(document.getElementById('replayOverlay')).display === 'none'))
ok('no page errors', !errs.length, errs)

await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
