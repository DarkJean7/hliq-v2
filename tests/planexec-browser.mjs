// "Place this plan" — the button on an Analysis plan and on the Signals card, and the confirm
// sheet behind both, driven through the real app on both shells.
//
// "Lets add a button to execute the displayed plan for Signals. Do it with dry run and live.
//  Also do the same for the Analysis plans."
//
// A plan carries entry / stop / target and no SIZE, so the sheet works one out from the stop
// and the account that will place it. Source alone cannot show the two things that matter:
// that the size on screen is the size that gets placed, and that "Run on paper" really does
// not reach the exchange. Both are asserted here against the running app.
//
// The live account holds $4,000 and the paper account the default $1,000, so 1% of one is four
// times 1% of the other — which is how switching Paper/Live is proved to re-size rather than
// relabel.
//
// Hermetic: the exchange is stubbed by HOST and sockets are blocked. Any POST to /exchange is
// recorded and asserted to be empty, so a dry run that signed for real would fail this file.
import { chromium } from 'playwright'

const arg = (k, d) => process.argv.find(a => a.startsWith(`--${k}=`))?.split('=')[1] ?? d
const APP = `http://localhost:${arg('port', '5175')}/app`
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 260)))
const until = async (label, fn, ms = 25000) => {
  const t0 = Date.now()
  for (;;) {
    try { if (await fn()) return true } catch {}
    if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false }
    await new Promise(r => setTimeout(r, 120))
  }
}

const ADDR = '0x' + 'b'.repeat(40)
const UNIVERSE = [{ name: 'ETH', szDecimals: 4, maxLeverage: 25 }, { name: 'BTC', szDecimals: 5, maxLeverage: 40 }]

// A market that swings between 90 and 110 around 100, so there are levels either side of price
// and both an up and a down plan to place.
function candles(iv, n) {
  const step = iv === '1h' ? 3600e3 : iv === '4h' ? 4 * 3600e3 : iv === '1d' ? 864e5 : 7 * 864e5
  const now = Date.now(), out = []
  for (let i = n; i > 0; i--) {
    const c = 100 + 10 * Math.sin(i / 9)
    out.push({ t: now - i * step, T: now - i * step + step - 1, s: 'ETH', i: iv,
      o: String(c - 0.4), c: String(c), h: String(c + 1.2), l: String(c - 1.2), v: String(1000 * (step / 3600e3)), n: 50 })
  }
  return out
}
const book = () => {
  const lv = (from, dir) => Array.from({ length: 20 }, (_, i) => ({ px: String(+(from + dir * i * 0.1).toFixed(4)), sz: '50', n: 3 }))
  return { coin: 'ETH', time: Date.now(), levels: [lv(99.9, -1), lv(100.1, 1)] }
}
// $4,000, nothing open — so both plans are offered, and the live size is four times the paper one.
const clearing = () => ({
  marginSummary:      { accountValue: '4000', totalNtlPos: '0', totalRawUsd: '4000', totalMarginUsed: '0' },
  crossMarginSummary: { accountValue: '4000', totalNtlPos: '0', totalRawUsd: '4000', totalMarginUsed: '0' },
  crossMaintenanceMarginUsed: '0', withdrawable: '3600', assetPositions: [], time: Date.now(),
})
const PULSE = () => {
  const now = Date.now(), oi = []
  for (let h = 30; h >= 0; h--) oi.push([now - h * 3600e3, 1000 * (1 + (30 - h) * 0.002), 100 * (1 + (30 - h) * 0.001), 0])
  return { coin: 'ETH', at: now, oi, oracle: { h1: null, h4: null, h24: { t: now, score: 60, lean: 'up' } } }
}
const FUNDING = () => Array.from({ length: 336 }, (_, i) => ({
  coin: 'ETH', fundingRate: String(i === 335 ? -0.00005 : 0.00001), premium: '0', time: Date.now() - (336 - i) * 3600e3 }))

const b = await chromium.launch()
const signed = []        // every POST to /exchange — a real order. Must stay empty.

