// Visiting someone else's paper account in the whole app, read-only (src/paperview.js, paper.js's
// visited slot). "make paper accounts visitable just like real accounts … full trade history
// public too".
//
// Hermetic: this device has its own paper account (holding SOL). Visiting "Alice" (holding ADA,
// with 120 trades) shows HER account across the app, under a "Viewing … read only" banner; none
// of it is written to this device or sent to the paper sync; Back returns to the account it came
// from, untouched. A name with nothing to visit yet falls back to the summary sheet.
// Run:  npm run test:browser        (expects a dev server; pass --port=NNNN)
import { chromium } from 'playwright'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i
let pass = 0, fail = 0
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log('  ' + (c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' → ' + JSON.stringify(x).slice(0, 300))) }
const waitFor = async (p, label, fn, arg, ms = 25000) => {
  const t0 = Date.now()
  for (;;) {
    try { if (await p.evaluate(fn, arg)) return true } catch {}
    if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false }
    await p.waitForTimeout(200)
  }
}
const UNIVERSE = ['BTC', 'SOL', 'ADA', 'HYPE'].map(name => ({ name, szDecimals: 2, maxLeverage: 20 }))
const MIDS = { BTC: '100', SOL: '110', ADA: '0.25', HYPE: '86' }
const HL = {
  allMids: MIDS, meta: { universe: UNIVERSE }, spotMeta: { tokens: [], universe: [] }, perpDexs: [null], allPerpMetas: [{ universe: UNIVERSE }],
  metaAndAssetCtxs: [{ universe: UNIVERSE }, UNIVERSE.map(u => ({ funding: '0', openInterest: '0', prevDayPx: MIDS[u.name], dayNtlVlm: '0', premium: '0', oraclePx: MIDS[u.name], markPx: MIDS[u.name], midPx: MIDS[u.name], impactPxs: [MIDS[u.name], MIDS[u.name]] }))],
  candleSnapshot: [], outcomeMeta: {},
}
const pos = (coin, szi, entryPx) => ({ coin, szi, entryPx, margin: Math.abs(szi * entryPx) / 5, leverage: 5, isIsolated: false })
const own = JSON.stringify({ balance: 1000, positions: [pos('SOL', 1, 100)], orders: [], fills: [], equity: [], deposited: 1000, ledger: [], nextOid: 1000, created: Date.now() })
const now = Date.now()
const ALICE = { balance: 2400, positions: [pos('ADA', 4000, 0.2)], orders: [{ oid: 9001, coin: 'HYPE', isBuy: true, sz: 1, limitPx: 80, reduceOnly: false, isTrigger: false, timestamp: now - 6e5 }],
  fills: Array.from({ length: 120 }, (_, i) => ({ coin: 'BTC', side: i % 2 ? 'A' : 'B', px: '100', sz: '0.1', time: now - (i + 1) * 36e5, tid: 'a' + i, oid: 5000 + i, closedPnl: i % 2 ? '1.5' : '0', fee: '0.01', startPosition: i % 2 ? '0.1' : '0', dir: i % 2 ? 'Close Long' : 'Open Long', crossed: true, hash: '0x0' })),
  equity: Array.from({ length: 30 }, (_, i) => [now - (30 - i) * 864e5, 2000 + i * 13]), deposited: 2000, ledger: [], funding: [], created: now - 40 * 864e5, nextOid: 9002 }

