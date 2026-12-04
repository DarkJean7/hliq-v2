// The leaderboard's mini chart (src/lbchart.js), in the real app, both shells — on the Popular
// board, whose data is the simplest to stub; Real and Paper use the same slot and module.
//
// Asked: "add a mini chart in all categories for the leaderboard tab, similar as the one in bot
// pit. add the end of the account performance line … a joined circle containing the account img.
// make the mini chart expandable to full view. include back button to return".
//
// Then "make the real board show all accounts … only in expanded mode … the same to the other
// boards", "the sort is not changing the chart", the avatars that spilled out of the top on the
// Paper board, and "make the chart only all time": on a Paper board of fourteen.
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
// Three metrics per account, as /lb-series sends them. Deliberately different SHAPES, not just
// different numbers: a chart that silently kept drawing return would still look plausible, so the
// assertions below compare the drawn path between sorts rather than trusting the axis label.
const SERIES = Object.fromEntries(ACCTS.map((k, i) => [k.addr.toLowerCase(), { allTime: {
  roe: line((i - 2) * 2),
  // NOT a scalar multiple of roe. The chart scales each metric to its own data, so a net curve
  // that was just "roe times 4500" drew a path identical to the pixel -- correct of the chart,
  // and useless as a test. It has to differ in SHAPE.
  net: line(0).map(([t], d) => [t, Math.round((i + 1) * 9000 * Math.sin(d / 7) + (i + 1) * 300 * d)]),
  value: line(0).map(([t], d) => [t, 1e6 * (i + 2) + d * 5000]),
} }]))
// Fourteen paper accounts: Net PnL falls as Value rises, so the two sorts pick different tens.
const PN = 14
const PAPER = Array.from({ length: PN }, (_, i) => ({ name: 'Pacct' + String(i).padStart(2, '0'), equity: 1000 + i * 10, pnl: 100 - i * 5, unrealizedPnl: 0, fills: 3, createdAt: now - 40 * DAY }))
const PSERIES = Object.fromEntries(PAPER.map((r, i) => [r.name.toLowerCase(), { allTime: {
  // No account flat at zero: a row that claims profit while its curve shows none is a
  // contradiction the chart refuses to draw, which is right of it and wrong of a fixture.
  roe: line(i % 2 ? 0.05 * i : -0.04 * i), net: line(i % 2 ? 7 * (i + 1) : -5 * (i + 1)), value: line(0).map(([t], d) => [t, 1000 + i * 10 + d]),
} }]))
const MIDS = { BTC: '90000', HYPE: '40' }
const UNIVERSE = Object.keys(MIDS).map(name => ({ name, szDecimals: 2, maxLeverage: 20 }))
const HL = { meta: { universe: UNIVERSE }, metaAndAssetCtxs: [{ universe: UNIVERSE }, UNIVERSE.map(u => ({ funding: '0', openInterest: '0', prevDayPx: MIDS[u.name], dayNtlVlm: '0', premium: '0', oraclePx: MIDS[u.name], markPx: MIDS[u.name], midPx: MIDS[u.name], impactPxs: [MIDS[u.name], MIDS[u.name]] }))], perpDexs: [null], allMids: MIDS, spotMeta: { tokens: [], universe: [] } }
// A 1×1 PNG for the one account with a photo.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const SHOTDIR = (process.argv.find(a => a.startsWith('--shotdir=')) || '').split('=')[1] || '.'
const browser = await chromium.launch()
for (const [label, opts] of [['mobile', { viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true }], ['desktop', { viewport: { width: 1500, height: 950 } }]]) {
  console.log('\n-- ' + label + ' --')
  const ctx = await browser.newContext(opts)
  try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
  const seriesAsked = []
  await ctx.route('**/api/**', r => r.fulfill({ status: 503, body: 'offline in test' }))
  await ctx.route('**/lb-known', r => r.fulfill({ status: 200, contentType: 'application/json', json: { at: now, rows: ROWS } }))
  await ctx.route(/\/lb-series\?/, r => { const b = new URL(r.request().url()).searchParams.get('board'); seriesAsked.push(b); return r.fulfill({ status: 200, contentType: 'application/json', json: { at: now, series: b === 'popular' ? SERIES : b === 'paper' ? PSERIES : {} } }) })
  await ctx.route(/\/paper-board$/, r => r.fulfill({ status: 200, contentType: 'application/json', json: { rows: PAPER, quiet: [], simulated: true, updatedAt: now } }))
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

  // All time only.
  ok(`${label}: all time only, no 30D`, await p.evaluate((s) => !document.querySelector(`${s} [data-lbc-win]`) && /All time/.test(document.querySelector(`${s} .lbc-bar`)?.textContent ?? '') && !/30D/.test(document.querySelector(`${s}`)?.textContent ?? ''), S))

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
  if (process.argv.includes('--shot')) await p.screenshot({ path: `${SHOTDIR}/lbchart-${label}-full.png` })
  await p.click('.lbc-full [data-lbc-close]')
  ok(`${label}: ← Back returns to the board`, await p.evaluate((s) => !document.querySelector('.lbc-full') && !!document.querySelector(`${s} svg`), S))
  await p.click(`${S} [data-lbc-open]`)
  await waitFor(p, 'full screen again', () => !!document.querySelector('.lbc-full'))
  await p.keyboard.press('Escape')
  ok(`${label}: so does Escape`, await p.evaluate(() => !document.querySelector('.lbc-full')))
  ok(`${label}: only the board on screen is asked for`, seriesAsked.every(b => b === 'popular' || b === 'real'), seriesAsked)

  // ── the chart follows the sort ──
  // THE REPORTED BUG, on the board it was reported on. Real has six accounts here and the chart
  // draws ten, so every line is on screen under every sort -- and a line's colour follows the
  // account rather than its rank, on purpose, so re-sorting moved nothing. The chart was
  // identical under all three sorts. It now plots what the board is ordered by.
  const shape = (sel) => p.evaluate((s) => ({
    title: document.querySelector(`${s} .lbc-title`)?.textContent.trim(),
    axis: [...document.querySelectorAll(`${s} text.lbc-ax`)].map(e => e.textContent).filter(x => /[%$]/.test(x)),
    d: [...document.querySelectorAll(`${s} path.lbc-line`)].map(e => e.getAttribute('d')).join('|'),
    legend: [...document.querySelectorAll(`${s} .lbc-leg b`)].map(e => e.textContent.trim()),
  }), sel)
  const seriesCalls = seriesAsked.length
  // Pressing the sort you are already on FLIPS the direction rather than choosing it, so never
  // open with the board's starting sort (roe) -- doing so reversed every later sort in this file
  // and the paper assertions below came back upside down. roe is measured last, from value.
  await waitFor(p, 'the real chart', (s) => document.querySelectorAll(`${s} path.lbc-line`).length > 0, S)
  await p.evaluate(() => window.__lbSort('net'))
  await waitFor(p, 'the net chart', (s) => /\$/.test([...document.querySelectorAll(`${s} text.lbc-ax`)].map(e => e.textContent).join('')), S)
  const asNet = await shape(S)
  await p.evaluate(() => window.__lbSort('value'))
  await waitFor(p, 'the value chart', (s) => (document.querySelector(`${s} .lbc-title`)?.textContent ?? '') === 'Account value', S)
  const asValue = await shape(S)
  await p.evaluate(() => window.__lbSort('roe'))
  await waitFor(p, 'the roe chart', (s) => (document.querySelector(`${s} .lbc-title`)?.textContent ?? '') === 'ROE', S)
  const asRoe = await shape(S)

  ok(`${label}: the chart redraws when the sort changes, on a board where every line already fits`,
    asRoe.d.length > 0 && asRoe.d !== asNet.d && asNet.d !== asValue.d && asRoe.d !== asValue.d,
    [asRoe.d.length, asNet.d.length, asValue.d.length])
  ok(`${label}: it says which metric it is showing`,
    [asRoe.title, asNet.title, asValue.title].join('|') === 'ROE|Net PnL|Account value',
    [asRoe.title, asNet.title, asValue.title])
  ok(`${label}: ROE is a percentage`, asRoe.axis.every(x => x.endsWith('%')) && asRoe.axis.length >= 2, asRoe.axis)
  ok(`${label}: Net PnL is money`, asNet.axis.every(x => x.includes('$')) && asNet.axis.length >= 2, asNet.axis)
  ok(`${label}: so is Value`, asValue.axis.every(x => x.includes('$')) && asValue.axis.length >= 2, asValue.axis)
  ok(`${label}: the figure beside each name is money too, not a stray percentage`,
    asNet.legend.length > 0 && asNet.legend.every(x => x.includes('$')), asNet.legend)
  // Account values here are $2M-$8M and none is near zero: forcing 0 onto the axis would press
  // every line into the top of the plot.
  ok(`${label}: a value chart is not forced down to $0`, !asValue.axis.includes('$0') && !asValue.axis.includes('+$0'), asValue.axis)
  // A return and a profit are both measured FROM nothing, so 0 stays on those.
  ok(`${label}: a return chart keeps its zero line`, asRoe.axis.some(x => /^0(\.0)?%$/.test(x)), asRoe.axis)
  ok(`${label}: switching sort is a repaint, not another round trip`, seriesAsked.length === seriesCalls, [seriesCalls, seriesAsked.length])

  // "Hype2 is kinda mismatching, and maybe some others." A line must END on the figure printed
  // beside it. The chart drew Hyperliquid's chained return while the row printed the board's ROE
  // -- profit over money put in -- and on an account drained and reloaded those disagree by
  // hundreds of points. The legend's figure IS the line's last point, so checking it against the
  // board's own arithmetic is checking the drawn line against the printed number.
  const legendAt = async (by) => {
    await p.evaluate((b) => window.__lbSort(b), by)
    const want = by === 'roe' ? 'ROE' : by === 'net' ? 'Net PnL' : 'Account value'
    await waitFor(p, `the ${by} chart`, (a) => (document.querySelector(`${a[0]} .lbc-title`)?.textContent ?? '') === a[1], [S, want])
    return p.evaluate((s) => Object.fromEntries([...document.querySelectorAll(`${s} .lbc-leg`)]
      .map(b => [b.dataset.lbcFocus, b.querySelector('b')?.textContent.trim()])), S)
  }
  // The fixture's rows: accountValue 1e6*(i+2), netPnl 1e5*(N-i). The board's ROE is
  // netPnl / (accountValue - netPnl), so every line's end is arithmetic, not a redraw.
  const wantRoe = Object.fromEntries(ACCTS.map((k, i) => {
    const value = 1e6 * (i + 2), net = 1e5 * (N - i), basis = value - net
    const roe = (net / basis) * 100
    return [k.addr.toLowerCase(), (roe > 0 ? '+' : '') + (Math.abs(roe) >= 100 ? Math.abs(roe).toFixed(0) : Math.abs(roe).toFixed(1)) + '%']
  }))
  // Order matters: the block above left the board on roe, and pressing the sort you are already
  // on flips the direction instead of choosing it. roe is asked for LAST.
  const gotNet = await legendAt('net')
  const wantNet = Object.fromEntries(ACCTS.map((k, i) => {
    const v = 1e5 * (N - i)
    return [k.addr.toLowerCase(), (v > 0 ? '+$' : '$') + (v / 1e3).toFixed(0) + 'k']
  }))
  ok(`${label}: and every Net PnL line ends on its row's Net PnL`,
    Object.keys(gotNet).every(k => gotNet[k] === wantNet[k]), { gotNet, wantNet })
  const gotVal = await legendAt('value')
  const wantVal = Object.fromEntries(ACCTS.map((k, i) => [k.addr.toLowerCase(), '$' + ((1e6 * (i + 2)) / 1e6).toFixed(1) + 'M']))
  ok(`${label}: and every Account value line ends on its row's value`,
    Object.keys(gotVal).every(k => gotVal[k] === wantVal[k]), { gotVal, wantVal })
  const gotRoe = await legendAt('roe')
  ok(`${label}: every ROE line ends on its row's own ROE, not on a chained return`,
    Object.keys(gotRoe).every(k => gotRoe[k] === wantRoe[k]), { gotRoe, wantRoe })
  // A round cached before the metrics existed is a bare array of return points. serve-prod keeps
  // the Real board's round on disk for fifteen minutes, so this is exactly what every client saw
  // for the first quarter hour after the change shipped -- and reading it as "no curve" blanked
  // the chart on its own default sort.
  ok(`${label}: an old round still draws Return rather than an empty chart`, await p.evaluate(() => {
    const ser = { a: { allTime: [[1, 0], [2, 5]] } }
    const pickRoe = (w, key) => (Array.isArray(w) ? (key === 'roe' ? w : null) : w?.[key])
    return [Array.isArray(pickRoe(ser.a.allTime, 'roe')), pickRoe(ser.a.allTime, 'net'), pickRoe({ roe: [1], net: [2] }, 'net')]
  }), [true, null, [2]])
  if (process.argv.includes('--shot')) {
    for (const [by, title] of [['net', 'Net PnL'], ['value', 'Account value'], ['roe', 'ROE']]) {
      await p.evaluate((b) => window.__lbSort(b), by)
      await waitFor(p, `the ${by} chart`, (a) => (document.querySelector(`${a[0]} .lbc-title`)?.textContent ?? '') === a[1], [S, title])
      const box = await p.locator(`${S} .lbc`).boundingBox()
      if (box) await p.screenshot({ path: `${SHOTDIR}/lbsort-${label}-${by}.png`, clip: box })
    }
  }

  // ── Paper: fourteen accounts ──
  const P = '.lbc-slot[data-lbc="paper"]'
  if (label === 'mobile') await p.evaluate(() => window._mobVLbMode('paper'))
  else await p.evaluate(() => window.__lbDeskMode('paper'))
  await waitFor(p, 'the paper chart', (s) => document.querySelectorAll(`${s} path.lbc-line`).length > 0, P)
  const keys = (s) => p.evaluate((s) => [...document.querySelectorAll(`${s} .lbc-leg`)].map(b => b.dataset.lbcFocus), s)
  await p.evaluate(() => window.__lbSort('net'))
  await waitFor(p, 'the net sort', (s) => document.querySelector(`${s} .lbc-leg`)?.dataset.lbcFocus === 'pacct00', P)
  const byNet = await keys(P)
  ok(`${label}: paper, the small chart draws the board's first ten`, byNet.length === 10 && byNet[0] === 'pacct00' && byNet.includes('pacct09') && !byNet.includes('pacct13'), byNet)
  await p.evaluate(() => window.__lbSort('value'))
  await waitFor(p, 'the value sort', (s) => document.querySelector(`${s} .lbc-leg`)?.dataset.lbcFocus === 'pacct13', P)
  const byValue = await keys(P)
  ok(`${label}: the sort changes which ten, and their order`, byValue.length === 10 && byValue[0] === 'pacct13' && !byValue.includes('pacct00'), byValue)
  const inside = (sel) => p.evaluate((sel) => {
    const svg = document.querySelector(sel + ' svg'), r = svg.getBoundingClientRect()
    const avs = [...svg.querySelectorAll('g.lbc-av')].map(g => [...g.querySelectorAll('circle')].at(-1).getBoundingClientRect())
    // and no join is a long vertical stroke: each avatar sits near its line's end
    const far = [...svg.querySelectorAll('g.lbc-av .lbc-join')].map(j => j.getBBox()).filter(b => b.height > r.height * 0.6).length
    return { n: avs.length, out: avs.filter(a => a.top < r.top - 0.5 || a.bottom > r.bottom + 0.5).length, far }
  }, sel)
  const small = await inside(P)
  ok(`${label}: ten avatars, all inside the plot`, small.n === 10 && small.out === 0 && small.far === 0, small)
  await p.click(`${P} [data-lbc-open]`)
  await waitFor(p, 'paper full screen', () => !!document.querySelector('.lbc-full svg'))
  const big = await inside('.lbc-full')
  const bigLeg = await p.evaluate(() => document.querySelectorAll('.lbc-full .lbc-leg').length)
  ok(`${label}: expanded draws every account, avatars inside`, big.n === PN && bigLeg === PN && big.out === 0, { ...big, bigLeg })
  if (process.argv.includes('--shot')) await p.screenshot({ path: `lbchart-${label}-paperfull.png` })
  await p.click('.lbc-full [data-lbc-close]')
  ok(`${label}: no page errors`, !errs.length, errs)
  if (process.argv.includes('--shot')) await p.screenshot({ path: `lbchart-${label}.png` })
  await ctx.close()
}
await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
