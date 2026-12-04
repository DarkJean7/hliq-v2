// The leaderboard's mini chart (src/lbchart.js), in the real app, both shells — on the Popular
// board, whose data is the simplest to stub; Real and Paper use the same slot and module.
//
// Asked: "add a mini chart in all categories for the leaderboard tab, similar as the one in bot
// pit. add the end of the account performance line … a joined circle containing the account img.
// make the mini chart expandable to full view. include back button to return".
//
// Hermetic: /lb-known, /lb-series and Hyperliquid are stubbed. One account has a photo (/pfp),
// the rest 404, so both the picture and the letter avatar under it are exercised.
// Run:  npm run test:browser        (expects a dev server; pass --port=NNNN)
import { chromium } from 'playwright'
import { KNOWN } from '../src/lbknown.js'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i
let pass = 0, fail = 0
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log('  ' + (c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' → ' + JSON.stringify(x).slice(0, 300))) }
const waitFor = async (p, label, fn, arg, ms = 25000) => {
  const t0 = Date.now()
  for (;;) {
    try { if (await p.evaluate(fn, arg)) return true } catch {}
    if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false }
    await p.waitForTimeout(150)
  }
}

const N = Math.min(6, KNOWN.length)
const ACCTS = KNOWN.slice(0, N)
const ROWS = Object.fromEntries(ACCTS.map((k, i) => [k.addr, { addr: k.addr, accountValue: 1e6 * (i + 2), netPnl: 1e5 * (N - i), unrealizedPnl: 0, realizedPnl: 1e5 * (N - i), periods: {}, totalVolume: 1e9, positions: [], openOrders: [], outcomes: [] }]))
const now = Date.now(), DAY = 864e5
const line = (slope) => Array.from({ length: 30 }, (_, d) => [now - (29 - d) * DAY, +(slope * d).toFixed(2)])
const SERIES = Object.fromEntries(ACCTS.map((k, i) => [k.addr.toLowerCase(), { month: line((i - 2) * 0.4), allTime: line((i - 2) * 2) }]))
const MIDS = { BTC: '90000', HYPE: '40' }
const UNIVERSE = Object.keys(MIDS).map(name => ({ name, szDecimals: 2, maxLeverage: 20 }))
const HL = { meta: { universe: UNIVERSE }, metaAndAssetCtxs: [{ universe: UNIVERSE }, UNIVERSE.map(u => ({ funding: '0', openInterest: '0', prevDayPx: MIDS[u.name], dayNtlVlm: '0', premium: '0', oraclePx: MIDS[u.name], markPx: MIDS[u.name], midPx: MIDS[u.name], impactPxs: [MIDS[u.name], MIDS[u.name]] }))], perpDexs: [null], allMids: MIDS, spotMeta: { tokens: [], universe: [] } }
// A 1×1 PNG for the one account with a photo.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const browser = await chromium.launch()
for (const [label, opts] of [['mobile', { viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true }], ['desktop', { viewport: { width: 1500, height: 950 } }]]) {
  console.log('\n-- ' + label + ' --')
  const ctx = await browser.newContext(opts)
  try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
  const seriesAsked = []
  await ctx.route('**/api/**', r => r.fulfill({ status: 503, body: 'offline in test' }))
  await ctx.route('**/lb-known', r => r.fulfill({ status: 200, contentType: 'application/json', json: { at: now, rows: ROWS } }))
  await ctx.route(/\/lb-series\?/, r => { const b = new URL(r.request().url()).searchParams.get('board'); seriesAsked.push(b); return r.fulfill({ status: 200, contentType: 'application/json', json: b === 'popular' ? { at: now, series: SERIES } : { at: now, series: {} } }) })
  await ctx.route(/\/pfp\/0x/, r => r.request().url().toLowerCase().endsWith(ACCTS[0].addr.toLowerCase()) ? r.fulfill({ status: 200, contentType: 'image/png', body: PNG }) : r.fulfill({ status: 404, body: '' }))
  await ctx.route(HL_HOST, (route) => {
    let b = {}
    try { b = JSON.parse(route.request().postData() || '{}') } catch {}
    return route.fulfill({ status: 200, contentType: 'application/json', json: b.type in HL ? HL[b.type] : [] })
  })
  const p = await ctx.newPage()
  const errs = []
  p.on('pageerror', e => errs.push(e.message))
  await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
  await p.evaluate(() => {
    localStorage.clear()
    localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1')
  })
  await p.reload({ waitUntil: 'domcontentloaded' })
  await waitFor(p, 'boot', () => !!window.__goPaper)
  await p.evaluate(() => window.__goPaper())
  await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
  if (label === 'mobile') {
    await p.evaluate(() => { window.__mobMoreTab('leaderboard') })
    await waitFor(p, 'the board', () => typeof window._mobVLbMode === 'function')
    await p.evaluate(() => window._mobVLbMode('popular'))
  } else {
    await waitFor(p, 'the dashboard', () => document.getElementById('dashboard')?.classList.contains('active'))
    await p.evaluate(() => window.switchTab('leaderboard'))
    await waitFor(p, 'the mode bar', () => /Popular/.test(document.getElementById('leaderboardRoot')?.textContent ?? ''))
    await p.evaluate(() => window.__lbDeskMode('popular'))
  }
  const S = '.lbc-slot[data-lbc="popular"]'
  await waitFor(p, 'the chart', (s) => document.querySelectorAll(`${s} path.lbc-line`).length > 0, S)
  // A photo that 404s is removed, so its letters show rather than a broken-image icon.
  await waitFor(p, 'the failed photos to go', (s) => document.querySelectorAll(`${s} g.lbc-av image`).length === 1, S, 8000)
  const c = await p.evaluate((s) => {
    const el = document.querySelector(s), rows = document.querySelector('.lb-table tr.lb-row, .mob-v-row, [id^="lb-"]')
    return { lines: el.querySelectorAll('path.lbc-line').length, avatars: el.querySelectorAll('g.lbc-av').length, joins: el.querySelectorAll('g.lbc-av .lbc-join').length,
      photos: [...el.querySelectorAll('g.lbc-av image')].length, letters: [...el.querySelectorAll('g.lbc-av')].every(g => g.querySelector('text')?.textContent === g.dataset.lbcFocus.slice(2, 4).toUpperCase()),
      above: !!rows && !!(el.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING), legend: el.querySelectorAll('.lbc-leg').length,
      fits: el.querySelector('svg').getBoundingClientRect().right <= innerWidth + 1 }
  }, S)
  ok(`${label}: one line per account, above the board`, c.lines === N && c.above && c.fits, c)
  ok(`${label}: each line ends in its account's circle, joined to it`, c.avatars === N && c.joins === N, c)
  ok(`${label}: the picture where there is one, the board's initials elsewhere`, c.photos === 1 && c.letters, c)
  ok(`${label}: a legend names each`, c.legend === N, c)
  // The circles never sit on top of each other.
  const overlap = await p.evaluate((s) => {
    const rs = [...document.querySelectorAll(`${s} g.lbc-av circle[r]:not([r="2.6"])`)].filter((_, i) => i % 2 === 0).map(c => c.getBoundingClientRect())
    return rs.some((a, i) => rs.some((b, j) => j > i && Math.hypot(a.x - b.x, a.y - b.y) < a.width * 0.9))
  }, S)
  ok(`${label}: no circle covers another`, !overlap)

  // Pick one: its line on top, the rest faded.
  const k0 = ACCTS[2].addr.toLowerCase()
  await p.click(`${S} .lbc-leg[data-lbc-focus="${k0}"]`)
  ok(`${label}: pressing a name picks that account`, await p.evaluate(([s, k]) => document.querySelector(`${s} .lbc`)?.classList.contains('has-focus') && document.querySelector(`${s} path.lbc-line.on`) != null && document.querySelector(`${s} .lbc-leg.on`)?.dataset.lbcFocus === k, [S, k0]))
  await p.click(`${S} .lbc-leg[data-lbc-focus="${k0}"]`)

  // 30D / All. Straight test lines rescale to the same path, so compare the axis labels.
  const before = await p.evaluate((s) => [...document.querySelectorAll(`${s} .lbc-ax`)].map(t => t.textContent).join('|'), S)
  await p.click(`${S} [data-lbc-win="allTime"]`)
  await waitFor(p, 'the All window', (s) => document.querySelector(`${s} [data-lbc-win="allTime"]`)?.classList.contains('on'), S)
  ok(`${label}: 30D / All switches the window`, await p.evaluate(([s, b]) => [...document.querySelectorAll(`${s} .lbc-ax`)].map(t => t.textContent).join('|') !== b, [S, before]))
  await p.click(`${S} [data-lbc-win="month"]`)

  // Expand, and Back.
  await p.click(`${S} [data-lbc-open]`)
  await waitFor(p, 'full screen', () => !!document.querySelector('.lbc-full svg'))
  const f = await p.evaluate((s) => {
    const ov = document.querySelector('.lbc-full'), r = ov.getBoundingClientRect(), svg = ov.querySelector('svg').getBoundingClientRect()
    const small = document.querySelector(`${s} svg`).getBoundingClientRect()
    return { cover: Math.round(r.width) === innerWidth && Math.round(r.height) === innerHeight, taller: svg.height > small.height * 1.5, fits: svg.bottom <= innerHeight + 1 && svg.right <= innerWidth + 1,
      back: /Back/.test(ov.querySelector('[data-lbc-close]')?.textContent ?? ''), onTop: ov.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2)), avatars: ov.querySelectorAll('g.lbc-av').length }
  }, S)
  ok(`${label}: expanded, it covers the screen, taller, fits, on top, with its avatars`, f, { cover: true, taller: true, fits: true, back: true, onTop: true, avatars: N })
  if (process.argv.includes('--shot')) await p.screenshot({ path: `lbchart-${label}-full.png` })
  await p.click('.lbc-full [data-lbc-close]')
  ok(`${label}: ← Back returns to the board`, await p.evaluate((s) => !document.querySelector('.lbc-full') && !!document.querySelector(`${s} svg`), S))
  await p.click(`${S} [data-lbc-open]`)
  await waitFor(p, 'full screen again', () => !!document.querySelector('.lbc-full'))
  await p.keyboard.press('Escape')
  ok(`${label}: so does Escape`, await p.evaluate(() => !document.querySelector('.lbc-full')))
  ok(`${label}: only the board on screen is asked for`, seriesAsked.every(b => b === 'popular' || b === 'real'), seriesAsked)
  ok(`${label}: no page errors`, !errs.length, errs)
  if (process.argv.includes('--shot')) await p.screenshot({ path: `lbchart-${label}.png` })
  await ctx.close()
}
await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
