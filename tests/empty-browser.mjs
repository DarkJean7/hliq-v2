// What an empty list actually looks like, in the real app, on both shells.
//
// This exists because the icon over an empty list was changed twice on taste alone and the
// rendering was never looked at. First a hardcoded seedling for every one of these — growth,
// over a list with nothing to do with growth, reported on an account down 41% on the day. Then
// a mailbox for the positions list, which is about mail and not about trades. There is no glyph
// that means "you hold no trades", so that list has none, and the app's five other empty
// positions lists (ov-empty, lb-no-pos, ma-section-empty, explorerview, liqdeposit) had always
// agreed — plain text.
//
// tests/suites/emptyicon.test.mjs reads the source and holds the two shells to the same choice.
// It cannot see what reaches the screen, which is the part that was wrong: whether removing the
// icon element leaves an orphan gap where its margin used to be, and whether the glyph survives
// to the DOM at all. That is what this file is for.
//
// Hermetic: the exchange and the app's own server are both stubbed, so an account with nothing
// in it is the fixture rather than something to go and find.
//
//   node tests/empty-browser.mjs                      # expects a dev server on 5175
//   node tests/empty-browser.mjs --shot=/tmp/pics     # and write the pictures out
import { chromium, devices } from 'playwright'

const arg = (k, d) => process.argv.find(a => a.startsWith(`--${k}=`))?.split('=')[1] ?? d
const APP = `http://localhost:${arg('port', '5175')}/app`
const SHOT = arg('shot', '')
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))

const ADDR = '0x' + 'e'.repeat(40)

// An account with nothing in it: no positions, no orders, no spot, no fills.
const EMPTY_STATE = {
  marginSummary: { accountValue: '1000', totalNtlPos: '0', totalRawUsd: '1000', totalMarginUsed: '0' },
  crossMarginSummary: { accountValue: '1000', totalNtlPos: '0', totalRawUsd: '1000', totalMarginUsed: '0' },
  crossMaintenanceMarginUsed: '0', withdrawable: '1000', assetPositions: [], time: Date.now(),
}
const META = { universe: [
  { name: 'BTC', szDecimals: 5, maxLeverage: 40 },
  { name: 'ETH', szDecimals: 4, maxLeverage: 25 },
] }
const CTXS = [META, [
  { markPx: '50000', midPx: '50000', funding: '0', openInterest: '1', dayNtlVlm: '1', prevDayPx: '50000' },
  { markPx: '100', midPx: '100', funding: '0', openInterest: '1', dayNtlVlm: '1', prevDayPx: '100' },
]]

const b = await chromium.launch()

