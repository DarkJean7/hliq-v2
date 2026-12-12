// The Close Position modal's typed amount, in the real app. "let the user prompt the amount of
// tokens or $ value to sell".
//
// What a source assertion cannot show: that typing tokens or dollars moves the slider and the
// "Closing … · Est. value …" line to match, that the unit button converts what is in the box,
// that the slider and presets take back over and refill the box, that asking for more than the
// position closes the position (and says so), and that an empty or zero amount cannot be sent.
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

const MIDS = { BTC: '90000', PURR: '0.05' }
const UNIVERSE = Object.keys(MIDS).map(name => ({ name, szDecimals: 0, maxLeverage: 10 }))
const CTX = UNIVERSE.map(u => { const px = MIDS[u.name]; return { funding: '0', openInterest: '0', prevDayPx: px, dayNtlVlm: '0', premium: '0', oraclePx: px, markPx: px, midPx: px, impactPxs: [px, px] } })
const HL = { meta: { universe: UNIVERSE }, metaAndAssetCtxs: [{ universe: UNIVERSE }, CTX], perpDexs: [null], allMids: MIDS,
  spotMeta: { tokens: [], universe: [] }, spotMetaAndAssetCtxs: [{ tokens: [], universe: [] }, []] }

const errs = []
const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } })
try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
await ctx.route('**/api/**', r => r.fulfill({ status: 503, body: 'offline in test' }))
await ctx.route(HL_HOST, (route) => {
  let b = {}
  try { b = JSON.parse(route.request().postData() || '{}') } catch {}
  return route.fulfill({ status: 200, contentType: 'application/json', json: b.type in HL ? HL[b.type] : [] })
})
const p = await ctx.newPage()
p.on('pageerror', e => errs.push(e.message))

await p.goto(URL, { waitUntil: 'domcontentloaded' })
await p.evaluate(() => {
  localStorage.clear()
  localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1')
  localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1')
})
await p.reload({ waitUntil: 'domcontentloaded' })
await waitFor(p, 'boot', () => !!window.__openCloseModal && !!window.__goPaper)
await p.evaluate(() => window.__goPaper())
await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))

// A 1,500 PURR long at $0.05: $75 of it.
await p.evaluate(() => window.__openCloseModal('PURR', 'LONG', '1500', '0.05'))
await waitFor(p, 'the modal', () => document.getElementById('closeModal')?.classList.contains('open'))

const read = () => p.evaluate(() => ({
  box:    document.getElementById('closeAmtInput').value,
  unit:   document.getElementById('closeAmtUnit').textContent,
  pct:    document.getElementById('closePctDisplay').textContent,
  slider: document.getElementById('closeSlider').value,
  sz:     document.getElementById('closeSzDisplay').textContent.replace(/,/g, ''),
  val:    document.getElementById('closeValDisplay').textContent,
  over:   document.getElementById('closeAmtInput').classList.contains('over'),
  off:    document.getElementById('closeModalConfirm').disabled,
}))
const type = async (v) => { await p.fill('#closeAmtInput', ''); if (v !== '') await p.type('#closeAmtInput', v) }

console.log('\n-- opens at the whole position, in tokens --')
let r = await read()
t('the box shows the whole size', r.box, '1500')
t('in the coin', r.unit, 'PURR')
t('can be sent', r.off, false)

console.log('\n-- typing tokens --')
await type('615')
r = await read()
t('closes exactly what was typed', r.sz.startsWith('615'), true)
t('worth that at mark', r.val, '$30.75')
t('the percent says how much of the position that is', r.pct, '41%')
t('and the slider follows', r.slider, '41')

console.log('\n-- typing dollars --')
await p.click('#closeAmtUnit')
r = await read()
t('the unit button switches to USD', r.unit, 'USD')
t('and converts what was in the box', r.box, '30.75')
await type('10')
r = await read()
t('$10 is 200 PURR at $0.05', r.sz.startsWith('200'), true)
t('worth $10', r.val, '$10.00')
t('13.3% of the position', r.pct, '13.3%')

console.log('\n-- more than the position --')
await type('500')
r = await read()
t('closes the whole position, no more', r.sz.startsWith('1500'), true)
t('and marks the box', r.over, true)

console.log('\n-- nothing to close --')
await type('0')
t('zero cannot be sent', (await read()).off, true)
await type('5')
t('a real amount can again', (await read()).off, false)

console.log('\n-- the slider and presets take back over --')
await p.click('.close-preset-btn >> text=50%')
r = await read()
t('50% is 750 PURR', r.sz.startsWith('750'), true)
t('the box is refilled, still in USD', r.box, '37.50')
t('the marked box is cleared', r.over, false)
await p.click('#closeAmtUnit')
t('back in tokens it reads 750', (await read()).box, '750')

console.log('\n-- reopened, it starts over --')
await p.evaluate(() => window.__openCloseModal('PURR', 'LONG', '1500', '0.05'))
r = await read()
t('whole position, in tokens again', [r.box, r.unit, r.pct], ['1500', 'PURR', '100%'])

t('no page errors', errs, [])
await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
