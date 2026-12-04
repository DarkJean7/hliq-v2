// The leaderboard's mini chart: the % lines (src/lbseries.js), where they come from (serve-prod's
// /lb-series) and where they are drawn (every board, both shells, via src/lbchart.js).
// "add a mini chart in all categories for the leaderboard tab, similar as the one in bot pit …
// a joined circle containing the account img … expandable to full view … back button to return".
import fs from 'node:fs'
import { hlSeries, hlSeriesAll, paperSeriesAll, thin, MAX_POINTS } from '../../src/lbseries.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))
const near = (a, b, e = 0.01) => Math.abs(a - b) < e
const last = (s) => s.at(-1)[1]

console.log('-- Hyperliquid portfolio → % line --')
// $1,000 → +$100 PnL, then a $10,000 deposit, then +$110 on $11,100. A deposit is not a gain.
const pf = (av, pnl, w = 'month') => [[w, { accountValueHistory: av.map((v, i) => [1000 * i, String(v)]), pnlHistory: pnl.map((v, i) => [1000 * i, String(v)]) }]]
const dep = hlSeries(pf([1000, 1100, 11100, 11210], [0, 100, 100, 210]))
t('chained steps: a deposit moves nothing', near(last(dep), (1.1 * 1 * (1 + 110 / 11100) - 1) * 100), dep)
t('starts at 0%', dep[0][1] === 0 && dep.length === 4)
t('a loss is negative', last(hlSeries(pf([1000, 900], [0, -100]))) === -10)
t('an emptied account steps nothing rather than dividing by ~0', near(last(hlSeries(pf([0.5, 1000, 1100], [0, 50, 150]))), 10))
t('one step cannot lose more than everything', last(hlSeries(pf([1000, 10], [0, -5000]))) >= -95)
t('fewer than two points: null, not a flat line', hlSeries(pf([1000], [0])) === null && hlSeries([], 'month') === null && hlSeries(null) === null)
t('every window it has, none it has not', JSON.stringify(Object.keys(hlSeriesAll([...pf([1000], [0]), ...pf([1000, 1100], [0, 100], 'allTime')]))) === '["allTime"]')

console.log('-- thinning --')
const many = Array.from({ length: 1000 }, (_, i) => [i, i])
const th = thin(many)
t('at most MAX_POINTS, keeping the first and the last', th.length === MAX_POINTS && th[0][0] === 0 && th.at(-1)[0] === 999)
t('short series untouched', thin(many.slice(0, 5)).length === 5)

console.log('-- paper store → % line --')
const now = Date.now(), D = 864e5
const store = { equity: [[now - 40 * D, 1000], [now - 20 * D, 1100], [now - 10 * D, 2100], [now, 2310]],
  ledger: [{ time: now - 15 * D, delta: { type: 'deposit', usdc: '1000' } }] }
const ps = paperSeriesAll(store, now)
t('the deposit is taken out of the step it falls in', near(last(ps.allTime), (1.1 * 1 * 1.1 - 1) * 100), ps.allTime)
t('30D starts inside the window', ps.month[0][0] >= now - 30 * D && ps.month.length === 3)
t('a withdrawal is not a loss', near(last(paperSeriesAll({ equity: [[1, 1000], [2, 500]], ledger: [{ time: 2, delta: { type: 'withdraw', usdc: '500' } }] }, 3).allTime), 0))
t('nothing to draw: {}', JSON.stringify(paperSeriesAll({ equity: [[1, 1000]] })) === '{}' && JSON.stringify(paperSeriesAll(null)) === '{}')