async function open(opts) {
  const ctx = await b.newContext(opts)
  try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
  await ctx.route(/api\.hyperliquid\.xyz/, async (route) => {
    const url = route.request().url()
    if (/\/exchange/.test(url)) {
      signed.push(route.request().postData() ?? '')
      return route.fulfill({ json: { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '1', avgPx: '100', oid: 1 } }] } } } })
    }
    let q = {}
    try { q = JSON.parse(route.request().postData() || '{}') } catch {}
    if (q.type === 'candleSnapshot') {
      const iv = q.req.interval
      return route.fulfill({ json: candles(iv, iv === '4h' ? 600 : iv === '1d' ? 400 : iv === '1w' ? 120 : 800) })
    }
    const json = q.type === 'l2Book' ? book()
      : q.type === 'clearinghouseState' ? clearing()
      : q.type === 'fundingHistory' ? FUNDING()
      : q.type === 'allMids' ? { ETH: '100', BTC: '50000' }
      : q.type === 'meta' ? { universe: UNIVERSE }
      : q.type === 'metaAndAssetCtxs' ? [{ universe: UNIVERSE }, UNIVERSE.map(() => ({
          funding: '0', openInterest: '1000', prevDayPx: '98', dayNtlVlm: '1000', premium: '0', oraclePx: '100', markPx: '100', midPx: '100', impactPxs: ['99.9', '100.1'] }))]
      : ['userFills', 'userFillsByTime', 'frontendOpenOrders', 'userFunding', 'userNonFundingLedgerUpdates',
         'perpDexs', 'perpCategories', 'portfolio', 'subAccounts'].includes(q.type) ? []
      : q.type === 'allPerpMetas' ? [{ universe: UNIVERSE }]
      : q.type === 'spotMeta' ? { tokens: [], universe: [] }
      : q.type === 'spotMetaAndAssetCtxs' ? [{ tokens: [], universe: [] }, []]
      : q.type === 'webData2' ? { clearinghouseState: clearing(), openOrders: [], agentAddress: null }
      : q.type === 'outcomeMeta' ? {}
      : q.type === 'spotClearinghouseState' ? { balances: [] } : {}
    return route.fulfill({ json })
  })
  await ctx.route('**/api/**', route => route.fulfill({ status: 503, body: 'offline in test' }))
  await ctx.route('**/coin-pulse**', route => route.fulfill({ json: PULSE() }))
  await ctx.route('**/markets-meta', route => route.fulfill({ json: { revenue: {}, cg: { ETH: ['ethereum', 2e11] }, stocks: {}, sic: {} } }))

  const p = await ctx.newPage()
  await p.goto(APP, { waitUntil: 'domcontentloaded' })
  await p.evaluate(() => {
    localStorage.clear()
    for (const [k, v] of Object.entries({ hliq_lang: 'en', hliq_lang_chosen: '1', hliq_onboard_done: '1',
      hliq_onboard_welcomed_v1: '1', hliq_ann_dismissed: JSON.stringify(['*']), hliq_risk_ack_v1: '1' })) localStorage.setItem(k, v)
  })
  await p.reload({ waitUntil: 'domcontentloaded' })
  await p.waitForFunction(() => !!window.loadDashboard && !!window.__selectCoin, null, { timeout: 60000 })
  await p.evaluate((a) => { document.getElementById('walletInput').value = a; return window.loadDashboard() }, ADDR)
  await p.waitForFunction(() => document.getElementById('dashboard')?.classList.contains('active'), null, { timeout: 30000 })
  return { p, ctx }
}

// The sheet, read off the screen: which mode is picked, and every row's label and value.
const readSheet = (p) => p.evaluate(() => {
  const ov = [...document.querySelectorAll('div')].find(d => d.querySelector('#_peGo'))
  if (!ov) return null
  const rows = {}
  for (const r of ov.querySelectorAll('#_peRows > div')) {
    const s = r.querySelectorAll('span')
    if (s.length === 2) rows[s[0].textContent.trim()] = s[1].textContent.trim()
  }
  const seg = ov.querySelector('#_peSeg')
  const on = (el) => !!el && /var\(--accent\)/.test(el.style.borderColor + el.style.color)
  return {
    title: ov.querySelector('div[style*="font-weight:800"]')?.textContent?.trim() ?? '',
    go: ov.querySelector('#_peGo').textContent.trim(),
    hasSeg: !!seg, paperOn: on(ov.querySelector('#_peSegP')), liveOn: on(ov.querySelector('#_peSegL')),
    risk: ov.querySelector('#_peR')?.value, rows,
    warn: [...ov.querySelectorAll('#_peWarn > div')].map(d => d.textContent.trim()),
  }
})
const setRisk = async (p, v) => {
  await p.fill('#_peR', String(v))
  await p.dispatchEvent('#_peR', 'input')
}
const num = (s) => parseFloat(String(s ?? '').replace(/[^0-9.]/g, ''))

