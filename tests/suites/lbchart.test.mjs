// The leaderboard's mini chart: the lines (src/lbseries.js), where they come from (serve-prod's
// /lb-series) and where they are drawn (every board, both shells, via src/lbchart.js).
// "add a mini chart in all categories for the leaderboard tab, similar as the one in bot pit …
// a joined circle containing the account img … expandable to full view … back button to return".
//
// It draws THREE metrics now, one per board sort: "the chart is not changing based on the type of
// sort selected (roe, net pnl, value)". It only ever drew return, so sorting by Net PnL showed
// percentages -- and because a line's colour follows the account rather than its rank, a board
// whose accounts all fit on the chart (Real has five, the chart draws ten) redrew identically
// under all three sorts. The month window went at the same time: the chart has been all-time only
// since "make the chart only all time", and nothing read the monthly series.
import fs from 'node:fs'
import { hlSeries, hlMetricsAll, hlDollars, paperMetricsAll, thin, MAX_POINTS, METRICS, WINDOWS } from '../../src/lbseries.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))
const near = (a, b, e = 0.01) => Math.abs(a - b) < e
const last = (s) => s.at(-1)[1]

console.log('-- Hyperliquid portfolio → % line --')
// $1,000 → +$100 PnL, then a $10,000 deposit, then +$110 on $11,100. A deposit is not a gain.
const pf = (av, pnl, w = 'allTime') => [[w, { accountValueHistory: av.map((v, i) => [1000 * i, String(v)]), pnlHistory: pnl.map((v, i) => [1000 * i, String(v)]) }]]
const dep = hlSeries(pf([1000, 1100, 11100, 11210], [0, 100, 100, 210]))
t('chained steps: a deposit moves nothing', near(last(dep), (1.1 * 1 * (1 + 110 / 11100) - 1) * 100), dep)
t('starts at 0%', dep[0][1] === 0 && dep.length === 4)
t('a loss is negative', last(hlSeries(pf([1000, 900], [0, -100]))) === -10)
t('an emptied account steps nothing rather than dividing by ~0', near(last(hlSeries(pf([0.5, 1000, 1100], [0, 50, 150]))), 10))
t('one step cannot lose more than everything', last(hlSeries(pf([1000, 10], [0, -5000]))) >= -95)
t('fewer than two points: null, not a flat line', hlSeries(pf([1000], [0])) === null && hlSeries([], 'allTime') === null && hlSeries(null) === null)
t('every window it has, none it has not', JSON.stringify(Object.keys(hlMetricsAll([...pf([1000], [0], 'month'), ...pf([1000, 1100], [0, 100])]))) === '["allTime"]')
t('all time only: the monthly series is not computed or shipped any more', JSON.stringify(WINDOWS) === '["allTime"]')

console.log('-- one portfolio → three metrics, one per sort --')
const three = hlMetricsAll(pf([1000, 1100, 11100, 11210], [0, 100, 100, 210])).allTime
t('a metric for every sort the board offers', METRICS.every(k => three[k]?.length >= 2), Object.keys(three))
t('roe is the chained return, unchanged', near(last(three.roe), (1.1 * (1 + 110 / 11100) - 1) * 100), last(three.roe))
t('net is cumulative profit in dollars, read from the portfolio\'s own PnL curve', last(three.net) === 210, last(three.net))
t('value is the account value in dollars', last(three.value) === 11210, last(three.value))
t('the dollar metrics are NOT the return: sorting by Net PnL would otherwise show percentages',
  last(three.net) !== last(three.roe) && last(three.value) !== last(three.roe))
t('a deposit lifts value but not profit', last(three.value) > 11000 && last(three.net) === 210)
t('a curve too short to draw is left out rather than faked',
  hlDollars(pf([1000], [0]), 'allTime', 'pnlHistory') === null && hlDollars([], 'allTime', 'accountValueHistory') === null)
t('and a window with no return series is dropped whole', JSON.stringify(hlMetricsAll(pf([1000], [0]))) === '{}')

console.log('-- thinning --')
const many = Array.from({ length: 1000 }, (_, i) => [i, i])
const th = thin(many)
t('at most MAX_POINTS, keeping the first and the last', th.length === MAX_POINTS && th[0][0] === 0 && th.at(-1)[0] === 999)
t('short series untouched', thin(many.slice(0, 5)).length === 5)

console.log('-- paper store → % line --')
const now = Date.now(), D = 864e5
const store = { equity: [[now - 40 * D, 1000], [now - 20 * D, 1100], [now - 10 * D, 2100], [now, 2310]],
  ledger: [{ time: now - 15 * D, delta: { type: 'deposit', usdc: '1000' } }] }
