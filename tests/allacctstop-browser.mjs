// Stopping a bot from All Accounts: "the user's browser is what holds the keys. so then make 'all
// accounts' be able to cancel strategies (currently is only possible … in individual accounts) …
// make it possible in desktop too". Three wallets: Main runs a Grid, Bot runs a DCA, Cold runs a
// Trend but has no agent key on this device. On the phone's Strats tab and the desktop's, every
// running bot is listed with Stop; pressing it (and confirming) sends /api/stop for THAT wallet,
// logged in with THAT wallet's key — never the "__all_accounts__" sentinel. Cold is refused here,
// with the reason, and nothing is sent for it.
// Hermetic: the exchange and our server are stubbed.
// Run:  npm run test:browser   (expects a dev server; --port=NNNN)
import { chromium } from 'playwright'
import { privateKeyToAccount } from 'viem/accounts'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i
const A = '0xaa7ad5fa4d99d9bf3397232df7f4523853538159', B = '0xbb11223344556677889900aabbccddeeff001122', C = '0xcc11223344556677889900aabbccddeeff001133'
const KA = '0x' + '11'.repeat(32), KB = '0x' + '22'.repeat(32)
let pass = 0, fail = 0
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log('  ' + (c ? 'PASS ' : 'FAIL ') + n + (c ? '' : ' → ' + JSON.stringify(x).slice(0, 400))) }
const until = async (label, fn, ms = 30000) => {
  const t0 = Date.now()
  for (;;) { try { if (await fn()) return true } catch {} if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false } await new Promise(r => setTimeout(r, 200)) }
}

const now = Date.now()
const UNI = [{ name: 'ETH', szDecimals: 4, maxLeverage: 25 }]
const M0 = { accountValue: '1000', totalNtlPos: '0', totalRawUsd: '1000', totalMarginUsed: '0' }
const ST = { marginSummary: M0, crossMarginSummary: M0, crossMaintenanceMarginUsed: '0', withdrawable: '1000', assetPositions: [], time: now }
const WIN = { accountValueHistory: [], pnlHistory: [], vlm: '0' }
const CTX = { funding: '0', openInterest: '0', prevDayPx: '3000', dayNtlVlm: '0', premium: '0', oraclePx: '3000', markPx: '3000', midPx: '3000', impactPxs: ['3000', '3000'] }
const HL = {
  clearinghouseState: ST, spotClearinghouseState: { balances: [] }, allMids: { ETH: '3000' },
  frontendOpenOrders: [], userFills: [], userFillsByTime: [], userFunding: [], userNonFundingLedgerUpdates: [], subAccounts: [], candleSnapshot: [],
  extraAgents: [], allPerpMetas: [{ universe: UNI }], perpDexs: [null], outcomeMeta: {},
  portfolio: ['day', 'week', 'month', 'allTime'].map(w => [w, WIN]),
  webData2: { clearinghouseState: ST, openOrders: [], agentAddress: null },
  meta: { universe: UNI }, spotMeta: { tokens: [], universe: [] }, metaAndAssetCtxs: [{ universe: UNI }, [CTX]],
}
const agentOf = { [A.toLowerCase()]: privateKeyToAccount(KA).address, [B.toLowerCase()]: privateKeyToAccount(KB).address }
HL.extraAgents = []

