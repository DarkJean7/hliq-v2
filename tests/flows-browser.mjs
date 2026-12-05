// Research → Whale Flows (src/flowsview.js), in the real app, both shells.
// "can we add data like this?" → "do 3 and 2, put it in research": known Hyperliquid accounts'
// net flow, and known on-chain BTC wallets'. Hermetic: /whale-flows and Hyperliquid are stubbed.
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
    await p.waitForTimeout(150)
  }
}

const now = Date.now(), H = 3600e3
const A = '0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00', B = '0xdfc24b077bc1425ad1dea75bcb6f8158e10df303', C = '0x8def9f50456c6c4e37fa5d3d57f108ed23992dae'
const fl = (net, coins, partial = false, from = now - 24 * H) => ({ from, to: now, partial, net, coins })
const FLOWS = {
  at: now, hlAt: now - 2 * 60e3, btcAt: now - 5 * 60e3, btcPx: 50000,
  hl: [
    { addr: A, name: 'Wintermute', tag: 'Market maker', src: 'crypto.news', url: 'https://example.com/a', since: now - 8 * 86400e3, stale: false,
      flows: { '24h': fl(-12_300_000, [{ coin: 'BTC', dSz: -250, px: 50000, usd: -12_500_000 }, { coin: 'ETH', dSz: 100, px: 2000, usd: 200_000 }]), '7d': fl(5_000_000, [{ coin: 'BTC', dSz: 100, px: 50000, usd: 5_000_000 }]) } },
    { addr: B, name: 'HLP', tag: 'Protocol vault', src: 'Trading Strategy', url: 'https://example.com/b', since: now - 3 * H, stale: true,
      flows: { '24h': fl(800_000, [{ coin: 'HYPE', dSz: 20000, px: 40, usd: 800_000 }], true, now - 3 * H), '7d': fl(800_000, [{ coin: 'HYPE', dSz: 20000, px: 40, usd: 800_000 }], true, now - 3 * H) } },
    { addr: C, name: 'Loracle', tag: 'Trader', src: 'Bitget News', url: 'https://example.com/c', since: null, stale: false, flows: null },
  ],
  coins: { '24h': [{ coin: 'BTC', usd: -12_500_000, buyers: 0, sellers: 1 }, { coin: 'HYPE', usd: 800_000, buyers: 1, sellers: 0 }], '7d': [{ coin: 'BTC', usd: 5_000_000, buyers: 1, sellers: 0 }] },
  btc: [
    { addr: '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo', name: 'Binance', tag: 'Exchange · cold wallet', note: 'Labelled by Arkham.', src: 'Crypto Briefing', url: 'https://example.com/d', bal: 248597.59,
      flows: { '24h': { in: 0, out: 1200, net: -1200, txs: 3, partial: false }, '7d': { in: 10, out: 1200, net: -1190, txs: 9, partial: true } } },
  ],
}

