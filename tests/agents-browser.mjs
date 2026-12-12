// The Agent Arena (src/agentsview.js), in the real app, both shells.
//
// Asked for: "lets add trading agents in paper trading" → "go with 1 + 3, shared": an Oracle agent
// and simple personas, each on its own paper account, a shared board, a journal per agent, and
// buy-and-hold BTC as the benchmark. The board ranks by return; colours follow the agent; a card
// opens to its rules, positions and journal; the chart shows every agent with a hover readout.
//
// Hermetic: /agents-data and Hyperliquid are stubbed.
// Run:  npm run test:browser        (expects a dev server; pass --port=NNNN)
import { chromium, devices } from 'playwright'
import { AGENTS } from '../src/agents.js'
import { rektAgent, DEFAULT_CONFIG, STOPS, HORIZONS } from '../src/rekt.js'

const port = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || '5175'
const URL  = `http://localhost:${port}/app`
const SHOT = (process.argv.find(a => a.startsWith('--shot=')) || '').split('=')[1] || ''
const HL_HOST = /^https?:\/\/[a-z0-9.-]*hyperliquid[a-z0-9.-]*\.xyz\//i

let pass = 0, fail = 0
const t = (n, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${n}${ok ? '' : ` → ${JSON.stringify(got)} (wanted ${JSON.stringify(want)})`}`)
}
/**
 * Wait until the chart has stopped moving.
 *
 * Pressing a bot's highlight button scrolls the chart into view, smoothly, and Playwright will
 * not click an element that is still travelling -- it retries for 30s and then times out. Waiting
 * on the rectangle rather than on a fixed sleep: how long a smooth scroll takes is the browser's
 * business, not ours, and a sleep long enough for a slow machine is wasted on every other run.
 */
const settle = async (p) => {
  await p.waitForFunction(() => {
    const r = document.querySelector('#agentArena .ag-chart')?.getBoundingClientRect()
    if (!r) return true
    const was = window.__agSettle
    window.__agSettle = r.top
    return was != null && Math.abs(was - r.top) < 0.5
  }, null, { timeout: 8000 }).catch(() => {})
  await p.evaluate(() => { delete window.__agSettle })
}

const waitFor = async (p, label, fn, arg, ms = 25000) => {
  const t0 = Date.now()
  for (;;) {
    try { if (await p.evaluate(fn, arg)) return true } catch {}
    if (Date.now() - t0 > ms) { console.log('  (timed out waiting for ' + label + ')'); return false }
    await p.waitForTimeout(150)
  }
}

// Returns chosen so the board order differs from the AGENTS order: momentum first, hodl third.
const NOW = Date.now(), H = 3600e3
const RET = { oracle: 1.5, momentum: 6.2, dip: -3.1, funding: 0.4, hodl: 2.0, rekt01: 3.0 }
const SUMMARY = {
  at: NOW - 60e3, started: NOW - 48 * H,
  // The six this suite was written around; the bots added since (Scalper, Bull, Bear, Breakout)
  // are tested on their own rules in suites/newbots.test.mjs and change nothing on this screen.
  agents: [...AGENTS, rektAgent].filter(a => a.id in RET).map(a => {
    const end = 1000 * (1 + RET[a.id] / 100)
    const curve = Array.from({ length: 49 }, (_, i) => [NOW - (48 - i) * H, 1000 + (end - 1000) * i / 48])
    return {
      id: a.id, name: a.name, color: a.color, blurb: a.blurb, lev: a.lev, max: a.max, every: a.every, baseline: !!a.baseline,
      ...(a.id === 'momentum' ? { since: Date.UTC(2026, 10, 20, 12) } : {}),   // the others: no field, an older summary
      equity: end, start: 1000, ret: RET[a.id], maxDD: a.id === 'dip' ? 4.2 : 0, trades: a.id === 'momentum' ? 4 : 0, wins: a.id === 'momentum' ? 3 : 0,
      positions: a.id === 'momentum' ? [{ coin: 'SOL', szi: 3.2, entryPx: 150, mark: 155, upnl: 16, lev: 2, value: 496, liq: 80.5, margin: 248, cross: true, funding: -0.42 }, { coin: 'DOGE', szi: -2000, entryPx: 0.2, mark: 0.19, upnl: 20, lev: 2, value: 380, liq: null, margin: 190, cross: true, funding: 0.1 }] : [],
      realized: a.id === 'momentum' ? 45.5 : 0, cash: 300,
      stops: a.id === 'momentum' ? [{ coin: 'SOL', px: 132 }, { coin: 'SOL', px: 180, tp: true }] : [],
      last: NOW - 2 * H, next: NOW + 22 * H, curve,
      ...(a.personal ? { personal: true, hidden: false, config: DEFAULT_CONFIG, learn: {
        since: NOW - 48 * H, weights: { oracle: 0.4, momentum: 0.3, reversion: 0.1, funding: 0.2 }, trades: 3, pending: 420,
        hist: Array.from({ length: 9 }, (_, i) => [NOW - (8 - i) * 6 * H, { oracle: 0.25 + i * 0.02, momentum: 0.25 + i * 0.006, reversion: 0.25 - i * 0.02, funding: 0.25 - i * 0.006 }]),
        stats: { oracle: { n: 900, hit: 0.58, avg: 0.04 }, momentum: { n: 1200, hit: 0.54, avg: 0.02 }, reversion: { n: 1200, hit: 0.44, avg: -0.03 }, funding: { n: 800, hit: 0.51, avg: 0.01 } },
        stops: STOPS.map(v => ({ v, n: v === 8 ? 2 : v === 5 ? 1 : 0, avg: v === 8 ? 1.2 : v === 5 ? -0.8 : null })), holds: HORIZONS.days.holds.map(v => ({ v, n: v === 96 ? 3 : 0, avg: v === 96 ? 0.5 : null })),
        pausedBy: null, peak: 1031 } } : {}),
      journal: a.id === 'momentum' ? [
        { t: NOW - 2 * H, kind: 'open', coin: 'SOL', side: 'long', px: 150, sz: 2, why: '30d +24.0%: among the strongest' },
        { t: NOW - 3 * H, kind: 'stop', coin: 'ETH', side: 'long', px: 2800, pnl: -42.5, why: 'stop hit' },
      ] : [],
    }
  }),
}
// A retired bot (src/agentretire.js): out of the standings and the chart, behind a button.
SUMMARY.agents.push({ id: 'bear', name: 'Bear', color: '#4f46e5', blurb: ['b', 'b'], lev: 2, max: 3, every: H, baseline: false,
  retired: { t: NOW - 3 * H, why: ['Retired: −15%, lost all 4 closed trades. Bear 2.0 replaces it.', 'Retirado: −15%.'] }, review: null,
  equity: 850, start: 1000, ret: -15, maxDD: 33, trades: 4, wins: 0, positions: [], realized: -150, cash: 850, stops: [],
  last: NOW - 3 * H, next: NOW, curve: [[NOW - 48 * H, 1000], [NOW - 3 * H, 850]], journal: [] })
const MIDS = { BTC: '90000', ETH: '3000', SOL: '150', HYPE: '40' }
const UNIVERSE = Object.keys(MIDS).map(name => ({ name, szDecimals: 2, maxLeverage: 20 }))
const CTX = UNIVERSE.map(u => { const px = MIDS[u.name]; return { funding: '0', openInterest: '0', prevDayPx: px, dayNtlVlm: '0', premium: '0', oraclePx: px, markPx: px, midPx: px, impactPxs: [px, px] } })
const HL = { meta: { universe: UNIVERSE }, metaAndAssetCtxs: [{ universe: UNIVERSE }, CTX], perpDexs: [null], allMids: MIDS,
  spotMeta: { tokens: [], universe: [] }, spotMetaAndAssetCtxs: [{ tokens: [], universe: [] }, []] }

let answer = { status: 200, json: SUMMARY }
async function open(ctxOpts) {
  const ctx = await browser.newContext(ctxOpts)
  try { await ctx.routeWebSocket(/hyperliquid/i, ws => ws.close()) } catch {}
  await ctx.route('**/api/**', r => r.fulfill({ status: 503, body: 'offline in test' }))
  await ctx.route('**/agents-data', r => r.fulfill({ status: answer.status, contentType: 'application/json', json: answer.json }))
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
    localStorage.setItem('hliq_sub_unlocked', '1')
  })
  await p.reload({ waitUntil: 'domcontentloaded' })
  await waitFor(p, 'boot', () => !!window.__openAgents && !!window.__goPaper)
  // A tab lives inside the app, so open one: the paper account needs no wallet.
  await p.evaluate(() => window.__goPaper())
  await p.evaluate(() => document.querySelectorAll('#annModal, #langChooseModal, #onboardSheet').forEach(e => e.remove()))
  return { ctx, p }
}

const board = (p) => p.evaluate(() => [...document.querySelectorAll('#agentArena .ag-card')].map(c => ({ id: c.dataset.ag, ret: c.querySelector('.ag-ret')?.textContent.trim() })))

const errs = []
const browser = await chromium.launch()

for (const [label, opts] of [['phone', { ...devices['iPhone 14 Pro'] }], ['desktop', { viewport: { width: 1500, height: 950 } }]]) {
  console.log(`\n-- ${label} --`)
  answer = { status: 200, json: SUMMARY }
  const { ctx, p } = await open(opts)
  t(`${label}: More has an Agent Arena entry`, await p.evaluate(() => !!document.querySelector(`#mobMoreDrawer button[onclick="window.__mobMoreTab('agents')"]`)), true)
  if (label === 'desktop') {
    t('desktop: and the sidebar has one, visible', await p.evaluate(() => { const e = document.querySelector('.sidebar-item[data-tab="agents"]'); return !!e && e.offsetParent !== null }), true)
    await p.evaluate(() => document.querySelector('.sidebar-item[data-tab="agents"]').click())   // the sidebar scrolls; the row may be below its fold
  } else await p.evaluate(() => window.__mobMoreTab('agents'))
  await waitFor(p, 'the board', () => document.querySelectorAll('#agentArena .ag-card').length === 6)
  // "not take the whole window and behave like all tabs": in the page, the app's own navigation still there.
  t(`${label}: a tab, not an overlay over the app`, await p.evaluate(() => {
    const r = document.getElementById('agentArena')
    const nav = document.querySelector(innerWidth > 900 ? '.sidebar-item.active[data-tab="agents"]' : '#mobVBotMore')   // the sidebar is fixed, so ask its size, not offsetParent
    return [!!r.closest(innerWidth > 900 ? '#tab-agents.active' : '#mobVContent'), getComputedStyle(r).position !== 'fixed', !!nav && nav.getBoundingClientRect().width > 0]
  }), [true, true, true])
  const b = await board(p)
  t(`${label}: ranked by return, best first`, b.map(x => x.id), ['momentum', 'rekt01', 'hodl', 'oracle', 'funding', 'dip'])
  t(`${label}: returns signed`, b.map(x => x.ret), ['+6.20%', '+3.00%', '+2.00%', '+1.50%', '+0.40%', '−3.10%'])
  t(`${label}: HODL BTC is marked as the benchmark`, await p.evaluate(() => /benchmark/.test(document.querySelector('.ag-card[data-ag="hodl"] .ag-name')?.textContent ?? '')), true)
  t(`${label}: every other agent says how far it is from HODL`, await p.evaluate(() => document.querySelector('.ag-card[data-ag="momentum"] .ag-stats')?.textContent.includes('+4.20%')), true)
  t(`${label}: a dot keeps the agent's colour, whatever its rank`, await p.evaluate((c) => getComputedStyle(document.querySelector('.ag-card[data-ag="momentum"] .ag-name i')).backgroundColor, AGENTS.find(a => a.id === 'momentum').color), 'rgb(167, 139, 250)')
  t(`${label}: a retired bot is not in the standings`, await p.evaluate(() => !!document.querySelector('.ag-cards:not(.ag-retired-list) .ag-card[data-ag="bear"]')), false)
  t(`${label}: a button offers the retired bots`, await p.evaluate(() => document.querySelector('[data-ag-retired]')?.textContent.trim()), 'Show retired bots (1)')
  await p.click('[data-ag-retired]')
  t(`${label}: pressed, it lists them, marked retired, with why`, await p.evaluate(() => { const c = document.querySelector('.ag-retired-list .ag-card[data-ag="bear"]'); return !!c && /retired/.test(c.querySelector('.ag-name').textContent) && /lost all 4/.test(c.textContent) }), true)
  await p.click('[data-ag-retired]')
  t(`${label}: and pressed again, hides them`, await p.evaluate(() => !!document.querySelector('.ag-retired-list')), false)
  t(`${label}: the chart has a line per agent and a legend`, await p.evaluate(() => [document.querySelectorAll('#agentArena .ag-chart svg path.ag-line').length, document.querySelectorAll('#agentArena .ag-leg').length]), [6, 6])

  // "let me press a standing bot from the combined chart, and make it that the pressed one
  // becomes highlighted": pressing Momentum in the legend lifts its line and fades the rest;
  // pressing it again lets go. It survives the repaint a press causes.
  await p.click('#agentArena .ag-leg[data-ag-focus="momentum"]')
  const lit = await p.evaluate(() => {
    const ch = document.querySelector('#agentArena .ag-chart')
    const on = [...ch.querySelectorAll('path.ag-line.on')]
    return { focus: ch.classList.contains('has-focus'), lines: on.length, top: ch.querySelectorAll('path.ag-line')[5]?.classList.contains('on'),
      faded: getComputedStyle(ch.querySelector('path.ag-line:not(.on)')).opacity < 0.5, leg: ch.querySelector('.ag-leg.on')?.dataset.agFocus }
  })
  t(`${label}: pressing a bot in the legend highlights its line, on top, and fades the others`, lit, { focus: true, lines: 1, top: true, faded: true, leg: 'momentum' })
  await p.click('#agentArena .ag-leg[data-ag-focus="momentum"]')
  t(`${label}: pressing it again lets go`, await p.evaluate(() => document.querySelector('#agentArena .ag-chart').classList.contains('has-focus')), false)

  // "add like a button that when pressed it highlights the chosen bot performance (this feature
  // exist already but not the button for more easy access)". Picking was only possible ON the
  // chart -- a legend pill or a 2px line -- so using it meant scrolling back up and hitting the
  // right one. Every standings card now carries the same control.
  t(`${label}: every standings card has a highlight button`,
    await p.evaluate(() => document.querySelectorAll('#agentArena .ag-card .ag-pick').length), 6)
  t(`${label}: it starts unpressed`,
    await p.evaluate(() => document.querySelectorAll('#agentArena .ag-pick[aria-pressed="true"]').length), 0)
  await p.click('#agentArena .ag-card[data-ag="dip"] .ag-pick')
  t(`${label}: pressing it on a card highlights that bot on the chart`, await p.evaluate(() => {
    const ch = document.querySelector('#agentArena .ag-chart')
    return { focus: ch.classList.contains('has-focus'), lit: ch.querySelector('path.ag-line.on + path')?.dataset.agFocus,
      leg: ch.querySelector('.ag-leg.on')?.dataset.agFocus,
      faded: getComputedStyle(ch.querySelector('path.ag-line:not(.on)')).opacity < 0.5 }
  }), { focus: true, lit: 'dip', leg: 'dip', faded: true })
  t(`${label}: and the card's own button shows it is the one picked`, await p.evaluate(() => {
    const on = [...document.querySelectorAll('#agentArena .ag-pick')].filter(b => b.getAttribute('aria-pressed') === 'true')
    return [on.length, on[0]?.closest('.ag-card')?.dataset.ag, on[0]?.classList.contains('on')]
  }), [1, 'dip', true])
  // Only one at a time: picking a second card must not leave two cards claiming to be lit.
  await settle(p)
  await p.click('#agentArena .ag-card[data-ag="oracle"] .ag-pick')
  t(`${label}: picking another moves the highlight rather than adding one`, await p.evaluate(() => {
    const on = [...document.querySelectorAll('#agentArena .ag-pick[aria-pressed="true"]')]
    return [on.length, on[0]?.closest('.ag-card')?.dataset.ag, document.querySelector('#agentArena .ag-leg.on')?.dataset.agFocus]
  }), [1, 'oracle', 'oracle'])
  await settle(p)
  if (SHOT) await p.screenshot({ path: `${SHOT}/botpit-highlight-${label}.png` })
  await p.click('#agentArena .ag-card[data-ag="oracle"] .ag-pick')
  t(`${label}: pressing the lit card again lets go`, await p.evaluate(() => [
    document.querySelector('#agentArena .ag-chart').classList.contains('has-focus'),
    document.querySelectorAll('#agentArena .ag-pick[aria-pressed="true"]').length]), [false, 0])

  // "Make the chart always have fixed % showing and updated(added) when needed": the gridlines
  // are round numbers and the chart's own top and bottom ARE gridlines, rather than the data
  // plus a margin that shifted on every refresh. tests/suites/agentaxis.test.mjs has the rule;
  // this is only that the labels reach the screen.
  const ax = await p.evaluate(() => [...document.querySelectorAll('#agentArena .ag-chart text.ag-ax')]
    .map(e => e.textContent).filter(x => x.endsWith('%')))
  t(`${label}: the chart labels every gridline as a percentage`, ax.length >= 3 && ax.every(x => /^[+-]?\d+(\.\d+)?%$/.test(x)), true)
  t(`${label}: zero is one of them`, ax.includes('0%'), true)
  t(`${label}: and they are round numbers, not the data's own extremes`,
    ax.every(x => Number.isInteger(+x.replace(/[+%]/g, '') * 100 / 100)), true)
  t(`${label}: the zero line is drawn`,
    await p.evaluate(() => document.querySelectorAll('#agentArena .ag-chart line.ag-zero').length), 1)

  // Pressing the cards above left the page scrolled DOWN to them -- Playwright scrolls an element
  // into view to click it, and the standings sit below the chart, so on a phone the chart ends up
  // several hundred pixels above the viewport. The hover test below measures where the chart is
  // and moves the mouse there, which does nothing when "there" is off screen. Put it back, and
  // wait for the motion to stop rather than for a fixed time: how long a smooth scroll takes is
  // the browser's business.
  await p.evaluate(() => document.querySelector('#agentArena .ag-chart')?.scrollIntoView({ block: 'center' }))
  await settle(p)

  // Hover the middle of the chart: the readout lists all five, best first.
  const box = await p.locator('#agentArena .ag-chart svg').boundingBox()
  await p.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2)
  await waitFor(p, 'the readout', () => getComputedStyle(document.querySelector('.ag-tip')).display !== 'none', null, 4000)
  t(`${label}: hovering the chart reads every agent at that time`, await p.evaluate(() => document.querySelectorAll('.ag-tip > div i').length), 6)
  await p.mouse.move(0, 0)

  // "make the bot pit chart expandable": ⤢ opens it over the whole screen, taller and as wide as
  // the window; the legend still picks a bot there; ✕ (or Escape) closes it.
  await p.click('#agentArena [data-ag-expand]')
  await waitFor(p, 'the full-screen chart', () => !!document.querySelector('.ag-full .ag-chart svg'))
  const full = await p.evaluate(() => {
    const ov = document.querySelector('.ag-full'), r = ov.getBoundingClientRect(), svg = ov.querySelector('svg').getBoundingClientRect()
    const inline = document.querySelector('#agentArena .ag-chart svg').getBoundingClientRect()
    const top = document.elementFromPoint(innerWidth / 2, innerHeight / 2)
    return { cover: r.width === innerWidth && r.height === innerHeight, taller: svg.height > inline.height * 1.4, fits: svg.bottom <= innerHeight + 1 && svg.right <= innerWidth + 1,
      onTop: ov.contains(top), lines: ov.querySelectorAll('path.ag-line').length }
  })
  t(`${label}: the expanded chart covers the screen, taller, fits, on top of everything`, full, { cover: true, taller: true, fits: true, onTop: true, lines: 6 })
  await p.click('.ag-full .ag-leg[data-ag-focus="momentum"]')
  t(`${label}: a bot can be picked in the expanded chart`, await p.evaluate(() => document.querySelector('.ag-full .ag-chart')?.classList.contains('has-focus')), true)
  await p.click('.ag-full .ag-leg[data-ag-focus="momentum"]')
  await p.click('.ag-full [data-ag-expand]')
  t(`${label}: ✕ closes it`, await p.evaluate(() => !document.querySelector('.ag-full')), true)
  await p.click('#agentArena [data-ag-expand]')
  await waitFor(p, 'the full-screen chart again', () => !!document.querySelector('.ag-full'))
  await p.keyboard.press('Escape')
  t(`${label}: so does Escape`, await p.evaluate(() => !document.querySelector('.ag-full')), true)

  await p.click('.ag-card[data-ag="momentum"] [data-ag-open]')
  await waitFor(p, 'the card opens', () => !!document.querySelector('.ag-card[data-ag="momentum"] .ag-body'))
  // "make the bot standings positions and journal be extendable and by default collapsed".
  const folded = await p.evaluate(() => {
    const c = document.querySelector('.ag-card[data-ag="momentum"]')
    return { secs: [...c.querySelectorAll('[data-ag-sec]')].map(b => [b.dataset.agSec, b.getAttribute('aria-expanded'), b.querySelector('.ag-sec-n')?.textContent]),
      pos: c.querySelectorAll('.ag-pos').length, jr: !!c.querySelector('.ag-journal') }
  })
  t(`${label}: positions and journal start collapsed, with their counts`, folded, { secs: [['momentum:pos', 'false', '2'], ['momentum:jr', 'false', '2']], pos: 0, jr: false })
  await p.click('.ag-card[data-ag="momentum"] [data-ag-sec="momentum:pos"]')
  await p.click('.ag-card[data-ag="momentum"] [data-ag-sec="momentum:jr"]')
  await waitFor(p, 'both sections open', () => !!document.querySelector('.ag-card[data-ag="momentum"] .ag-journal') && !!document.querySelector('.ag-card[data-ag="momentum"] .ag-pos'))
  const body =await p.evaluate(() => {
    const c = document.querySelector('.ag-card[data-ag="momentum"]')
    return { rules: /30-day trends/.test(c.querySelector('.ag-blurb')?.textContent ?? ''), pos: c.querySelectorAll('.ag-pos').length,
      stop: /Stop132\.000/.test(c.querySelector('.ag-pos').textContent), jr: c.querySelectorAll('.ag-journal tbody tr').length,
      stopped: /Stopped/.test(c.querySelector('.ag-journal')?.textContent ?? ''), loss: c.querySelector('.ag-j-stop .neg')?.textContent, why: /among the strongest/.test(c.textContent),
      drag: [...c.querySelectorAll('.ag-tbl-wrap')].every(w => w.hasAttribute('data-dragscroll')) }
  })
  t(`${label}: a card opens to its rules, positions (with stops) and journal`, body, { rules: true, pos: 2, stop: true, jr: 2, stopped: true, loss: '−$42.50', why: true, drag: true })
  // "add amount of tokens opened/closed and its $ value": Size and Value columns; the SOL open is 2 at $150.
  t(`${label}: the journal shows each trade's size in tokens and its dollar value`, await p.evaluate(() => {
    const tb = document.querySelector('.ag-card[data-ag="momentum"] .ag-journal')
    const head = [...tb.querySelectorAll('thead th')].map(th => th.textContent.trim())
    const sol = [...tb.querySelectorAll('tbody tr')].find(r => /SOL/.test(r.textContent))
    const cells = [...sol.querySelectorAll('td')].map(td => td.textContent.trim())
    return { head: head.includes('Size') && head.includes('Value'), size: cells[head.indexOf('Size')], value: cells[head.indexOf('Value')] }
  }), { head: true, size: '2', value: '$300.00' })
  // "we missing important data like liq price, size in tokens, etc" — inside the opened card ("unexpand the positions": closed cards list none).
  t(`${label}: a closed card lists no positions`, await p.evaluate(() => document.querySelectorAll('.ag-card:not(.open) .ag-pos').length), 0)
  const kvOf = (coin) => p.evaluate((coin) => { const e = [...document.querySelectorAll('.ag-card[data-ag="momentum"] .ag-pos')].find(x => x.querySelector('.ag-pos-h b').textContent === coin)
    return Object.fromEntries([...e.querySelectorAll('.ag-kv > span')].map(s => [s.querySelector('small').textContent, s.querySelector('b').textContent.replace(/\s+/g, ' ').trim()])) }, coin)
  const sol = await kvOf('SOL'), doge = await kvOf('DOGE')
  t(`${label}: a position shows size in tokens, liq price and how far, margin, stop, take profit, funding`, [sol.Size, sol['Liq. price'], sol.Margin, sol.Stop, sol['Take profit'], sol.Funding], ['3.2 SOL', '80.500 48.1%', '$248.00', '132.000', '180.000', '−$0.42'])
  t(`${label}: no liquidation price is "None", not 0; a short's size in its tokens`, [doge['Liq. price'], doge.Size], ['None', '2,000 DOGE'])
  t(`${label}: the card adds unrealized, realized, exposure, margin and free cash`, await p.evaluate(() => { const s = document.querySelector('.ag-card[data-ag="momentum"] .ag-stats').textContent.replace(/\s+/g, ' ')
    return ['Unrealized PnL+$36.00', 'Realized PnL+$45.50', 'Exposure$876', 'Margin used$438.00', 'Free cash$300.00'].filter(x => !s.includes(x)) }), [])
  // "make the bot collapsed card also includes the date it started running that bot": the server's
  // `since`, or the curve's first point from a summary written before the field existed.
  t(`${label}: a collapsed card says when the bot started running`, await p.evaluate(() => [...document.querySelectorAll('.ag-card:not(.open) .ag-stats')].map(e => e.textContent.replace(/\s+/g, ' ')).every(x => /Running since\S/.test(x) && !x.includes('Running since—'))), true)
  // "show the leverage on each bot card": the bot's own, on every card, open or not.
  t(`${label}: every card shows the bot's leverage`, await p.evaluate(() => [...document.querySelectorAll('.ag-card .ag-stats')].every(e => /Leverage\d+×/.test(e.textContent.replace(/\s+/g, '')))), true)
  t(`${label}: …from the server's date when it has one`, await p.evaluate(() => document.querySelector('.ag-card[data-ag="momentum"] .ag-stats').textContent.replace(/\s+/g, ' ').match(/Running since(.*?\d{4})/)?.[1].includes('20')), true)
  // "Follow" (paper or real money): the opened card hands the bot to the copy-trade sheet under the
  // name its board row carries — the name the strategy server looks up. Caught, not opened: the
  // sheet's own paywall and account rules are copytrade.test's, not this screen's.
  t(`${label}: an opened card offers Follow; the benchmark does not`, await p.evaluate(() => [!!document.querySelector('.ag-card[data-ag="momentum"] [data-ag-follow]'), !!document.querySelector('[data-ag-follow="hodl"]')]), [true, false])
  t(`${label}: Follow hands the copy-trade sheet the bot's board name, its capital and leverage`, await p.evaluate(() => {
    const real = window.__lbCopyTrade; let got = null
    window.__lbCopyTrade = (...a) => { got = a }
    document.querySelector('.ag-card[data-ag="momentum"] [data-ag-follow]').click()
    window.__lbCopyTrade = real
    return got && [got[1], got[2].paper, got[2].botPit.capital, got[2].botPit.lev]
  }), ['Momentum (agent)', 'Momentum (agent)', 1000, 2])
  t(`${label}: it fits, no sideways page scroll`, await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('.ag-scroll').scrollWidth <= document.querySelector('.ag-scroll').clientWidth), true)
  if (SHOT) await p.screenshot({ path: `${SHOT}/agents-${label}.png` })

  // Rekt-01: "my own personal agent that learns itself"; settings "only changeable by users with dev mode on".
  await p.click('.ag-card[data-ag="rekt01"] [data-ag-open]')
  await waitFor(p, 'Rekt-01 opens', () => !!document.querySelector('.ag-card[data-ag="rekt01"] .rk'))
  const rk = await p.evaluate(() => {
    const c = document.querySelector('.ag-card[data-ag="rekt01"]')
    return { yours: !!c.querySelector('.ag-yours'), bars: [...c.querySelectorAll('.rk-wn')].map(e => e.textContent.trim()), top: c.querySelector('.rk-wv')?.textContent,
      chart: !!c.querySelector('.rk-wchart path'), bestStop: c.querySelector('.rk-arms th.rk-best')?.textContent, form: !!c.querySelector('[data-rk-form]'), ro: !!c.querySelector('.rk-set.ro'), hint: /dev mode/.test(c.textContent),
      st: c.querySelector('.rk-st')?.textContent, ctl: c.querySelectorAll('[data-rk-ctl]').length }
  })
  t(`${label}: Rekt-01 shows what it has learned, most trusted signal first`, [rk.yours, rk.bars[0], rk.top, rk.chart, rk.bestStop], [true, 'Oracle call', '40%', true, '8%'])
  t(`${label}: without dev mode its settings are read-only`, [rk.form, rk.ro, rk.hint], [false, true, true])
  t(`${label}: without dev mode: its status, no controls`, [rk.st, rk.ctl], ['Running', 0])
  if (SHOT) await p.locator('.ag-card[data-ag="rekt01"]').screenshot({ path: `${SHOT}/rekt-${label}.png` })
  await p.click('#agentArena >> xpath=.. >> button[aria-label="Close"]')
  t(`${label}: × leaves it, like any tab`, await p.evaluate(() => { const r = document.getElementById('agentArena'); return !r || r.offsetParent === null }), true)

  // Dev mode: the form, and a save that carries the PIN and the values typed.
  await p.evaluate(() => { localStorage.setItem('hliq_dev', '1'); localStorage.setItem('hliq_lb_pin', 'test-pin') })
  let saved = null
  await ctx.route('**/agents-config', async (r) => { saved = { pin: r.request().headers()['x-lb-pin'], body: JSON.parse(r.request().postData() || '{}') }; await r.fulfill({ status: 200, contentType: 'application/json', json: { ok: true, config: { ...DEFAULT_CONFIG, ...saved.body.config } } }) })
  let pinSent = null
  await ctx.route('**/agents-data', r => { pinSent = r.request().headers()['x-lb-pin'] ?? null; return r.fulfill({ status: 200, contentType: 'application/json', json: SUMMARY }) })
  await p.evaluate(() => window.__openAgents())
  await waitFor(p, 'the form', () => !!document.querySelector('.ag-card[data-ag="rekt01"] [data-rk-form]'))
  // The desktop tab keeps the arena while hidden, so coming back paints the form from what it
  // has BEFORE the refetch goes out. Wait for the request itself, not just the form: reading
  // pinSent at once passed locally and failed on CI's slower runner.
  for (const t0 = Date.now(); pinSent === null && Date.now() - t0 < 8000;) await new Promise(r => setTimeout(r, 50))
  t(`${label}: dev mode asks with its PIN and gets the form`, [pinSent, await p.evaluate(() => !!document.querySelector('[data-rk-form] [name=maxLev]'))], ['test-pin', true])
  await p.fill('[data-rk-form] [name=maxLev]', '5')
  await p.selectOption('[data-rk-form] [name=mode]', 'allow')
  await p.fill('[data-rk-form] [name=list]', 'btc, eth')
  await p.selectOption('[data-rk-form] [name=style]', 'cautious')
  await p.uncheck('[data-rk-form] [name=arena]')
  await p.click('[data-rk-save]')
  await waitFor(p, 'the save', () => /Saved/.test(document.querySelector('.rk-status')?.textContent ?? ''), null, 8000)
  t(`${label}: Save sends the PIN and the values`, saved && [saved.pin, saved.body.config.maxLev, saved.body.config.markets.mode, saved.body.config.markets.list, saved.body.config.style, saved.body.config.arena], ['test-pin', 5, 'allow', ['btc', 'eth'], 'cautious', false])
  t(`${label}: and says it was saved, flagged out of the Bot Pit`, await p.evaluate(() => [/Saved/.test(document.querySelector('.rk-status').textContent), /not in the Bot Pit/.test(document.querySelector('.ag-card[data-ag="rekt01"] .ag-name').textContent)]), [true, true])
  t(`${label}: the settings form fits too`, await p.evaluate(() => document.querySelector('.ag-scroll').scrollWidth <= document.querySelector('.ag-scroll').clientWidth), true)
  // The controls: "restart, pause, stop, start … clear its track". Each carries the PIN; clear asks first.
  const ctl = []
  await ctx.route('**/agents-control', async (r) => { const b = JSON.parse(r.request().postData() || '{}'); ctl.push([r.request().headers()['x-lb-pin'], b.action]); await r.fulfill({ status: 200, contentType: 'application/json', json: { ok: true, config: { ...DEFAULT_CONFIG, status: { pause: 'paused', stop: 'stopped' }[b.action] ?? 'running' } } }) })
  t(`${label}: running shows Pause, Stop, Restart, Clear trades, Clear track — not Start`, await p.evaluate(() => [...document.querySelectorAll('[data-rk-ctl]')].map(b => b.dataset.rkCtl)), ['pause', 'stop', 'restart', 'reset', 'clear'])
  await p.click('[data-rk-ctl="pause"]')
  await waitFor(p, 'the pause', () => !!document.querySelector('[data-rk-ctl="start"]'), null, 8000)
  t(`${label}: Pause sends the PIN; the board shows it paused, with Start`, [ctl.at(-1), await p.evaluate(() => [document.querySelector('.rk-st').textContent, /Paused:/.test(document.querySelector('.rk-paused')?.textContent ?? '')])], [['test-pin', 'pause'], ['Paused', true]])
  // "just clean my tx but not what it has learned": Clear trades asks first, and says it keeps that.
  let resetMsg = ''
  p.once('dialog', d => { resetMsg = d.message(); d.dismiss() })
  await p.click('[data-rk-ctl="reset"]')
  await p.waitForTimeout(300)
  t(`${label}: Clear trades asks first and says what it learned is kept; Cancel sends nothing`, [ctl.length, /learned is kept/.test(resetMsg)], [1, true])
  p.once('dialog', d => d.dismiss())
  await p.click('[data-rk-ctl="clear"]')
  await p.waitForTimeout(300)
  t(`${label}: Clear track asks first; Cancel sends nothing`, ctl.length, 1)
  p.once('dialog', d => d.accept())
  await p.click('[data-rk-ctl="clear"]')
  await waitFor(p, 'the clear', () => /Done|Queued/.test(document.querySelector('.rk-ctl-status')?.textContent ?? ''), null, 8000)
  t(`${label}: OK sends it`, ctl.at(-1), ['test-pin', 'clear'])
  await ctx.unroute('**/agents-control')
  if (SHOT) await p.locator('.ag-card[data-ag="rekt01"] .rk-form').screenshot({ path: `${SHOT}/rekt-form-${label}.png` })
  await p.click('#agentArena >> xpath=.. >> button[aria-label="Close"]')
  await ctx.unroute('**/agents-data')
  await ctx.route('**/agents-data', r => r.fulfill({ status: answer.status, contentType: 'application/json', json: answer.json }))

  // Before the server's first run the answer is unknown, and the screen says so — not "no agents".
  answer = { status: 503, json: { agents: null } }
  await p.evaluate(() => window.__openAgents())
  await waitFor(p, 'the starting message', () => /starting up/.test(document.querySelector('#agentArena .ag-scroll')?.textContent ?? ''), null, 8000)
  t(`${label}: before the first run it says the agents are starting`, await p.evaluate(() => /starting up/.test(document.querySelector('#agentArena .ag-scroll').textContent)), true)
  await ctx.close()
}

t('no page errors', errs, [])
await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
