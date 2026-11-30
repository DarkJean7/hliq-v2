// Market Replay's engine (src/mktreplay.js), exact: fixed candles in, fills and PnL out.
//
// Asked: "make it more like random, like picking a random day from the available candles …
// i want it to be random each time … at the end display the selected day and starting/ending
// hours". The window is random and never the last two days; the walk inside a candle never
// flatters the trader (stop before target, the adverse extreme first).
import fs from 'node:fs'
import { pickWindow, toBars, barPath, createBook, scorecard, TAKER, MAKER, SLIP } from '../../src/mktreplay.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))
const near = (a, b, e = 1e-6) => Math.abs(a - b) <= e * Math.max(1, Math.abs(b))
const H = 3600_000, DAY = 24 * H
// Walk a bar the way the view does: open, then the path in small steps.
function walk(book, bar, steps = 12) {
  const p = barPath(bar, Math.sign(book.sz))
  book.tick(bar.o, bar.t)
  for (let leg = 0; leg < 3; leg++) for (let k = 1; k <= steps / 3; k++) book.tick(p[leg] + (p[leg + 1] - p[leg]) * k / (steps / 3), bar.t + 1)
  book.mark(bar.t)
}
const bar = (t, o, h, l, c) => ({ t, o, h, l, c })

console.log('\n-- the window: random, never the last two days --')
{
  const now = Date.UTC(2026, 10, 30, 12)
  const len = 12 * H
  const a = pickWindow({ now, lenMs: len, rnd: () => 0 }), z = pickWindow({ now, lenMs: len, rnd: () => 0.999999 })
  t('the earliest start is 16 days back', a.start >= now - 16 * DAY && a.start < now - 16 * DAY + 300_000, a)
  t('the latest ends before the last two days', z.end <= now - 2 * DAY && z.end >= now - 2 * DAY - 300_000, z)
  t('starts on a 5-minute mark, any hour of the day', a.start % 300_000 === 0)
  const hours = new Set(Array.from({ length: 300 }, () => new Date(pickWindow({ now, lenMs: len }).start).getUTCHours()))
  t('random each run: 300 draws start at many different hours', hours.size > 15, [...hours])
  t('a window longer than the history is refused, not faked', pickWindow({ now, lenMs: 15 * DAY }) === null)
}

console.log('\n-- candle rows --')
t('HL rows become numbers, oldest first, bad rows dropped',
  JSON.stringify(toBars([{ t: 2, o: '2', h: '3', l: '1', c: '2' }, { t: 1, o: '1', h: '1', l: '1', c: '1' }, { t: 3, o: 'x', h: 1, l: 1, c: 1 }]).map(b => b.t)) === '[1,2]')

console.log('\n-- the walk: the adverse extreme first --')
{
  const b = bar(0, 100, 110, 90, 105)
  t('a long sees the low first', barPath(b, 1).join() === '100,90,110,105')
  t('a short sees the high first', barPath(b, -1).join() === '100,110,90,105')
  t('flat, a green candle goes low then high', barPath(b, 0).join() === '100,90,110,105')
  t('flat, a red candle goes high then low', barPath(bar(0, 100, 110, 90, 95), 0).join() === '100,110,90,95')
}

console.log('\n-- market orders, fees, PnL --')
{
  const k = createBook({ cash: 1000, maxLev: 20 })
  k.setLev(5)
  k.px = 100
  const r = k.market(1, 500)
  const px = 100 * (1 + SLIP)
  t('a market buy fills at the price plus slippage', near(r.fill.px, px))
  t('and pays the taker fee', near(k.fees, 5 * TAKER * px, 1e-9) && near(r.fill.sz, 5))
  k.tick(110, 1)
  t('equity follows the price', near(k.equity(), 1000 - k.fees + 5 * (110 - px)))
  const c = k.close()
  t('closing realizes the move', near(c.fill.pnl, 5 * (110 * (1 - SLIP) - px)) && k.sz === 0)
  t('too big for the leverage is refused, and says how much fits', k.market(1, 100000).error === 'leverage')
  const k2 = createBook({ maxLev: 3 }); k2.setLev(50)
  t('leverage is capped at the market maximum', k2.lev === 3)
}