async function open(opts) {
  const ctx = await b.newContext(opts)
  // ctx.route does not cover WebSockets, and the app opens one to Hyperliquid for live state.
  // Left alone it delivers real prices straight past every fixture.
  try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
  // By HOST, not a **hyperliquid** glob — that also matches the SDK's own module files, which a
  // dev server serves per-file out of node_modules, and the page then gets JSON where it
  // expected JavaScript and never boots.
  await ctx.route(/api\.hyperliquid\.xyz/, (route) => {
    let q = {}
    try { q = JSON.parse(route.request().postData() || '{}') } catch {}
    const json = q.type === 'clearinghouseState' ? EMPTY_STATE
      : q.type === 'meta' ? META
      : q.type === 'metaAndAssetCtxs' ? CTXS
      : q.type === 'allMids' ? { BTC: '50000', ETH: '100' }
      : q.type === 'spotClearinghouseState' ? { balances: [] }
      : q.type === 'spotMeta' ? { universe: [], tokens: [] }
      : ['frontendOpenOrders', 'openOrders', 'historicalOrders', 'userFills', 'userFillsByTime',
         'userFunding', 'userNonFundingLedgerUpdates', 'subAccounts', 'perpDexs', 'perpCategories',
         'candleSnapshot', 'extraAgents', 'portfolio'].includes(q.type) ? []
      : {}
    return route.fulfill({ json })
  })
  await ctx.route('**/api/**', (route) => route.fulfill({ status: 503, body: 'offline in test' }))
  await ctx.route('**/markets-meta', (route) => route.fulfill({ json: { revenue: {}, cg: {}, stocks: {}, sic: {} } }))
  await ctx.route('**/macro-data', (route) => route.fulfill({ json: { at: Date.now(), items: [], events: [], past: [], fng: null, nowcast: null, gdpnow: null, sep: null, reactions: {}, unknownCal: null } }))

  const p = await ctx.newPage()
  const errs = []
  p.on('pageerror', e => errs.push(e.message))
  await p.goto(APP, { waitUntil: 'domcontentloaded' })
  await p.evaluate(() => {
    localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1')
    localStorage.setItem('hliq_onboard_welcomed_v1', '1'); localStorage.setItem('hliq_lang_chosen', '1')
    localStorage.setItem('hliq_ann_dismissed', JSON.stringify(['*']))
    ;['hliq_onboard_tour_v1', 'hliq_install_nudge_v2'].forEach(k => localStorage.setItem(k, '1'))
  })
  await p.reload({ waitUntil: 'domcontentloaded' })
  await p.waitForFunction(() => !!window.loadDashboard, null, { timeout: 60000 })
  await p.evaluate((a) => { document.getElementById('walletInput').value = a; return window.loadDashboard() }, ADDR)
  return { p, ctx, errs }
}

// Any emoji-class glyph in a string. The assertion is "no picture", not "not this picture", so
// that swapping one icon for another cannot pass by naming the old one.
const PICTOGRAPH = /\p{Extended_Pictographic}/u
const hasGlyph = (s) => PICTOGRAPH.test(s ?? '')

// #bootSplash covers the whole screen for a minimum of 1400ms and then fades for 480ms
// (_showBootSplash / _hideBootSplash in src/main.js). The DOM underneath is already correct, so
// the assertions pass straight through it — but a screenshot taken before it goes is a picture
// of the splash, which is how the icons got changed twice without once being looked at. A
// condition, not a sleep: the min on-screen time means a fixed wait is either flaky or wasteful.
const bootGone = (p) => p.waitForFunction(
  () => !document.getElementById('bootSplash')?.classList.contains('show'), null, { timeout: 30000 })

// ── mobile ─────────────────────────────────────────────────────────────────────
console.log('\n-- mobile: the card an empty account meets --')
{
  const { p, errs } = await open({ ...devices['iPhone 14 Pro'] })
  // mobVTab, NOT mobVGoTab. Positions and Orders are sub-tabs of the mobile home view
  // (.mob-v-tab, index.html); mobVGoTab's own tab set does not list them, so it falls through to
  // switchTab and activates the DESKTOP #tab-positions panel instead — which passes these
  // assertions while reading the wrong element, and crashes outright on 'orders' because
  // #tab-orders no longer exists.
  await p.waitForFunction(() => !!window.mobVTab && !!document.getElementById('mobVContent'), null, { timeout: 40000 })

  const card = async (tab, needle) => {
    await p.evaluate((x) => window.mobVTab(x), tab)
    await p.waitForFunction((n) => (document.getElementById('mobVContent')?.textContent ?? '').includes(n),
      needle, { timeout: 25000 })
    return p.$eval('#mobVContent', (el) => {
      // The teaching empty state, not the whole tab: the node that holds the title.
      const host = [...el.querySelectorAll('div')].find(d => /No open (trades yet|orders)/.test(d.textContent)
        && !d.querySelector('div > div > div'))
      const wrap = host?.closest('div[style*="max-width:360px"]') ?? host
      const first = wrap?.firstElementChild
      return {
        text: wrap?.textContent.replace(/\s+/g, ' ').trim() ?? '',
        // The icon is the first child when there is one. Report what it is.
        firstChild: first?.textContent.trim() ?? '',
        firstFontSize: first ? getComputedStyle(first).fontSize : '',
        html: wrap?.innerHTML.slice(0, 220) ?? '',
      }
    })
  }

  const pos = await card('positions', 'No open trades yet')
  t('an empty positions card says so in words', /No open trades yet/.test(pos.text), pos.text.slice(0, 80))
  t('and shows no picture at all', !hasGlyph(pos.firstChild), pos.firstChild)
  t('the title is the first thing in the card, so no gap is left behind',
    pos.firstFontSize === '15px', { firstFontSize: pos.firstFontSize, html: pos.html.slice(0, 120) })

  const ord = await card('orders', 'No open orders')
  t('an empty orders card still has its clipboard', ord.firstChild === '📋', ord.firstChild)
  t('at icon size, above the title', ord.firstFontSize === '34px', ord.firstFontSize)

  if (SHOT) {
    await bootGone(p)
    await p.evaluate(() => window.mobVTab("positions"))
    await p.waitForFunction(() => (document.getElementById('mobVContent')?.textContent ?? '').includes('No open trades yet'), null, { timeout: 25000 })
    await p.screenshot({ path: `${SHOT}/empty-mobile-positions.png` })
    await p.evaluate(() => window.mobVTab("orders"))
    await p.waitForFunction(() => (document.getElementById('mobVContent')?.textContent ?? '').includes('No open orders'), null, { timeout: 25000 })
    await p.screenshot({ path: `${SHOT}/empty-mobile-orders.png` })
  }
  t('no page errors', errs.length === 0, errs.slice(0, 3))
}

