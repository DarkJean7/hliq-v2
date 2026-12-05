// The side menus follow the desktop bar, and bottom sheets stay solid over a photo backdrop.
//   "lets change the mobile and desktop side bar to be similar to the desktop horizontal tab"
//   "make the copy trading section non-transparent"
// Desktop: the sidebar's sections and rows read in the bar's order (Account, Research, Community,
// Bots), every row the bar has is there, and Allocation opens its tab. Phone: the More drawer has
// the same sections in the same order. A photo backdrop makes --panel-2 translucent; the copy
// sheet's panel must still be opaque.
// Run:  npm run test:browser   (expects a dev server; --port=NNNN)
import fs from 'node:fs'
import { chromium } from 'playwright'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i
let pass = 0, fail = 0
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log('  ' + (c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' → ' + JSON.stringify(x).slice(0, 500))) }
const until = async (p, label, fn, ms = 25000) => {
  const t0 = Date.now()
  for (;;) { try { if (await p.evaluate(fn)) return true } catch {} if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false } await new Promise(r => setTimeout(r, 150)) }
}
const UNI = [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }]
const HL = { allMids: { BTC: '100000' }, meta: { universe: UNI }, spotMeta: { tokens: [], universe: [] }, perpDexs: [null], allPerpMetas: [{ universe: UNI }],
  metaAndAssetCtxs: [{ universe: UNI }, [{ funding: '0', openInterest: '0', prevDayPx: '100000', dayNtlVlm: '0', premium: '0', oraclePx: '100000', markPx: '100000', midPx: '100000', impactPxs: ['100000', '100000'] }]],
  candleSnapshot: [], outcomeMeta: {} }
// What each menu must list, in order: the desktop bar's groups.
const GROUPS = ['Account', 'Research', 'Community', 'Bots']