const browser = await chromium.launch()
for (const [label, opts] of [['mobile', { viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true }], ['desktop', { viewport: { width: 1500, height: 950 } }]]) {
  console.log('\n-- ' + label + ' --')
  const ctx = await browser.newContext(opts)
  try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
  await ctx.route('**/api/**', r => r.fulfill({ status: 503, body: 'offline in test' }))
  let asked = 0
  await ctx.route(/\/whale-flows$/, r => { asked++; return r.fulfill({ status: 200, contentType: 'application/json', json: FLOWS }) })
  await ctx.route(HL_HOST, r => r.fulfill({ status: 200, contentType: 'application/json', json: [] }))
  const p = await ctx.newPage()
  const errs = []
  p.on('pageerror', e => errs.push(e.message))
  await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
  await p.evaluate(() => { localStorage.clear(); localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1') })
  await p.reload({ waitUntil: 'domcontentloaded' })
  await waitFor(p, 'boot', () => !!window.__goPaper && !!window.__openFlows)
  await p.evaluate(() => window.__goPaper())
  await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
  if (label === 'mobile') {
    ok('mobile: the More drawer lists it under Research', await p.evaluate(() => [...document.querySelectorAll('#mobMoreDrawer button')].some(b => /Whale Flows/.test(b.textContent) && /__openFlows/.test(b.getAttribute('onclick')))))
    await p.evaluate(() => window.__openFlows())
  } else {
    ok('desktop: the Research menu lists it', await p.evaluate(() => [...document.querySelectorAll('.nav-group[data-group="research"] .nav-tab')].some(b => /Whale Flows/.test(b.textContent))))
    await waitFor(p, 'the dashboard', () => document.getElementById('dashboard')?.classList.contains('active'))
    await p.evaluate(() => window.switchTab('flows'))
  }
  const R = label === 'mobile' ? '#flowsOverlay' : '#deskFlows'
  await waitFor(p, 'the rows', (r) => document.querySelectorAll(`${r} .wf-row`).length >= 4, R)
  const v = await p.evaluate((r) => {
    const el = document.querySelector(r), txt = el.innerText
    const rows = [...el.querySelectorAll('.wf-row')]
    return { visible: el.getBoundingClientRect().height > 200, rows: rows.length, warns: /Net flow, not sales/.test(txt), first: rows[0]?.querySelector('.wf-name b')?.textContent,
      firstNeg: rows[0]?.querySelector('.wf-net')?.classList.contains('neg'), net: rows[0]?.querySelector('.wf-net')?.textContent.trim().split(' ')[0],
      partial: /since 3 h ago/.test(txt), stale: /last read failed/.test(txt), collecting: /collecting/.test(txt),
      sold: /\bsold\b/i.test([...el.querySelectorAll('.wf-net, .wf-chip')].map(n => n.textContent).join(' ')),
      btcRow: /Binance/.test(txt) && /−1,200 BTC/.test(txt) && /−\$60\.00M/.test(txt) && /holds 248,598 BTC/.test(txt),
      mempool: !!el.querySelector('a[href="https://mempool.space/address/34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo"]'),
      wide: el.scrollWidth > innerWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1 }
  }, R)
  ok(`${label}: it opens, with the net-flow warning before any figure`, v.visible && v.warns, v)
  ok(`${label}: largest mover first, signed and coloured`, v.first === 'Wintermute' && v.firstNeg && v.net === '−$12.30M', v)
  ok(`${label}: a window not watched in full says since when; a failed read and a new account say so`, v.partial && v.stale && v.collecting, v)
  ok(`${label}: figures never say "sold"`, !v.sold, v)
  ok(`${label}: the on-chain row: net BTC, its dollars, the balance, a mempool.space link`, v.btcRow && v.mempool, v)
  ok(`${label}: nothing wider than the screen`, !v.wide, v)
  // 7d
  await p.click(`${R} [data-wf="win"][data-win="7d"]`)
  await waitFor(p, '7d', (r) => document.querySelector(`${r} [data-win="7d"]`)?.classList.contains('on'), R)
  ok(`${label}: 7d shows the 7-day figures, and a partial on-chain window says so`, await p.evaluate((r) => { const t = document.querySelector(r).innerText; return /\+\$5\.00M/.test(t) && /partial/.test(t) && /−1,190 BTC/.test(t) }, R))
  await p.click(`${R} [data-wf="win"][data-win="24h"]`)
  // Visit
  await p.evaluate(() => { window.__visited = null; window.__lbVisitWallet = (a) => { window.__visited = a } })
  await p.click(`${R} .wf-name[data-addr="${A}"]`)
  ok(`${label}: a name opens that account`, await p.evaluate((a) => window.__visited === a, A))
  if (label === 'mobile') {
    await p.evaluate(() => window.__openFlows())
    await p.click('#flowsOverlay [data-wf="close"]')
    ok('mobile: × closes it', await p.evaluate(() => getComputedStyle(document.getElementById('flowsOverlay')).display === 'none'))
  }
  ok(`${label}: one request`, asked >= 1 && asked <= 2, asked)
  ok(`${label}: no page errors`, !errs.length, errs)
  if (process.argv.includes('--shot')) { if (label === 'mobile') await p.evaluate(() => window.__openFlows()); await p.screenshot({ path: `flows-${label}.png`, fullPage: label === 'desktop' }) }
  await ctx.close()
}
await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
