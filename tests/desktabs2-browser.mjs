// Desktop: "make the infinite forest and the trade journal match the size of the other tabs in
// desktop. in desktop add allocation tab also in accounts tab. change analysis tab name in desktop
// to analysis/signals/pulse. change the oracle icon to match the app style".
// At 1400×900: Forest and Journal open as tab panes the width of every other pane (not a layer
// over the page, no ×); a Forest run survives leaving the tab and coming back (paused);
// Account → Allocation opens the Allocation pane; the Analysis tab is named; the Oracle icon is
// line-drawn in the text colour. Hermetic: Hyperliquid stubbed.
// Run:  npm run test:browser   (expects a dev server; --port=NNNN)
import { chromium } from 'playwright'
import fs from 'node:fs'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i
let pass = 0, fail = 0
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log('  ' + (c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' → ' + JSON.stringify(x).slice(0, 400))) }
const until = async (label, fn, ms = 25000) => {
  const t0 = Date.now()
  for (;;) { try { if (await fn()) return true } catch {} if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false } await new Promise(r => setTimeout(r, 150)) }
}
const UNI = [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }]
const HL = {
  allMids: { BTC: '100' }, meta: { universe: UNI }, spotMeta: { tokens: [], universe: [] }, perpDexs: [null], allPerpMetas: [{ universe: UNI }],
  metaAndAssetCtxs: [{ universe: UNI }, [{ funding: '0', openInterest: '0', prevDayPx: '100', dayNtlVlm: '0', premium: '0', oraclePx: '100', markPx: '100', midPx: '100', impactPxs: ['100', '100'] }]],
  outcomeMeta: {}, fundingHistory: [],
}
function candles(req) {
  const ms = { '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5, '1w': 6048e5 }[req.interval] ?? 9e5
  const out = []
  for (let t = Math.ceil(req.startTime / ms) * ms; t <= req.endTime; t += ms) { const c = 100 + 3 * Math.sin(t / 3.6e6); out.push({ t, o: String(c), c: String(c), h: String(c + 0.3), l: String(c - 0.3), v: '1' }) }
  return out
}
const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
await ctx.route(HL_HOST, (route) => {
  let b = {}
  try { b = JSON.parse(route.request().postData() || '{}') } catch {}
  if (b.type === 'candleSnapshot') return route.fulfill({ status: 200, contentType: 'application/json', json: candles(b.req) })
  return route.fulfill({ status: 200, contentType: 'application/json', json: HL[b.type] ?? {} })
})
await ctx.route(/\/api\//, r => r.fulfill({ status: 503, contentType: 'application/json', json: { ok: false } }))
const p = await ctx.newPage()
const errs = []
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null
const shoot = (n) => SHOTS ? p.screenshot({ path: SHOTS + '/' + n + '.png' }) : null
p.on('pageerror', e => errs.push(e.message))
await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
await p.evaluate(() => { localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1'); localStorage.setItem('hliq_replay_setup', JSON.stringify({ coin: 'BTC', h: 4, speed: 0 })) })
await p.reload({ waitUntil: 'domcontentloaded' })
await until('boot', () => p.evaluate(() => typeof window.switchTab === 'function' || !!document.querySelector('.nav-tab')))
await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
// The tabs live in the dashboard, which shows once an account is loaded: a paper one here.
await p.evaluate(() => window.__goPaper('main'))
await until('the dashboard', () => p.evaluate(() => getComputedStyle(document.getElementById('dashboard')).display !== 'none'))
const click = (sel) => p.evaluate((s) => { const b = [...document.querySelectorAll('.nav-tab')].find(x => x.textContent.trim() === s); b.click(); return !!b }, sel)
const paneW = (id) => p.evaluate((i) => document.getElementById(i)?.getBoundingClientRect().width ?? 0, id)

console.log('\n-- the names and the menus --')
ok('Research has "Analysis/Signals/Pulse"', await p.evaluate(() => [...document.querySelectorAll('.nav-group[data-group="research"] .nav-tab')].some(b => b.textContent.trim() === 'Analysis/Signals/Pulse')))
ok('Account has Allocation', await p.evaluate(() => [...document.querySelectorAll('.nav-group[data-group="account"] .nav-tab')].some(b => b.textContent.trim() === 'Allocation/Exposure/What Moved')))
await click('Allocation/Exposure/What Moved')
await until('allocation', () => p.evaluate(() => document.getElementById('tab-allocation').classList.contains('active')))
ok('and it opens the Allocation tab', await p.evaluate(() => document.getElementById('tab-allocation').classList.contains('active')))
const refW = await paneW('tab-allocation')

console.log('\n-- Infinite Forest as a tab --')
await click('Infinite Forest')
await until('forest', () => p.evaluate(() => !!document.querySelector('#deskForest [data-rp="start"]')))
const fw = await paneW('tab-forest')
ok('it opens in its pane, the width of the other tabs', fw > 0 && Math.abs(fw - refW) < 2, [fw, refW])
ok('not as a layer over the page', await p.evaluate(() => getComputedStyle(document.getElementById('deskForest')).position !== 'fixed' && !document.getElementById('replayOverlay')))
ok('no × (the tab bar is how you leave)', await p.evaluate(() => getComputedStyle(document.querySelector('#deskForest .rp-x')).display === 'none'))
ok('the nav lights Infinite Forest', await p.evaluate(() => document.querySelector('.nav-tab.active')?.textContent.trim() === 'Infinite Forest'))
await p.click('#deskForest [data-rp="start"]')
await until('play', () => p.evaluate(() => !!document.querySelector('#deskForest #rpPP')))
await p.click('#deskForest [data-rp="pp"]')
await until('playing', () => p.evaluate(() => parseFloat(document.getElementById('rpProg').style.width) > 0), 8000)
await click('Overview')
const prog = await p.evaluate(() => document.getElementById('rpProg')?.style.width)
await new Promise(r => setTimeout(r, 1200))
ok('leaving the tab pauses the run', await p.evaluate((w) => document.getElementById('rpProg')?.style.width === w && document.getElementById('rpPP').textContent === '▶', prog))
await click('Infinite Forest')
await shoot('desk-forest')
ok('coming back finds the run where it was', await p.evaluate((w) => !!document.querySelector('#deskForest #rpPP') && document.getElementById('rpProg').style.width === w, prog))

console.log('\n-- Trade Journal as a tab --')
await click('Trade Journal')
await until('journal', () => p.evaluate(() => document.getElementById('deskJournal').childElementCount > 0))
const jw = await paneW('tab-journal')
ok('it opens in its pane, the width of the other tabs', jw > 0 && Math.abs(jw - refW) < 2, [jw, refW])
await shoot('desk-journal')
ok('not as a layer, no ×', await p.evaluate(() => !document.getElementById('journalOverlay') && getComputedStyle(document.querySelector('#deskJournal .jn-x')).display === 'none'))

console.log('\n-- Explorer as a tab --')
// "fix explorer tab size in desktop. make it like the others": it opened full screen over the page.
await click('Explorer')
await until('explorer', () => p.evaluate(() => document.getElementById('deskExplorer').childElementCount > 0))
const xw = await paneW('tab-explorer')
ok('it opens in its pane, the width of the other tabs', xw > 0 && Math.abs(xw - refW) < 2, [xw, refW])
await shoot('desk-explorer')
ok('not as a layer, no ×', await p.evaluate(() => !document.getElementById('explorerOverlay') && getComputedStyle(document.querySelector('#deskExplorer .ex-x')).display === 'none'))

// Opening it twice is what put it full screen over the page: the module replaced main.js's opener.
ok('never a full-screen layer on desktop, however many times it is opened', await p.evaluate(() => { const o = document.getElementById('replayOverlay'); return !o || getComputedStyle(o).display === 'none' }))

console.log('\n-- the Oracle icon --')
const html = fs.readFileSync('index.html', 'utf8')
const icon = (html.match(/id="mobVTab-outlook"[\s\S]*?<svg[\s\S]*?<\/svg>/) ?? [''])[0]
ok('line-drawn in the text colour, like its neighbours: no fills of its own', /fill="none" stroke="currentColor" stroke-width="2"/.test(icon) && !/#f97316|#fbbf24|#0b0b10/.test(icon), icon.slice(-300))
ok('no page errors', !errs.length, errs)

await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