const browser = await chromium.launch()
const boot = async (opts) => {
  const ctx = await browser.newContext(opts)
  try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
  await ctx.route(HL_HOST, (route) => { let b = {}; try { b = JSON.parse(route.request().postData() || '{}') } catch {} return route.fulfill({ status: 200, contentType: 'application/json', json: HL[b.type] ?? {} }) })
  await ctx.route(/\/api\//, r => r.fulfill({ status: 503, contentType: 'application/json', json: { ok: false } }))
  await ctx.route('**/paper/sync', r => r.fulfill({ status: 503, contentType: 'application/json', json: { ok: false } }))
  const p = await ctx.newPage()
  p._errs = []
  p.on('pageerror', e => p._errs.push(e.message))
  await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
  await p.evaluate(() => {
    localStorage.clear()
    localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1')
    localStorage.setItem('hliq_paper_v2', JSON.stringify({ balance: 10000, positions: [], orders: [], fills: [], equity: [], deposited: 10000, ledger: [], nextOid: 1000, created: Date.now() }))
  })
  await p.reload({ waitUntil: 'domcontentloaded' })
  await until(p, 'boot', () => !!window.__goPaper)
  await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
  await p.evaluate(() => window.__goPaper('main'))
  return { ctx, p }
}
// Reads a menu as [section, [rows…]] in document order.
const readMenu = (p, root, sectionSel, rowSel) => p.evaluate(({ root, sectionSel, rowSel }) => {
  const out = [['', []]]
  for (const el of document.querySelector(root).querySelectorAll(`${sectionSel}, ${rowSel}`)) {
    if (el.matches(sectionSel)) out.push([el.textContent.trim(), []])
    else if (!el.classList.contains('dev-gate')) out.at(-1)[1].push(el.textContent.trim().replace(/\s+\d+$/, ''))
  }
  return out
}, { root, sectionSel, rowSel })

console.log('\n-- desktop: the sidebar is the bar, top to bottom --')
{
  const { ctx, p } = await boot({ viewport: { width: 1400, height: 900 } })
  await until(p, 'the dashboard', () => document.getElementById('dashboard')?.classList.contains('active'))
  // The bar, read the same way: loose tabs, then each group's menu.
  const bar = await p.evaluate(() => {
    const out = [['', []]]
    for (const el of document.querySelector('.nav-tabs').children) {
      if (el.matches('.nav-tab')) out.at(-1)[1].push(el.textContent.trim())
      else if (el.matches('.nav-group')) out.push([el.querySelector('.nav-group-label').textContent.trim(), [...el.querySelectorAll('.nav-tab:not(.dev-gate)')].map(b => b.textContent.trim().replace(/\s+\d+$/, ''))])
    }
    // Settings stands alone after the groups; the sidebar keeps it last too, under no heading.
    return out
  })
  const side = await readMenu(p, '#sidebarNav', '.sidebar-section', '.sidebar-item')
  ok('the sidebar\'s sections are the bar\'s groups, in order', JSON.stringify(side.map(x => x[0]).filter(Boolean)) === JSON.stringify(GROUPS), side.map(x => x[0]))
  for (const [g, rows] of bar.filter(x => x[0])) {
    const s = side.find(x => x[0] === g)?.[1] ?? []
    ok(`${g}: the same rows in the same order`, JSON.stringify(s) === JSON.stringify(rows), { side: s, bar: rows })
  }
  const loose = bar[0][1], sideTop = side[0][1], sideEnd = side.at(-1)[1]
  ok('the stand-alone tabs come first, as on the bar', JSON.stringify(sideTop) === JSON.stringify(loose.filter(x => x !== 'Settings')), { sideTop, loose })
  ok('Settings last', sideEnd.at(-1) === 'Settings', sideEnd)
  await p.evaluate(() => document.querySelector('.sidebar-item[data-tab="allocation"]').click())
  ok('Allocation, new to the sidebar, opens its tab', await until(p, 'allocation', () => document.getElementById('tab-allocation')?.classList.contains('active'), 8000))
  if (SHOTS) await p.screenshot({ path: SHOTS + '/menu-desk.png' })

  console.log('\n-- the copy sheet over a photo backdrop --')
  // A photo backdrop: src/theme.js makes the panel colours translucent so the picture shows through.
  await p.evaluate(async () => { const m = await import('/src/theme.js').catch(() => null); if (m) m.applyBackdrop(m.loadBackdrop?.() ?? 'default', { photo: true }) })
  const clear = await p.evaluate(() => document.documentElement.classList.contains('panels-clear'))
  if (clear) {
    // Opened the way the Bot Pit's Follow opens it, on a paper account.
    await p.evaluate(() => window.__lbCopyTrade('', 'Oracle 2.0 (agent)', { paper: 'Oracle 2.0 (agent)', botPit: { capital: 1000, lev: 2 } }))
    const opened = await until(p, 'the sheet', () => !!document.getElementById('ct-scale'), 4000)
    if (opened) {
      const r = await p.evaluate(() => {
        const panel = document.getElementById('ct-scale').closest('div[style*="border-radius:20px 20px 0 0"]')
        const bg = getComputedStyle(panel).backgroundColor
        const a = bg.startsWith('rgba') ? parseFloat(bg.split(',')[3]) : 1
        return { bg, a, scale: document.getElementById('ct-scale').value, max: document.getElementById('ct-max').value, ph: document.getElementById('ct-max').placeholder }
      })
      ok('the sheet is solid over the photo', r.a === 1, r)
      ok('size defaults to 100%', r.scale === '100', r)
      ok('max per trade defaults to no cap', r.max === '' && /no cap/i.test(r.ph), r)
      if (SHOTS) await p.screenshot({ path: SHOTS + '/menu-sheet.png' })
    } else ok('the copy sheet opens on a paper account', false)
  } else console.log('  (the theme module is not served here: the built app)')

  console.log('\n-- following a Bot Pit bot into a paper account --')
  // "Start following" on Oracle 2.0 came back "bad instance": the id was "P:Oracle 2.0 (agent)",
  // and the paper bot server takes [A-Z0-9_:@/.-] only. The rule is read from server.js itself.
  const rule = new RegExp(fs.readFileSync('server.js', 'utf8').match(/if \(!\/(\^\[A-Z0-9_:@\/\.-\]\{0,60\}\$)\/\.test\(inst\)\)/)[1])
  let sent = null
  await ctx.route(/\/api\/paper\/start/, async (r) => { sent = JSON.parse(r.request().postData() || '{}'); await r.fulfill({ status: 200, contentType: 'application/json', json: { ok: true } }) })
  if (!(await p.evaluate(() => !!document.getElementById('ct-go')))) {
    await p.evaluate(() => window.__lbCopyTrade('', 'Oracle 2.0 (agent)', { paper: 'Oracle 2.0 (agent)', botPit: { capital: 1000, lev: 2 } }))
    await until(p, 'the sheet', () => !!document.getElementById('ct-go'), 4000)
  }
  await p.click('#ct-go')
  const t0 = Date.now()
  while (!sent && Date.now() - t0 < 15000) await new Promise(r => setTimeout(r, 150))
  ok('the start request was sent', !!sent, await p.evaluate(() => document.getElementById('ct-err')?.textContent))
  ok('with an id the paper bot server accepts', !!sent && rule.test(String(sent.instance ?? '').toUpperCase()), sent?.instance)
  ok('and the bot\'s real name as its target', !!sent && JSON.stringify(sent.args ?? sent.argv ?? sent).includes('Oracle 2.0 (agent)'), sent)
  // "yes make it use the bot's leverage": the copy opens at the bot's 2×, not the account's default.
  const a = sent?.args ?? []
  ok('at the bot\'s own leverage', a[a.indexOf('--leverage') + 1] === '2', a)
  ok('no page errors', !p._errs.length, p._errs)
  await ctx.close()
}

console.log('\n-- phone: the More drawer has the same groups --')
{
  const { ctx, p } = await boot({ viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true })
  await p.evaluate(() => window.mobVOpenMore?.())
  await until(p, 'the drawer', () => document.getElementById('mobMoreDrawer')?.classList.contains('open'))
  const more = await readMenu(p, '#mobMoreDrawer .mob-more-grid', '.mob-more-section', ':scope > button')
  ok('its sections are the bar\'s groups, in order', JSON.stringify(more.map(x => x[0]).filter(Boolean)) === JSON.stringify(GROUPS), more.map(x => x[0]))
  const rows = (g) => more.find(x => x[0] === g)?.[1] ?? []
  ok('Account', JSON.stringify(rows('Account')) === JSON.stringify(['History', 'Transfers', 'Calendar', 'Allocation/Exposure/What Moved', 'Scoreboard']), rows('Account'))
  ok('Research', JSON.stringify(rows('Research')) === JSON.stringify(['Markets', 'Analysis/Signals/Pulse', 'Whale Flows', 'Infinite Forest', 'Trade Journal', 'Watch', 'Simulator', 'Labs']), rows('Research'))
  ok('Community', JSON.stringify(rows('Community')) === JSON.stringify(['Leaderboard', 'Explorer', 'Global Chat']), rows('Community'))
  // 'change it to index bots. also move bot pit top Bots tab. move simulator and lab to research'
  ok('Bots', JSON.stringify(rows('Bots').filter(x => x !== 'Grid Ladder').slice(0, 4)) === JSON.stringify(['Bot Pit', 'Strategies', 'Index Bots', 'Performance']), rows('Bots'))
  const fits = await p.evaluate(() => [...document.querySelectorAll('#mobMoreDrawer .mob-more-grid > button')].every(b => b.scrollWidth <= b.clientWidth + 1))
  ok('every label fits its button (Analysis/Signals/Pulse is long)', fits)
  if (SHOTS) await p.screenshot({ path: SHOTS + '/menu-more.png' })
  await p.evaluate(() => [...document.querySelectorAll('#mobMoreDrawer button')].find(b => b.textContent.trim() === 'Allocation/Exposure/What Moved').click())
  ok('Allocation opens on the phone', await until(p, 'allocation', () => document.getElementById('allocCenter') || /Allocation/i.test(document.getElementById('mobVContent')?.innerText ?? ''), 8000))
  ok('no page errors', !p._errs.length, p._errs)
  await ctx.close()
}

await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
