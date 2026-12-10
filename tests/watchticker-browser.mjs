// The desktop WATCH ticker, in the real app with a real mouse. "make the top watch draggable so
// the user can change the sort. let me scroll them also. make that the added ones via not
// hyperliquid also to have the same priority".
//
// What a source assertion cannot show: that a HOLD picks a card up and a plain drag scrolls the
// strip instead (both are mouse drags), that the wheel moves it, that a card put down does not
// also open its market while a plain click still does, and that an outside (TradingView) market
// can be dropped in front of a coin and stays there after a reload.
//
// Hermetic: Hyperliquid and our own API are stubbed, sockets closed.
// Run:  npm run test:browser        (expects a dev server; pass --port=NNNN)
import { chromium } from 'playwright'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const URL  = `http://localhost:${port}/app`
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i

let pass = 0, fail = 0
const t = (n, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}${ok ? '' : ` → ${JSON.stringify(got)} (wanted ${JSON.stringify(want)})`}`)
}
const waitFor = async (p, label, fn, arg, ms = 25000) => {
  const t0 = Date.now()
  for (;;) {
    try { if (await p.evaluate(fn, arg)) return true } catch {}
    if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false }
    await p.waitForTimeout(100)
  }
}

const MIDS = { BTC: '90000', ETH: '3000', SOL: '150', HYPE: '40', DOGE: '0.3', AVAX: '30', LINK: '20', SUI: '4', XRP: '2', ADA: '0.9' }
const UNIVERSE = Object.keys(MIDS).map(name => ({ name, szDecimals: 2, maxLeverage: 20 }))
const CTX = UNIVERSE.map(u => { const px = MIDS[u.name]; return { funding: '0', openInterest: '0', prevDayPx: px, dayNtlVlm: '0', premium: '0', oraclePx: px, markPx: px, midPx: px, impactPxs: [px, px] } })
const HL = { meta: { universe: UNIVERSE }, metaAndAssetCtxs: [{ universe: UNIVERSE }, CTX], perpDexs: [null], allMids: MIDS,
  spotMeta: { tokens: [], universe: [] }, spotMetaAndAssetCtxs: [{ tokens: [], universe: [] }, []] }
const COINS = Object.keys(MIDS)
const EXT = 'CAPITALCOM:US500'

const errs = []
const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } })
try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
await ctx.route('**/api/**', r => r.fulfill({ status: 503, body: 'offline in test' }))
await ctx.route('**/extquote**', r => r.fulfill({ status: 503, body: 'offline in test' }))
await ctx.route(HL_HOST, (route) => {
  let b = {}
  try { b = JSON.parse(route.request().postData() || '{}') } catch {}
  return route.fulfill({ status: 200, contentType: 'application/json', json: b.type in HL ? HL[b.type] : [] })
})
const p = await ctx.newPage()
p.on('pageerror', e => errs.push(e.message))

const boot = async () => {
  await waitFor(p, 'boot', () => !!window.__goPaper)
  await p.evaluate(() => window.__goPaper())
  await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
  await waitFor(p, 'the ticker', (n) => document.querySelectorAll('#watchTickerTrack .watch-ticker-item').length === n, COINS.length + 1)
  // Count what a click opens, instead of letting it navigate away.
  await p.evaluate(() => {
    window.__opened = []
    window.__watchOpenTrade = (c) => window.__opened.push(c)
    window.__tvOpenChart = (s) => window.__opened.push(s)
  })
}
await p.goto(URL, { waitUntil: 'domcontentloaded' })
await p.evaluate(({ coins, ext }) => {
  localStorage.clear()
  localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1')
  localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1')
  localStorage.setItem('hliq_watchlist', JSON.stringify(coins))
  localStorage.setItem('hliq_tv_watch', JSON.stringify([ext]))
}, { coins: COINS, ext: EXT })
await p.reload({ waitUntil: 'domcontentloaded' })
await boot()

const order = () => p.evaluate(() => [...document.querySelectorAll('#watchTickerTrack .watch-ticker-item')].map(n => n.dataset.wk))
const box = (key) => p.evaluate((k) => { const b = document.querySelector(`#watchTickerTrack .watch-ticker-item[data-wk="${k}"]`).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 } }, key)
const left = () => p.evaluate(() => document.getElementById('watchTickerTrack').scrollLeft)
const setLeft = (v) => p.evaluate((x) => { document.getElementById('watchTickerTrack').scrollLeft = x }, v)
const opened = () => p.evaluate(() => window.__opened.splice(0))
const glide = async (a, b, steps = 14) => { for (let i = 1; i <= steps; i++) { await p.mouse.move(a.x + (b.x - a.x) * i / steps, a.y + (b.y - a.y) * i / steps); await p.waitForTimeout(16) } }