const ps = paperMetricsAll(store, now)
t('the deposit is taken out of the step it falls in', near(last(ps.allTime.roe), (1.1 * 1 * 1.1 - 1) * 100), ps.allTime.roe)
t('a withdrawal is not a loss', near(last(paperMetricsAll({ equity: [[1, 1000], [2, 500]], ledger: [{ time: 2, delta: { type: 'withdraw', usdc: '500' } }] }, 3).allTime.roe), 0))
t('nothing to draw: {}', JSON.stringify(paperMetricsAll({ equity: [[1, 1000]] })) === '{}' && JSON.stringify(paperMetricsAll(null)) === '{}')
// $1,000 → $2,310 with $1,000 of it deposited: $310 earned, not $1,310. A paper account keeps no
// PnL curve, so this is worked out rather than read, and getting it wrong would turn every
// top-up into profit -- the same mistake the chained return exists to avoid.
t('paper profit takes the deposit out', last(ps.allTime.net) === 310, last(ps.allTime.net))
t('paper value is the equity itself, deposit included', last(ps.allTime.value) === 2310, last(ps.allTime.value))
t('a paper account has all three too', METRICS.every(k => ps.allTime[k]?.length >= 2), Object.keys(ps.allTime))
t('a withdrawal lowers value but is not a loss of profit', (() => {
  const w = paperMetricsAll({ equity: [[1, 1000], [2, 500]], ledger: [{ time: 2, delta: { type: 'withdraw', usdc: '500' } }] }, 3).allTime
  return last(w.value) === 500 && near(last(w.net), 0)
})())

console.log('-- the server --')
const sp = fs.readFileSync(new URL('../../serve-prod.js', import.meta.url), 'utf8')
t('/lb-series serves all three boards', sp.includes("url === '/lb-series'") && ["board === 'popular'", "board === 'real'", "board === 'paper'"].every(s => sp.includes(s)))
t('not loaded yet is a 503, not an empty set', /popData\?\.series \? send\(200[^\n]*: send\(503/.test(sp) && sp.includes('if (!lbsData) return send(503, { series: null })'))
t('Popular reuses the portfolio its round already fetched', /series\[[^\]]+\] = hlMetricsAll\(/.test(sp))
t('Real comes from the board the server publishes, so a hidden wallet never has a line', sp.includes('/api/leaderboard`, { signal'))
t('the Real round is paced gently and stops at a 429', /const LBS_GAP = (\d+)/.test(sp) && +sp.match(/const LBS_GAP = (\d+)/)[1] >= 3000 && sp.includes('if (e.rateLimited) {'))
t('hidden wallets only to a PIN-holder: the round learns them with the PIN, the public gets `pub` only', sp.includes("const dev = pin ? (await devPinOk(pin)) === true : false") && sp.includes('lbsRefresh(pin, true)') && sp.includes('const series = dev || !lbsData.pub ? lbsData.series : Object.fromEntries(Object.entries(lbsData.series).filter(([a]) => pub.has(a)))'))
t('hidden paper rows likewise, with a memo for each', sp.includes("paperViews().view(n, { hidden: dev })") && sp.includes("paperSeriesMemo[dev ? 'dev' : 'pub']"))
t('Paper reads only visitable accounts', sp.includes('paperViews().view(n, { hidden: dev })') && sp.includes('paperMetricsAll(v.store)'))
t('every board ships the three metrics, so switching sort never asks the server again',
  sp.includes('hlMetricsAll(') && sp.includes('paperMetricsAll(') && !sp.includes('hlSeriesAll(') && !sp.includes('paperSeriesAll('))

console.log('-- the boards --')
const m = fs.readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8')
const lc = fs.readFileSync(new URL('../../src/lbchart.js', import.meta.url), 'utf8')
t('imported where it is called', /import \{ initLbChart, lbChartSlot, lbChartRepaint \} from '\.\/lbchart\.js'/.test(m))

console.log('-- the chart follows the board\'s sort --')
t('the chart is told which sort is live', m.includes('metric: () => _lbSortBy'))
t('and every sort control redraws it', (m.match(/lbChartRepaint\(\)/g) ?? []).length >= 3, (m.match(/lbChartRepaint\(\)/g) ?? []).length)
t('the desktop sort too, not only the phone one', /window\.__lbSort = function[\s\S]*?lbChartRepaint\(\)/.test(m))
t('a repaint, not a refetch: all three metrics came down together', lc.includes('export function lbChartRepaint()') && /switching between them is a repaint, never a request/.test(lc))
t('each sort names what it plots and whether it is money', ['roe:', 'net:', 'value:'].every(k => lc.includes(k)) && lc.includes('money: true') && lc.includes('money: false'))
t('a value chart is not forced to show 0 — it would squash every line', /value: +\{ key: 'value',[^}]*zero: false/.test(lc))
t('a return and a profit both keep 0 on the axis, since both are measured from nothing',
  /roe: +\{ key: 'roe',[^}]*zero: true/.test(lc) && /net: +\{ key: 'net',[^}]*zero: true/.test(lc))
t('dollars are formatted as dollars, not as a percentage', lc.includes('const fmtUsd') && lc.includes('const fmtVal'))
t('nothing still prints a raw percentage for a dollar metric',
  !/fmtPct\(/.test(lc.replace(/const fmtPct[^\n]*\n/, '').replace(/const fmtVal[^\n]*\n/, '')))
t('an account with no curve for the chosen metric is left out, not drawn at zero',
  lc.includes('pick(r)?.length >= 2'))

console.log('-- the line ends on the number printed beside it --')
// "Hype2 is kinda mismatching, and maybe some others." The chart drew Hyperliquid's chained
// return while the row printed the board's ROE -- profit over money put in -- and on an account
// drained and reloaded those disagree by hundreds of points: Spartan read -46.3% against +224.5%.
t('ROE is drawn from the PROFIT curve, not the chained return', /roe: +\{ key: 'roe', +from: 'net'/.test(lc))
t('and each line is held to its row', lc.includes('function anchor(pts, mk, row)') && lc.includes('const target = row?.[mk.key]'))
t('a ratio for the two that start from nothing', /roe:[^}]*scale: true/.test(lc) && /net:[^}]*scale: true/.test(lc))
// The board's account value includes spot and the portfolio's does not -- an account reading
// $302 on the board is $0.00 of perp equity, and scaling a ratio to zero is not a number.
t('an offset for the balance that does not', /value:[^}]*scale: false/.test(lc) && lc.includes('const d = target - end'))
// An account that has made nothing has a return of nothing: a flat line on zero, not no line.
// Only a curve ending at nothing while its ROW claims something is undrawable, and that is a
// disagreement between two sources that no scaling can honestly fix.
t('a profit of nothing is not scaled up to a profit of something',
  lc.includes('return Math.abs(target) <= 1e-6 ? pts : null'))
t('but an account that made nothing still gets its flat zero', lc.includes('Math.abs(target) <= 1e-6 ? pts'))
t('a row with no figure draws no line, as the board prints no number',
  lc.includes('if (!Number.isFinite(target)) return null'))
t('the board hands the chart its own figures', m.includes('roe: accountRoe(r), net: num(r.netPnl), value: num(r.accountValue)'))
t('which is the same ROE the board sorts and prints', m.includes("import { accountRoe,") && /sortBy === 'roe'\) return compareRoe/.test(m))
t('the chart names the metric as the sort chip does', /label: \['ROE', 'ROE'\]/.test(lc))
// serve-prod keeps the Real board's round on disk for fifteen minutes, so for a quarter of an
// hour after this shipped every client was handed the OLD shape: a bare array of return points.
// Read as "this account has no curve", that blanked the chart on its own default sort.
t('a round cached before the metrics existed is still read as the return it is',
  lc.includes("if (Array.isArray(w)) return mk.key === 'roe' ? w : null"))