console.log('-- the server --')
const sp = fs.readFileSync(new URL('../../serve-prod.js', import.meta.url), 'utf8')
t('/lb-series serves all three boards', sp.includes("url === '/lb-series'") && ["board === 'popular'", "board === 'real'", "board === 'paper'"].every(s => sp.includes(s)))
t('not loaded yet is a 503, not an empty set', /popData\?\.series \? send\(200[^\n]*: send\(503/.test(sp) && sp.includes('if (!lbsData) return send(503, { series: null })'))
t('Popular reuses the portfolio its round already fetched', /series\[[^\]]+\] = hlSeriesAll\(/.test(sp))
t('Real comes from the board the server publishes, so a hidden wallet never has a line', sp.includes('/api/leaderboard`, { signal'))
t('the Real round is paced gently and stops at a 429', /const LBS_GAP = (\d+)/.test(sp) && +sp.match(/const LBS_GAP = (\d+)/)[1] >= 3000 && sp.includes('if (e.rateLimited) {'))
t('hidden wallets only to a PIN-holder: the round learns them with the PIN, the public gets `pub` only', sp.includes("const dev = pin ? (await devPinOk(pin)) === true : false") && sp.includes('lbsRefresh(pin, true)') && sp.includes('const series = dev || !lbsData.pub ? lbsData.series : Object.fromEntries(Object.entries(lbsData.series).filter(([a]) => pub.has(a)))'))
t('hidden paper rows likewise, with a memo for each', sp.includes("paperViews().view(n, { hidden: dev })") && sp.includes("paperSeriesMemo[dev ? 'dev' : 'pub']"))
t('Paper reads only visitable accounts', sp.includes('paperViews().view(n, { hidden: dev })') && sp.includes('paperSeriesAll(v.store)'))

console.log('-- the boards --')
const m = fs.readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8')
const lc = fs.readFileSync(new URL('../../src/lbchart.js', import.meta.url), 'utf8')
t('imported where it is called', /import \{ initLbChart, lbChartSlot \} from '\.\/lbchart\.js'/.test(m))
t('phone: every board leaves a slot under its category bar', m.includes("_lbModeBar() + lbChartSlot(lbcMode) + header") && m.includes("const lbcMode = opts.known ? 'popular' : opts.paper ? 'paper' : 'real'"))
t('desktop: Real, Popular and Paper each leave one', ["lbChartSlot('real')", "lbChartSlot('popular')", "lbChartSlot('paper')"].every(s => m.includes(s)))
t('each board records the rows it drew, in its order', ["_lbChartNote('real', deskSorted)", "_lbChartNote('popular', rows)", "_lbChartNote('paper', rows)", '_lbChartNote(lbcMode, sorted)'].every(s => m.includes(s)))
t('the real board draws the rows it noted', m.includes('<tbody>${deskSorted.map('))
t('the circle is the board\'s photo, its initials under it, and a failed photo is removed', lc.includes('<image href=') && lc.includes('onerror="this.remove()"') && m.includes("'/pfp/' + r.addr.toLowerCase()") && m.includes('text: r.addr.slice(2, 4).toUpperCase()'))
t('full screen has ← Back, and Escape closes it', lc.includes('data-lbc-close') && lc.includes("e.key === 'Escape' && full"))
t('all time only: no 30D toggle', lc.includes("const WIN = 'allTime'") && !lc.includes('data-lbc-win') && !lc.includes("'30D'"))
t('the small chart draws the first ten, full screen every account', lc.includes('const rows = big ? has : has.slice(0, TOP)') && lc.includes('const lines = linesOf(mode, big)'))
t('avatars sized to fit the plot, overlapping rather than spilling out', lc.includes('Math.floor(((H - 42) / Math.max(1, lines.length) - 2) / 2)') && lc.includes('(bot - top) / (ends.length - 1)'))
t('the dev PIN goes with the request, as the board sends it', lc.includes("headers: ctx?.headers?.() ?? {}") && m.includes('headers: () => _lbAuthHeaders() ?? {},'))
t('desktop Paper sorts like the other boards, so the chart can follow', m.includes('const rows = _lbSortRows(_lbPaperRowsMapped())') && m.split('_lbDeskSortBar()}').length === 3)
t('colour follows the account, not its rank', lc.includes('Colour follows the account, not its rank'))
t('the stylesheet is loaded', /import '\.\/lbchart\.css'/.test(lc))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