for (const [label, opts, mob] of [
  ['desktop', { viewport: { width: 1500, height: 950 } }, false],
  ['phone',   { viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true }, true],
]) {
  console.log(`\n== ${label} ==`)
  const { p, ctx } = await open(opts)
  const errs = []
  p.on('pageerror', e => errs.push(e.message))
  const BRIEF = mob ? '#mobTradeBrief' : '#deskTradeBrief'
  if (mob) {
    await p.waitForFunction(() => !!window.mobVGoTab && !!window._mobSelectMarket, null, { timeout: 30000 })
    await p.evaluate(() => { window.mobVGoTab('trade'); window._mobSelectMarket('ETH') })
  } else {
    await p.evaluate(() => { window.__selectCoin('ETH'); window.switchTab('trade') })
  }
  await until('the brief', () => p.$(`${BRIEF} .tb-card`))
  await until('the plans', () => p.$$eval(`${BRIEF} .tb-plan`, e => e.length >= 1))

  console.log('-- the buttons --')
  t('an Analysis plan carries a Place button', await p.$$eval(`${BRIEF} .tb-plan .tb-exec`, e => e.length) >= 1)
  await until('the suggestion', () => p.$(`${BRIEF} .ts`))
  const tsBtn = await p.$$eval(`${BRIEF} .ts-exec`, e => e.map(x => x.textContent.trim()))
  t('and the Signals card carries one', tsBtn.length === 1 && /Place this plan/.test(tsBtn[0]), tsBtn)
  t('nothing runs off a phone screen', !mob || await p.evaluate((s) => {
    const W = document.documentElement.clientWidth
    return [...document.querySelectorAll(s + ' .tb-exec, ' + s + ' .ts-exec')].every(e => {
      const r = e.getBoundingClientRect(); return r.right <= W + 0.5 && r.left >= -0.5
    })
  }, BRIEF))

  console.log('-- the sheet --')
  await p.locator(`${BRIEF} .tb-plan .tb-exec`).first().click()
  await until('the sheet', () => p.$('#_peGo'))
  let s = await readSheet(p)
  t('pressing it opens the ticket', !!s && /ETH/.test(s.title), s?.title)
  // Paper is the default, so a live order is never the press you did not mean to make.
  t('paper is the default and live is not', s.hasSeg && s.paperOn && !s.liveOn, s)
  t('the button says what it will do', /Run on paper/.test(s.go), s.go)
  t('the ticket names a size, a value, the margin and the risk',
    ['Size', 'Order value', 'Margin', 'Risk at the stop', 'R:R'].every(k => Object.keys(s.rows).some(r => r.startsWith(k))), s.rows)
  // Liq comes from the account (_planLiq), so only the browser can show it is wired: a number
  // on the right side of the entry for a long, never a dash with an equity loaded.
  const liqTxt = Object.entries(s.rows).find(([k]) => k.startsWith('Liq. price'))?.[1] ?? ''
  t('the sheet shows an estimated liquidation price below a long\'s entry', /None at this size/.test(liqTxt) || (num(liqTxt) > 0 && num(liqTxt) < num(Object.entries(s.rows).find(([k]) => k.startsWith('Entry'))?.[1])), liqTxt)
  t('and what the target and the stop would make or cost', /^\+\$/.test(Object.entries(s.rows).find(([k]) => k.startsWith('If the target'))?.[1] ?? '') && /^−\$/.test(Object.entries(s.rows).find(([k]) => k.startsWith('If the stop'))?.[1] ?? ''), s.rows)
  t('and the risk box opens at 1%', num(s.risk) === 1, s.risk)

  console.log('-- the size follows the risk, and the account --')
  const szOf = (x) => num(Object.entries(x.rows).find(([k]) => k.startsWith('Size'))?.[1])
  const paper1 = szOf(s)
  const risk1 = num(Object.entries(s.rows).find(([k]) => k.startsWith('Risk at the stop'))?.[1])
  // The paper account opens at $1,000, so 1% of it is about $10 at the stop.
  t('1% of the paper account is about $10 at the stop', risk1 > 8 && risk1 < 11, risk1)
  await setRisk(p, 2)
  const paper2 = szOf(await readSheet(p))
  t('doubling the risk doubles the size', Math.abs(paper2 / paper1 - 2) < 0.03, { paper1, paper2 })
  await setRisk(p, 1)
  // THE point of choosing the mode before the ticket is drawn: $4,000 live against $1,000 on
  // paper, so the same 1% is four times the size. If the rows did not follow the mode, the
  // sheet would be showing one account's numbers and placing on the other's.
  await p.click('#_peSegL')
  const live = await readSheet(p)
  t('switching to live re-sizes against the live account, not just the label',
    Math.abs(szOf(live) / paper1 - 4) < 0.08, { paper1, live: szOf(live) })
  t('and the button changes with it', /Place live/.test(live.go) && live.liveOn && !live.paperOn, live)
  await p.click('#_peSegP')

  console.log('-- what each way out does --')
  await p.click('#_peNo')
  t('cancel closes the sheet', !(await p.$('#_peGo')))
  t('and places nothing', signed.length === 0, signed)

  // Run it on paper for real, then go and look at the paper account.
  await p.locator(`${BRIEF} .tb-plan .tb-exec`).first().click()
  await until('the sheet again', () => p.$('#_peGo'))
  s = await readSheet(p)
  const want = { sz: szOf(s), stop: num(Object.entries(s.rows).find(([k]) => k.startsWith('Stop'))?.[1]) }
  // An Analysis plan is a LIMIT at its level, and on paper the tick sweeps protective orders
  // while no position exists — so the sheet has to say so before the press, not after.
  t('a limit entry on paper warns that the stop waits for the fill',
    s.warn.some(w => /stop and target can only be set once the entry fills/.test(w)), s.warn)
  await p.click('#_peGo')
  await until('the toast', () => p.evaluate(() => /on paper/.test(document.getElementById('paperToastHost')?.textContent ?? '')))
  t('"Run on paper" reports what it placed', await p.evaluate(() => /on paper/.test(document.getElementById('paperToastHost').textContent)))
  t('and signs NOTHING on the exchange', signed.length === 0, signed)

  const rest = await p.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('hliq_paper_v2') ?? '{}')
    return { orders: (s.orders ?? []).map(o => ({ coin: o.coin, sz: o.sz, px: o.limitPx, red: !!o.reduceOnly })), pos: (s.positions ?? []).length }
  })
  t('the order is resting on the paper book, at the plan\'s size', rest.orders.length === 1 && Math.abs(rest.orders[0].sz - want.sz) < 1e-6, { rest, want })
  t('and it is the entry, not a protective order the tick would sweep', rest.orders[0] && !rest.orders[0].red, rest.orders)

  // Placed from a real account, the paper order lands somewhere not on screen. Reported as "it
  // did it but does not appear": the toast now names the paper account and offers to open it.
  const act = p.locator('#paperToastHost .ptoast-act')
  t('the toast offers to open the paper account', await act.count() === 1 && /View paper account/.test(await act.first().textContent()))
  t('and names which one', await p.evaluate(() => /in "/.test(document.getElementById('paperToastHost').textContent)))
  t('(not in paper mode before the press)', await p.evaluate(() => localStorage.getItem('walletAddr') !== '__paper__'))
  await act.first().click()
  // Read from what entering paper mode writes, NOT by importing /src/paper.js: that path exists on the
  // dev server only, and CI tests the production build -- the import failed there and blocked four deploys.
  const inPaper = await p.evaluate(async () => { for (let i = 0; i < 40; i++) { if (localStorage.getItem('walletAddr') === '__paper__') return true; await new Promise(r => setTimeout(r, 100)) } return false })
  t('and pressing it switches to the paper account', inPaper)

  t('no page errors', errs.length === 0, errs)
  if (arg('shot') && mob) await p.screenshot({ path: arg('shot') })
  await ctx.close()
}

console.log(`\n${pass} passed, ${fail} failed`)
await b.close()
process.exit(fail ? 1 : 0)