// ── desktop ────────────────────────────────────────────────────────────────────
console.log('\n-- desktop: the same two lists, as tables --')
{
  const { p, errs } = await open({ viewport: { width: 1440, height: 900 } })
  await p.waitForFunction(() => !!window.switchTab, null, { timeout: 40000 })
  await p.evaluate(() => window.switchTab('trade'))
  await p.waitForFunction(() => /No open positions/.test(document.getElementById('managePosTbody')?.textContent ?? ''), null, { timeout: 25000 })

  const cell = (id) => p.evaluate((x) => {
    const el = document.getElementById(x)
    const st = el?.querySelector('.empty-state')
    const ic = st?.querySelector('.empty-icon')
    return {
      text: st?.querySelector('.empty-text')?.textContent.trim() ?? '',
      iconEl: !!ic,
      icon: ic?.textContent.trim() ?? '',
      // If the element were kept and merely emptied, its margin would still push the text down.
      firstClass: st?.firstElementChild?.className ?? '',
    }
  }, id)

  const pos = await cell('managePosTbody')
  t('the empty positions table says so in words', pos.text === 'No open positions', pos.text)
  t('and the icon element is gone, not merely emptied', pos.iconEl === false, pos)
  t('so the text is the first child and keeps no margin behind it', pos.firstClass === 'empty-text', pos.firstClass)

  const ord = await cell('manageOrdersTbody')
  t('the empty orders table still has its clipboard', ord.icon === '📋', ord.icon)
  t('in the icon element', ord.iconEl === true && ord.firstClass === 'empty-icon', ord)

  if (SHOT) {
    await bootGone(p)
    // Both tables sit well below the fold on the Trade tab, so a viewport shot from the top is a
    // picture of the order form. Put the positions table on screen first.
    await p.evaluate(() => document.getElementById('managePosTbody')
      ?.closest('table')?.scrollIntoView({ block: 'center' }))
    await p.waitForFunction(() => {
      const r = document.getElementById('managePosTbody')?.getBoundingClientRect()
      return r && r.top >= 0 && r.top < window.innerHeight
    }, null, { timeout: 10000 }).catch(() => {})
    await p.screenshot({ path: `${SHOT}/empty-desktop.png`, fullPage: false })
  }
  t('no page errors', errs.length === 0, errs.slice(0, 3))
}

await b.close()
console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