t('and the server TTL that makes that window possible is still what it was', /const LBS_TTL = 15 \* 60_000/.test(sp))
t('phone: every board leaves a slot under its category bar', m.includes("_lbModeBar() + lbChartSlot(lbcMode) + header") && m.includes("const lbcMode = opts.known ? 'popular' : opts.paper ? 'paper' : 'real'"))
t('desktop: Real, Popular and Paper each leave one', ["lbChartSlot('real')", "lbChartSlot('popular')", "lbChartSlot('paper')"].every(s => m.includes(s)))
t('each board records the rows it drew, in its order', ["_lbChartNote('real', deskSorted)", "_lbChartNote('popular', rows)", "_lbChartNote('paper', rows)", '_lbChartNote(lbcMode, sorted)'].every(s => m.includes(s)))
t('the real board draws the rows it noted', m.includes('<tbody>${deskSorted.map('))
t('the circle is the board\'s photo, its initials under it, and a failed photo is removed', lc.includes('<image href=') && lc.includes('onerror="this.remove()"') && m.includes("'/pfp/' + r.addr.toLowerCase()") && m.includes('text: r.addr.slice(2, 4).toUpperCase()'))
t('full screen has ← Back, and Escape closes it', lc.includes('data-lbc-close') && lc.includes("e.key === 'Escape' && full"))
t('all time only: no 30D toggle', lc.includes("const WIN = 'allTime'") && !lc.includes('data-lbc-win') && !lc.includes("'30D'"))
// linesOf takes the metric as a third argument now, so the chart and its hover readout cannot
// disagree about which series they are reading.
t('the small chart draws the first ten, full screen every account', lc.includes('const rows = big ? has : has.slice(0, TOP)') && lc.includes('const lines = linesOf(mode, big, mk)'))
t('avatars sized to fit the plot, overlapping rather than spilling out', lc.includes('Math.floor(((H - 42) / Math.max(1, lines.length) - 2) / 2)') && lc.includes('(bot - top) / (ends.length - 1)'))
t('the dev PIN goes with the request, as the board sends it', lc.includes("headers: ctx?.headers?.() ?? {}") && m.includes('headers: () => _lbAuthHeaders() ?? {},'))
t('desktop Paper sorts like the other boards, so the chart can follow', m.includes('const rows = _lbSortRows(_lbPaperRowsMapped())') && m.split('_lbDeskSortBar()}').length === 3)
t('colour follows the account, not its rank', lc.includes('Colour follows the account, not its rank'))
t('the stylesheet is loaded', /import '\.\/lbchart\.css'/.test(lc))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