async function run(label, opts) {
  console.log(`\n-- ${label} --`)
  // What the server is running, per wallet; a stop takes it off.
  const running = { [A.toLowerCase()]: ['grid:HYPE'], [B.toLowerCase()]: ['dca'], [C.toLowerCase()]: ['trend'] }
  const stops = [], logins = [], acts = []
  // Bot's DCA starts paused; pause/resume move it, as the server would.
  const paused = { [B.toLowerCase()]: { 'dca:': true } }
  const browser = await chromium.launch()
  const ctx = await browser.newContext(opts)
  try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
  await ctx.route('**/api/**', (route) => {
    const u = new URL(route.request().url()), path = u.pathname
    let b = {}
    try { b = JSON.parse(route.request().postData() || '{}') } catch {}
    const j = (json) => route.fulfill({ status: 200, contentType: 'application/json', json })
    if (path === '/api/status/all') { const want = (u.searchParams.get('addrs') || '').split(','); return j(Object.fromEntries(Object.entries(running).filter(([a]) => want.includes(a)))) }
    if (path === '/api/auth/nonce') return j({ nonce: 'n1' })
    if (path === '/api/auth/login') { logins.push(String(b.address).toLowerCase()); return j({ token: 'tok-' + String(b.address).toLowerCase(), exp: Date.now() + 3600e3 }) }
    if (path === '/api/status') { const a = String(u.searchParams.get('address')).toLowerCase(); return j({ _paused: { ...(paused[a] ?? {}) }, _instances: {}, _configs: {} }) }
    if (path === '/api/pause' || path === '/api/resume' || path === '/api/restart') {
      const act = path.slice(5), a = String(b.address).toLowerCase(), k = `${b.type}:${b.instance ?? ''}`
      acts.push({ act, ...b, auth: route.request().headers().authorization ?? null })
      if (act === 'pause') (paused[a] ??= {})[k] = true
      if (act === 'resume' && paused[a]) delete paused[a][k]
      return j({ ok: true })
    }
    if (path === '/api/stop') {
      stops.push({ ...b, auth: route.request().headers().authorization ?? null })
      const a = String(b.address).toLowerCase()
      if (running[a]) running[a] = running[a].filter(x => x !== (b.instance ? `${b.type}:${b.instance}` : b.type))
      return j({ ok: true })
    }
    return route.fulfill({ status: 503, body: 'offline in test' })
  })
  await ctx.route(HL_HOST, (route) => {
    let b = {}
    try { b = JSON.parse(route.request().postData() || '{}') } catch {}
    return route.fulfill({ status: 200, contentType: 'application/json', json: HL[b.type] ?? {} })
  })
  const p = await ctx.newPage()
  const errs = []
  p.on('pageerror', e => errs.push(e.message))
  await p.goto(`http://localhost:${port}/app`, { waitUntil: 'domcontentloaded' })
  await p.evaluate(({ A, B, C, KA, KB }) => {
    localStorage.clear()
    localStorage.setItem('hliq_lang', 'en'); localStorage.setItem('hliq_onboard_done', '1'); localStorage.setItem('hliq_lang_chosen', '1'); localStorage.setItem('hliq_onboard_welcomed_v1', '1')
    localStorage.setItem('hliq_agent_key_' + A.toLowerCase(), KA)
    localStorage.setItem('hliq_agent_key_' + B.toLowerCase(), KB)
    localStorage.setItem('savedWallets', JSON.stringify([{ addr: A, label: 'Main' }, { addr: B, label: 'Bot' }, { addr: C, label: 'Cold' }]))
  }, { A, B, C, KA, KB })
  await p.reload({ waitUntil: 'domcontentloaded' })
  await until('boot', () => p.evaluate(() => !!window.loadDashboard && !!window.__goAllAccounts))
  await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
  await p.evaluate((a) => { document.getElementById('walletInput').value = a; return window.loadDashboard() }, A)
  await until('the account', () => p.evaluate(() => document.getElementById('dashboard')?.classList.contains('active')))
  await p.evaluate(() => window.__goAllAccounts())
  await until('the combined view', () => p.evaluate(() => localStorage.getItem('walletAddr') === '__all_accounts__'), 45000)
  await p.evaluate(() => { document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()); window.__mobMoreTab && innerWidth < 900 ? window.__mobMoreTab('strategies') : window.switchTab('strategies', null) })

  const scope = opts.isMobile ? '#mobileView' : '#deskAllAcctBots'
  const rows = () => p.evaluate((s) => [...document.querySelectorAll(`${s} [data-aa-stop]`)].filter(b => b.offsetParent !== null).map(b => b.dataset.aaStop), scope)
  await until('the running list', async () => (await rows()).length === 3, 30000)
  const r0 = await rows()
  ok(`${label}: every wallet's running bot is listed, each with Stop`, r0.length === 3 && r0.some(r => r.startsWith(A + '|grid|HYPE')) && r0.some(r => r.startsWith(B + '|dca|')) && r0.some(r => r.startsWith(C + '|trend|')), r0)

  // "similar to single accounts": grouped by wallet; Restart, Pause/Resume, Stop, Logs on each.
  await until('the paused state', () => p.evaluate(({ s, B }) => !!document.querySelector(`${s} [data-aa-bot^="${B}|dca"][data-paused]`), { s: scope, B }))
  const shape = await p.evaluate(({ s, A, B, C }) => {
    const el = document.querySelector(s), bot = (x) => el.querySelector(`[data-aa-bot^="${x}"]`)
    const acts = (x) => [...bot(x).querySelectorAll('button')].map(b => (b.dataset.aaAct || (b.dataset.aaStop ? 'stop' : b.textContent.trim().toLowerCase())) + (b.disabled ? '-off' : ''))
    return { wallets: [...el.querySelectorAll('.aa-wallet-h .notranslate')].map(x => x.textContent),
      main: acts(A + '|grid|HYPE'), bot: acts(B + '|dca'), cold: acts(C + '|trend'),
      botPaused: /paused/.test(bot(B + '|dca').textContent), coldNote: /no agent key/.test(el.querySelector(`[data-aa-bot^="${C}"]`).closest('.aa-wallet').textContent) }
  }, { s: scope, A, B, C })
  ok(`${label}: grouped by wallet, each bot with Restart, Pause/Resume, Stop and Logs; a keyless wallet can only Stop`, shape, {
    wallets: ['Bot', 'Cold', 'Main'], main: ['restart', 'pause', 'stop', 'logs'], bot: ['restart', 'resume', 'stop', 'logs'], cold: ['restart-off', 'pause-off', 'stop', 'logs'], botPaused: true, coldNote: true })
  await p.click(`${scope} [data-aa-bot^="${A}|grid|HYPE"] [data-aa-act="pause"]`)
  await until('the pause', () => acts.length === 1)
  ok(`${label}: Pause goes to that wallet, as that wallet, by instance`, acts[0], { act: 'pause', type: 'grid', address: A, instance: 'HYPE', auth: 'Bearer tok-' + A.toLowerCase() })
  await until('it shows paused', () => p.evaluate(({ s, A }) => !!document.querySelector(`${s} [data-aa-bot^="${A}|grid|HYPE"][data-paused] [data-aa-act="resume"]`), { s: scope, A }))
  ok(`${label}: the row turns paused, with Resume`, true)
  await p.click(`${scope} [data-aa-bot^="${B}|dca"] [data-aa-act="resume"]`)
  await until('the resume', () => acts.length === 2)
  ok(`${label}: Resume, as the other wallet`, acts[1]?.act === 'resume' && acts[1].address === B && acts[1].auth === 'Bearer tok-' + B.toLowerCase(), acts[1])
  await until('it shows running', () => p.evaluate(({ s, B }) => !!document.querySelector(`${s} [data-aa-bot^="${B}|dca"]:not([data-paused]) [data-aa-act="pause"]`), { s: scope, B }))
  await p.click(`${scope} [data-aa-bot^="${A}|grid|HYPE"] [data-aa-act="restart"]`)
  await until('the restart', () => acts.length === 3)
  ok(`${label}: Restart, by instance, no confirm needed`, acts[2]?.act === 'restart' && acts[2].instance === 'HYPE' && acts[2].address === A, acts[2])

  // Cancel first: nothing is sent.
  await p.click(`${scope} [data-aa-stop^="${B}|dca"]`)
  await until('the confirm', () => p.evaluate(() => !!document.getElementById('_acN')))
  ok(`${label}: Stop asks first, naming the bot and its wallet`, await p.evaluate(() => /DCA/.test(document.getElementById('_acY')?.closest('div')?.parentElement?.innerText ?? '') && /Bot/.test(document.getElementById('_acY')?.closest('div')?.parentElement?.innerText ?? '')))
  await p.click('#_acN')
  ok(`${label}: Cancel sends nothing`, stops.length === 0, stops)

  await p.click(`${scope} [data-aa-stop^="${B}|dca"]`)
  await until('the confirm', () => p.evaluate(() => !!document.getElementById('_acY')))
  await p.click('#_acY')
  await until('the stop', () => stops.length === 1)
  ok(`${label}: the stop is for that wallet, signed in with that wallet`, stops[0]?.address?.toLowerCase() === B.toLowerCase() && stops[0].type === 'dca' && stops[0].auth === 'Bearer tok-' + B.toLowerCase(), stops)
  ok(`${label}: no login for the sentinel or another wallet`, logins.every(a => a === B.toLowerCase() || a === A.toLowerCase()) && !logins.some(a => /all_accounts/.test(a)), logins)
  await until('the row goes', async () => !(await rows()).some(r => r.startsWith(B + '|')))
  ok(`${label}: the stopped bot leaves the list, the others stay`, (await rows()).length === 2, await rows())

  // Main's grid has an instance.
  await p.click(`${scope} [data-aa-stop^="${A}|grid|HYPE"]`)
  await until('the confirm', () => p.evaluate(() => !!document.getElementById('_acY')))
  await p.click('#_acY')
  await until('the second stop', () => stops.length === 2)
  ok(`${label}: an instance is stopped by name`, stops[1]?.address?.toLowerCase() === A.toLowerCase() && stops[1].type === 'grid' && stops[1].instance === 'HYPE' && stops[1].auth === 'Bearer tok-' + A.toLowerCase(), stops[1])

  // Cold has no key here: told why, nothing sent.
  await p.click(`${scope} [data-aa-stop^="${C}|trend"]`)
  await until('the explanation', () => p.evaluate(() => /no agent key on this device/i.test(document.body.innerText)))
  ok(`${label}: a wallet with no key on this device is refused, with the reason`, stops.length === 2, stops)
  ok(`${label}: no page errors`, !errs.length, errs)
  await browser.close()
}

await run('phone', { viewport: { width: 430, height: 930 }, isMobile: true, hasTouch: true })
await run('desktop', { viewport: { width: 1500, height: 950 } })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
