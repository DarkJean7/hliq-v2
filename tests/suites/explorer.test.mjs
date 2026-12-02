// Explorer (src/explorer.js): "lets add in community tab a new tab to search and view accounts
// stats in a beautiful way. add an avatar placeholder. we may add later a default".
import fs from 'node:fs'
import { search, isAddr, avatarColors, profileOf, seriesOf, tradeStats, knownList } from '../../src/explorer.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))
const near = (a, b, e = 1e-6) => Math.abs(a - b) <= e * Math.max(1, Math.abs(b))
const A = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01', B = '0x1111111111111111111111111111111111111111'

console.log('\n-- search --')
{
  const cands = [{ addr: A.toLowerCase(), name: 'Main wallet' }, { addr: B, name: 'Abraxas Capital' }]
  t('a full address opens it, lowercased', search('  ' + A + ' ', cands).addr === A.toLowerCase())
  t('a name finds it among your wallets and the well-known', search('abrax', cands).matches[0]?.addr === B)
  t('so does the start of an address', search('0xabcdef', cands).matches[0]?.addr === A.toLowerCase())
  t('one letter is not a search', search('a', cands).matches.length === 0)
  t('isAddr', isAddr(A) && !isAddr('0x123') && !isAddr('__all_accounts__'))
  t('the well-known list comes from the Popular board', knownList().length > 5 && knownList().every(k => isAddr(k.addr) && k.name))
}

console.log('\n-- the avatar placeholder --')
{
  const [a1, b1] = avatarColors(A), [a2] = avatarColors(A.toLowerCase()), [c1] = avatarColors(B)
  t('the same account gets the same colours, whatever the casing', a1 === a2)
  t('different accounts get different ones', a1 !== c1)
  t('two colours, a gradient', /^hsl\(/.test(a1) && /^hsl\(/.test(b1))
  const v = fs.readFileSync('src/explorerview.js', 'utf8')
  t('one function draws it, ready for a default picture later', v.includes('export function avatarHtml(addr, size = 64, img = null)') && v.includes('<img src="${esc(img)}"'))
}

console.log('\n-- the profile --')
{
  const pf = [
    ['day', { accountValueHistory: [[1, 1000], [2, 1100]], pnlHistory: [[1, 0], [2, 100]], vlm: '5' }],
    ['week', { accountValueHistory: [[1, 900], [2, 1100]], pnlHistory: [[1, 0], [2, 150]], vlm: '9' }],
    ['month', { accountValueHistory: [[1, 800], [2, 1100]], pnlHistory: [[1, 0], [2, 300]], vlm: '20' }],
    ['allTime', { accountValueHistory: [[1, 1000], [2, 1500]], pnlHistory: [[1, 0], [2, 500]], vlm: '70000' }],
  ]
  const cs = { assetPositions: [{ position: { coin: 'ETH', szi: '2', entryPx: '100', positionValue: '220', unrealizedPnl: '20', leverage: { value: 5 } } }] }
  const P = profileOf(A, pf, cs)
  t('value and all-time PnL are Hyperliquid\'s, as on the Popular board', P.accountValue === 1500 && P.netPnl === 500)
  t('ROE is the board\'s: PnL over what it started with', near(P.roe, 50))
  t('PnL by period', P.periods.d === 100 && P.periods.w === 150 && P.periods.m === 300 && P.periods.a === 500)
  t('open positions carried', P.positions.length === 1 && P.positions[0].position.coin === 'ETH')
  t('no portfolio: unknown, not an empty account', profileOf(A, [], cs) === null)
  t('the chart series, value or PnL, by window', seriesOf(pf, 'month', 'value').length === 2 && seriesOf(pf, 'allTime', 'pnl')[1].v === 500)
}

console.log('\n-- its trading, from fills --')
{
  const now = Date.UTC(2026, 10, 30)
  let tid = 0
  const f = (coin, side, sz, px, time, closedPnl = 0, fee = 0.1, oid = ++tid) => ({ coin, side, sz: String(sz), px: String(px), time, closedPnl: String(closedPnl), fee: String(fee), oid, tid: ++tid })
  const fills = [
    f('BTC', 'B', 1, 100, now - 3 * 864e5), f('BTC', 'A', 1, 110, now - 2 * 864e5, 10),
    f('ETH', 'B', 2, 10, now - 864e5, 0, 0.1, 99), f('ETH', 'B', 2, 10, now - 864e5 + 1, 0, 0.1, 99),   // one order, two fills
    f('ETH', 'A', 4, 9, now - 3600e3, -4),
    f('SOL', 'B', 1, 1, now - 40 * 864e5),                                                            // outside 30 days
  ]
  const s = tradeStats(fills, { now })
  t('one order is one trade, not one per fill', s.orders === 4 && s.fills === 5, s)
  t('win rate over closed orders, after fees', s.closed === 2 && s.wins === 1 && s.winRate === 50)
  t('volume and fees over the period', near(s.volume, 100 + 110 + 20 + 20 + 36) && near(s.fees, 0.5))
  t('the markets it trades most, by volume share', s.top[0].coin === 'BTC' && near(s.top[0].share, 210 / 286))
  t('the oldest fill outside the window is left out', !s.top.some(x => x.coin === 'SOL'))
  t('no fills: unknown, not "0 trades"', tradeStats([], { now }) === null)
  t('a page of 2,000 says it may be only the most recent', tradeStats(Array.from({ length: 2000 }, (_, i) => f('BTC', 'B', 1, 1, now - i)), { now }).capped === true)
}

console.log('\n-- the screen --')
{
  const v = fs.readFileSync('src/explorerview.js', 'utf8')
  t('it never reads the app\'s state', !/\bstate\./.test(v))
  t('reads through the metered client, positions including HIP-3', v.includes('infoClient.portfolio({ user: addr })') && v.includes('fetchClearinghouseState(addr, metas)'))
  t('fills after the card has painted, 30 days', v.indexOf('c.portfolio = p; c.cs = s') < v.indexOf('infoClient.userFillsByTime({ user: addr, startTime: Date.now() - 30 * DAY'))
  t('a profile is kept for two minutes', v.includes('const CACHE_MS = 120e3'))
  t('Open in dashboard is the leaderboard\'s Visit; Copy trade the copy sheet', fs.readFileSync('src/main.js', 'utf8').includes('visit: (a) => window.__lbVisitWallet?.(a)'))
  const h = fs.readFileSync('index.html', 'utf8')
  // Desktop opened it over the page until "fix explorer tab size in desktop. make it like the
  // others": the menu and the sidebar now switch to its tab; the phone's More opens it full screen.
  t('full screen from the phone\'s More', (h.match(/window\.__openExplorer\(\)/g) ?? []).length === 1)
  // Its neighbour is the Leaderboard now: Bot Pit moved to the top of Bots ("move bot pit top Bots tab").
  t('a tab in Community on desktop: the menu and the sidebar', /Leaderboard<\/button>\s*<button class="nav-tab" onclick="switchTab\('explorer',this\)">Explorer/.test(h) && h.includes(`data-tab="explorer" onclick="switchTab('explorer',null);setSidebarActive(this)"`) && h.includes('id="tab-explorer"'))
  t('mounted in its own pane', fs.readFileSync('src/main.js', 'utf8').includes("if (name === 'explorer') window.__openExplorer(null, document.getElementById('deskExplorer'))"))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