console.log('\n-- stop before target when one candle touches both --')
{
  const k = createBook({ cash: 1000, maxLev: 20 })
  k.px = 100; k.setLev(2)
  k.market(1, 1000)
  k.setTpSl({ tp: 108, sl: 95 })
  walk(k, bar(1, 100, 110, 90, 109))   // green: touches 95 and 108
  const last = k.fills[k.fills.length - 1]
  t('the stop is what fills, not the target', last.kind === 'stop' && near(last.px, 95 * (1 - SLIP)), k.fills)
  t('and the position is flat after it', k.sz === 0 && k.sl == null && k.tp == null)
  t('a wrong-side stop is refused', (() => { const q = createBook(); q.px = 100; q.market(1, 100); return q.setTpSl({ sl: 101 }).error === 'sl' })())
}

console.log('\n-- limits --')
{
  const k = createBook({ cash: 1000, maxLev: 20 })
  k.px = 100
  k.limit(1, 95, 500)
  t('a buy limit below the price rests', k.orders.length === 1 && k.sz === 0)
  walk(k, bar(1, 100, 101, 94, 97))
  const f = k.fills[0]
  t('and fills at its price when the path reaches it, maker fee', f?.kind === 'limit' && near(f.px, 95) && near(f.fee, (500 / 95) * 95 * MAKER), f)
  t('a buy limit above the price is a market order', (() => { const q = createBook(); q.px = 100; return q.limit(1, 105, 100).fill?.kind === 'market' })())
}

console.log('\n-- liquidation --')
{
  const k = createBook({ cash: 1000, maxLev: 20 })   // maintenance 2.5%
  k.px = 100; k.setLev(20)
  k.market(1, 19000)
  const lp = k.liqPx()
  t('a 20× long liquidates about 2.6% below entry', lp > 97 && lp < 98, lp)
  walk(k, bar(1, 100, 100.5, 96, 100.4))   // dips through it and recovers: still liquidated
  t('a wick through the liquidation price liquidates, even if the candle closes above', k.fills.some(f => f.kind === 'liquidation') && k.liquidated && k.sz === 0, k.fills.map(f => f.kind))
  t('and what was left of the margin is gone', k.cash < 1)
  t('orders are refused afterwards', k.market(1, 10).error === 'liquidated')
}

console.log('\n-- funding --')
{
  const k = createBook({ cash: 1000, maxLev: 20, funding: [{ time: 3600, rate: 0.0001 }, { time: 7200, rate: -0.0002 }] })
  k.px = 100; k.market(1, 500)
  const sz = k.sz
  k.tick(100, 3600)
  t('a long pays positive funding on its notional', near(k.funding, sz * 100 * 0.0001))
  k.tick(100, 7200)
  t('and is paid negative funding', near(k.funding, sz * 100 * (0.0001 - 0.0002)))
}

console.log('\n-- scorecard --')
{
  const bars = [bar(0, 100, 101, 99, 100), bar(1, 100, 106, 99, 105), bar(2, 105, 111, 104, 110)]
  const k = createBook({ cash: 1000, maxLev: 20 })
  k.px = 100; k.setLev(1)
  k.market(1, 1000)
  for (const b of bars) walk(k, b)
  k.close()
  const s = scorecard(k, bars)
  t('holding is the coin, unlevered, start to end', near(s.hold, 100) && near(s.holdPct, 10))
  t('a long the whole way roughly matches holding, less fees and slippage', s.pnl < s.hold && s.pnl > 85, s)
  t('trades and exits are counted', s.trades === 2 && s.closes === 1 && s.wins === 1)
}

console.log('\n-- the view keeps the day hidden until the end --')
{
  const v = fs.readFileSync('src/mktreplayview.js', 'utf8')
  t('the axis is relative during play, never a date', v.includes('tickMarkFormatter: (t) => rel(') && v.includes('timeFormatter: (t) => rel('))
  t('the date is only written in end()', v.indexOf('toLocaleDateString') > v.indexOf('function end()'))
  t('the reveal shows the day and the start and end hours', v.includes('rp-day') && v.includes('${hm(d0)} → ${hm(d1)}'))
  t('a replay never touches the paper account: no paper writes imported', !/paperStore|paperSave|recordFill/.test(v))
  t('funding it could not load is shown as unavailable, not as zero', v.includes("r.funding == null ? T('unavailable'"))
  const m = fs.readFileSync('src/main.js', 'utf8')
  t('main.js only loads it on demand', m.includes("window.__openMarketReplay = () => import('./mktreplayview.js')"))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