console.log('\n-- one order, coins and outside markets together --')
t('a market added later starts at the end', await order(), [...COINS, EXT])
t('the strip overflows, so there is something to scroll', await p.evaluate(() => { const r = document.getElementById('watchTickerTrack'); return r.scrollWidth > r.clientWidth + 20 }), true)

console.log('\n-- scrolling: the wheel and a plain drag --')
await setLeft(0)
const tb = await p.evaluate(() => { const b = document.getElementById('watchTickerTrack').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 } })
await p.mouse.move(tb.x, tb.y)
await p.mouse.wheel(0, 300)
await waitFor(p, 'wheel scroll', () => document.getElementById('watchTickerTrack').scrollLeft > 50)
t('the wheel moves it sideways', (await left()) > 50, true)
await setLeft(0)
const a0 = await box('ETH')
await p.mouse.move(a0.x, a0.y); await p.mouse.down()
await glide(a0, { x: a0.x - 260, y: a0.y })
await p.mouse.up()
t('a drag without a hold scrolls it', (await left()) > 150, true)
t('and moves no card', await order(), [...COINS, EXT])
t('and opens nothing', await opened(), [])

console.log('\n-- hold, then drag: the outside market in front of BTC --')
await p.evaluate(() => { const r = document.getElementById('watchTickerTrack'); r.scrollLeft = r.scrollWidth })
await p.waitForTimeout(100)
const m = await box(EXT)
await p.mouse.move(m.x, m.y); await p.mouse.down()
await p.waitForTimeout(450)
t('held still, it is picked up', await p.evaluate(() => document.querySelector('#watchTickerTrack .wo-lifted')?.dataset.wk ?? null), EXT)
// Carried to the strip's left edge, where it scrolls itself back to BTC.
const edgeX = await p.evaluate(() => document.getElementById('watchTickerTrack').getBoundingClientRect().left + 8)
await glide(m, { x: edgeX, y: m.y }, 20)
await waitFor(p, 'the strip carried back to the start', () => document.getElementById('watchTickerTrack').scrollLeft < 2, null, 8000)
await p.mouse.move(edgeX - 1, m.y)
await p.waitForTimeout(100)
await p.mouse.up()
await p.waitForTimeout(150)
t('it sits first, ahead of every coin', (await order())[0], EXT)
t('put down, it opens nothing', await opened(), [])
t('the mixed order is saved', await p.evaluate(() => JSON.parse(localStorage.getItem('hliq_watch_order'))?.[0]), EXT)
t('the coin list keeps its own order', await p.evaluate(() => JSON.parse(localStorage.getItem('hliq_watchlist'))), COINS)

console.log('\n-- a click still opens --')
// Past the 0.4 s after a drop in which a click is swallowed (watchorder.js: a card put down must
// not also open its market).
await p.waitForTimeout(500)
await setLeft(0)
const c = await box('SOL')
await p.mouse.click(c.x, c.y)
t('a plain click opens that market', await opened(), ['SOL'])

console.log('\n-- arrange mode: double-click, then drag with no hold --')
// "make the dragging more easier, maybe to activate it double click".
await p.waitForTimeout(500)
await setLeft(0)
const armed = () => p.evaluate(() => document.getElementById('watchTickerTrack').classList.contains('wo-armed'))
const e0 = await box('ETH')
await p.mouse.dblclick(e0.x, e0.y)
t('a double-click arms the strip', await armed(), true)
await opened()     // the double-click's first click opened ETH; that is allowed
const before = await order()
const e1 = await box('ETH'), s1 = await box('SOL')
await p.mouse.move(e1.x, e1.y); await p.mouse.down()
await glide(e1, { x: s1.x + 30, y: s1.y })       // no hold: armed, a press carries at once
await p.mouse.up()
const want = before.filter(k => k !== 'ETH'); want.splice(want.indexOf('SOL') + 1, 0, 'ETH')
t('a plain drag moves the card', await order(), want)
t('still armed after the move', await armed(), true)
await p.waitForTimeout(500)
const h = await box('HYPE')
await p.mouse.click(h.x, h.y)
t('armed, a click opens nothing', await opened(), [])
t('nor moves anything', await order(), want)
await p.keyboard.press('Escape')
t('Escape ends it', await armed(), false)
await p.mouse.dblclick(h.x, h.y)
t('armed again', await armed(), true)
await p.mouse.click(500, 600)
t('a click outside the strip ends it', await armed(), false)
await opened()
const orderAfterArrange = await order()

console.log('\n-- after a reload --')
await p.reload({ waitUntil: 'domcontentloaded' })
await boot()
t('the market is still first', (await order())[0], EXT)
t('and the arranged order is the one that came back', await order(), orderAfterArrange)

t('no page errors', errs, [])
await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