for (const [label, opts] of [['mobile', { viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true }], ['desktop', { viewport: { width: 1500, height: 950 } }]]) {
  console.log('\n-- ' + label + ' --')
  const browser = await chromium.launch()
  const ctx = await browser.newContext(opts)
  try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
  const synced = []
  await ctx.route('**/api/**', r => r.fulfill({ status: 503, body: 'offline in test' }))
  await ctx.route('**/paper/sync', r => { try { synced.push(JSON.parse(r.request().postData() || '{}')) } catch {} return r.fulfill({ status: 503, contentType: 'application/json', json: { ok: false } }) })
  await ctx.route(/\/paper-view\?/, r => {
    const name = new URL(r.request().url()).searchParams.get('name')
    return name === 'Alice'
      ? r.fulfill({ status: 200, contentType: 'application/json', json: { ok: true, name: 'Alice', store: ALICE } })
      : r.fulfill({ status: 404, contentType: 'application/json', json: { ok: false, error: 'not visitable yet', board: true } })
  })
  await ctx.route(/\/paper-board\/one\?/, r => r.fulfill({ status: 200, contentType: 'application/json', json: { ok: true, row: { name: 'Bob', equity: 1100, pnl: 100, positions: [], openOrders: [] }, fills: [] } }))
  await ctx.route(HL_HOST, (route) => {
    let b = {}
    try { b = JSON.parse(route.request().postData() || '{}') } catch {}
    return route.fulfill({ status: 200, contentType: 'application/json', json: HL[b.type] ?? {} })
  })
  const p = await ctx.newPage()
  const errs = []
  p.on('pageerror', e => errs.push(e.message))
  await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
  await p.evaluate((own) => {
    localStorage.clear()
    localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1')
    localStorage.setItem('hliq_paper_accts', JSON.stringify([{ slot: 'mine1', name: 'My Paper', createdAt: 1 }]))
    localStorage.setItem('hliq_paper_s_mine1', own)
    localStorage.setItem('hliq_paper_slot', 'mine1')
  }, own)
  await p.reload({ waitUntil: 'domcontentloaded' })
  await waitFor(p, 'boot', () => !!window.__goPaper && !!window.__paperVisitApp)
  await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
  await p.evaluate(() => window.__goPaper('mine1'))
  const leaf = (c) => [...document.querySelectorAll('*')].some(e => e.offsetParent && e.childElementCount === 0 && e.textContent.trim() === c)
  await waitFor(p, 'my SOL', leaf, 'SOL')
  const mine = await p.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter(k => k.startsWith('hliq_paper')).map(k => [k, localStorage.getItem(k)])))

  await p.evaluate(() => window.__paperVisitApp('Alice'))
  await waitFor(p, 'the banner', () => /Viewing\s+Alice/.test(document.getElementById('pvisitBanner')?.innerText ?? ''))
  ok(`${label}: a "Viewing Alice · paper — read only" banner, with Back`, await p.evaluate(() => { const b = document.getElementById('pvisitBanner'); return !!b && /read only/i.test(b.innerText) && /Back/.test(b.innerText) }))
  await waitFor(p, 'her ADA', leaf, 'ADA')
  ok(`${label}: her position is on screen, mine is not`, await p.evaluate(leaf, 'ADA') && !(await p.evaluate(leaf, 'SOL')))
  ok(`${label}: the header names her account`, await p.evaluate(() => /Alice/.test(document.body.innerText)))
  // Wait past a paper tick and a sync round: nothing of hers is written here or sent anywhere.
  await p.waitForTimeout(6000)
  const after = await p.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter(k => k.startsWith('hliq_paper')).map(k => [k, localStorage.getItem(k)])))
  ok(`${label}: nothing written to this device (my account, its slot, no visited key)`, JSON.stringify(after) === JSON.stringify(mine), Object.keys(after))
  const sent = synced.flatMap(b => [...Object.keys(b.push ?? {}), b.hold]).filter(Boolean)
  ok(`${label}: her account is never synced or leased from here`, !sent.some(k => /visit/i.test(k)) && !synced.some(b => JSON.stringify(b.push ?? {}).includes('9001')), sent)

  await p.evaluate(() => window.__paperVisitEnd())
  await waitFor(p, 'my SOL again', leaf, 'SOL')
  ok(`${label}: Back returns to my own account, as it was`, await p.evaluate(leaf, 'SOL') && !(await p.evaluate(() => !!document.getElementById('pvisitBanner'))))
  ok(`${label}: still my slot`, await p.evaluate(() => localStorage.getItem('hliq_paper_slot')) === 'mine1')

  // Nothing to visit yet: the summary sheet, as before.
  await p.evaluate(() => window.__paperVisitApp('Bob'))
  await waitFor(p, 'the sheet', () => document.getElementById('paperVisitOv')?.style.display === 'flex')
  ok(`${label}: an account with nothing to visit yet opens its summary sheet`, await p.evaluate(() => document.getElementById('paperVisitOv')?.style.display === 'flex' && !document.getElementById('pvisitBanner')))
  ok(`${label}: no page errors`, !errs.length, errs)
  await browser.close()
}
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
