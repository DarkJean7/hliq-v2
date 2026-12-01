// Infinite Forest's (was Market Replay) engine (src/mktreplay.js), exact: fixed candles in, fills and PnL out.
//
// Asked: "make it more like random, like picking a random day from the available candles …
// i want it to be random each time … at the end display the selected day and starting/ending
// hours". The window is random and never the last two days; the walk inside a candle never
// flatters the trader (stop before target, the adverse extreme first).
import fs from 'node:fs'
import { pickWindow, toBars, barPath, createBook, scorecard, TAKER, MAKER, SLIP, BAR_MS, maxLevIn, levChoices } from '../../src/mktreplay.js'
import { BOTS, readParams, heldBy, rsi, avgEntryOf } from '../../src/mktreplaybots.js'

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
  // "make the random pool go further back than 2 weeks": 15-minute candles, kept ~52 days.
  t('15-minute candles', BAR_MS === 900_000)
  t('the earliest start is 50 days back, not 16', a.start >= now - 50 * DAY && a.start < now - 50 * DAY + BAR_MS, a)
  t('the latest ends before the last two days', z.end <= now - 2 * DAY && z.end >= now - 2 * DAY - BAR_MS, z)
  t('starts on a 15-minute mark, any hour of the day', a.start % BAR_MS === 0)
  const hours = new Set(Array.from({ length: 300 }, () => new Date(pickWindow({ now, lenMs: len }).start).getUTCHours()))
  t('random each run: 300 draws start at many different hours', hours.size > 15, [...hours])
  t('a window longer than the history is refused, not faked', pickWindow({ now, lenMs: 49 * DAY }) === null)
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
  t('the axis is relative during play, never a date', v.includes('tickMarkFormatter: (t) => relT(t)') && v.includes('timeFormatter: (t) => relT(t)'))
  t('the date is only written in end()', v.indexOf('toLocaleDateString') > v.indexOf('function end()'))
  t('the reveal shows the day and the start and end hours', v.includes('rp-day') && v.includes('${hm(d0)} → ${hm(d1)}'))
  t('a replay never touches the paper account: no paper writes imported', !/paperStore|paperSave|recordFill/.test(v))
  t('funding it could not load is shown as unavailable, not as zero', v.includes("r.funding == null ? T('unavailable'"))
  const m = fs.readFileSync('src/main.js', 'utf8')
  t('main.js only loads it on demand', m.includes("window.__openMarketReplay = (host = null) => import('./mktreplayview.js')"))
}

console.log('\n-- maximum leverage is the coin\'s, from Hyperliquid --')
{
  // "fix the max leverage, its allowing more than what is supposed for the selected asset":
  // it read the paper account's asset map, empty until markets load, and fell back to 50×.
  const meta = { universe: [{ name: 'BTC', maxLeverage: 40 }, { name: 'HYPE', maxLeverage: 10 }, { name: 'OLD', maxLeverage: 20, isDelisted: true }, { name: 'MEME', maxLeverage: 3 }] }
  t('BTC is 40×, HYPE 10×, MEME 3×', maxLevIn(meta, 'BTC') === 40 && maxLevIn(meta, 'HYPE') === 10 && maxLevIn(meta, 'MEME') === 3)
  t('a delisted or unknown coin has none, not a guess', maxLevIn(meta, 'OLD') === null && maxLevIn(meta, 'NOPE') === null)
  t('the choices stop at the maximum and include it', JSON.stringify(levChoices(10)) === '[1,2,3,5,10]' && JSON.stringify(levChoices(3)) === '[1,2,3]' && JSON.stringify(levChoices(40)) === '[1,2,3,5,10,20,25,40]')
  const k = createBook({ maxLev: 3 }); k.setLev(10)
  t('the book refuses more than the maximum', k.lev === 3)
  k.px = 100
  t('and sizes against it: $1,000 at 3× is $3,000 at most', k.market(1, 3100).error === 'leverage' && !!k.market(1, 2900).fill)
  const v = fs.readFileSync('src/mktreplayview.js', 'utf8')
  t('the view reads the maximum from the market list, not the paper map', v.includes('maxLevIn(_meta, coin)') && !v.includes('paperMaxLev'))
  t('and refuses a coin that is not a perp rather than guessing', v.includes('is not a perp market on Hyperliquid'))
}

console.log('\n-- bots --')
{
  const bot = (id, p = {}) => { const d = BOTS.find(x => x.id === id); return d.make(readParams(d, p)) }
  // Run a bot over bars the way the view does: walk the candle, then the bot at its close.
  const drive = (book, inst, bars, lead = []) => {
    const closes = lead.map(x => x.c), highs = lead.map(x => x.h), lows = lead.map(x => x.l)
    inst.start?.({ book })
    for (const b of bars) { walk(book, b); closes.push(b.c); highs.push(b.h); lows.push(b.l); inst.onBar({ book, bar: b, closes, highs, lows }) }
  }
  t('six bots', JSON.stringify(BOTS.map(b => b.id)) === '["grid","dca","momentum","dip","breakout","trail"]')
  t('settings are clamped and rounded', (() => { const p = readParams(BOTS[0], { range: 999, levels: 3.6, usd: 'x' }); return p.range === 50 && p.levels === 4 && p.usd === 100 })())

  // Grid: ±10% around 100 in 4 levels → 90, 95, 100, 105, 110. Buys rest at 90 and 95.
  {
    const k = createBook({ cash: 1000, maxLev: 20 }); k.px = 100; k.setLev(2)
    const g = bot('grid', { range: 10, levels: 4, usd: 100 })
    g.start({ book: k })
    t('grid: buys rest at each level below the price', JSON.stringify(k.orders.map(o => [o.side, Math.round(o.px)])) === '[[1,90],[1,95]]', k.orders)
    drive(k, { start() {}, onBar: g.onBar }, [bar(1, 100, 100, 94, 96)])
    t('grid: the 95 buy fills, and a sell rests a level up at 100', k.fills.some(f => f.tag === 'grid' && f.side > 0 && Math.round(f.px) === 95) && k.orders.some(o => o.side < 0 && Math.round(o.px) === 100), k.orders)
    drive(k, { start() {}, onBar: g.onBar }, [bar(2, 96, 101, 96, 100.5)])
    const sold = k.fills.find(f => f.tag === 'grid' && f.side < 0)
    t('grid: it sells there for a profit, and the buy at 95 rests again', sold && sold.pnl > 0 && k.orders.some(o => o.side > 0 && Math.round(o.px) === 95), k.fills)
    t('grid: what it holds is back to nothing', Math.abs(heldBy(k, 'grid')) < 1e-9)
    g.stop({ book: k })
    t('grid: Stop cancels only its own orders', !k.orders.some(o => o.tag === 'grid'))
  }
  // DCA: $100 every 2h, take profit 2%.
  {
    const k = createBook({ cash: 1000, maxLev: 20 }); k.px = 100
    const H15 = 900_000
    drive(k, bot('dca', { usd: 100, every: 0.5, tp: 2 }), [bar(0, 100, 100, 99, 99.5), bar(H15, 99.5, 99.6, 99, 99.2), bar(2 * H15, 99.2, 99.3, 98, 98.5), bar(3 * H15, 98.5, 103, 98.5, 102.5)])
    const buys = k.fills.filter(f => f.tag === 'dca' && f.side > 0).length
    t('dca: buys on its schedule (every 30 min over 4 candles: 2 buys)', buys === 2, k.fills.map(f => [f.t, f.side]))
    t('dca: sells everything at the profit target', heldBy(k, 'dca') === 0 && k.fills.some(f => f.tag === 'dca' && f.side < 0 && f.pnl > 0))
    // After an exit, the target is measured from what it holds now, not from every buy it ever made.
    const q = createBook({ cash: 1000, maxLev: 20 }); q.px = 90; q.market(1, 100, 'dca'); q.px = 95; q.close('dca'); q.px = 102; q.market(1, 100, 'dca')
    t('dca: the average is of what it holds now, not of old buys', near(avgEntryOf(q, 'dca'), 102 * (1 + SLIP)), avgEntryOf(q, 'dca'))
  }
  // Momentum: a downtrend then an uptrend crosses up once.
  {
    const k = createBook({ cash: 1000, maxLev: 20 }); k.px = 100
    const xs = [...Array.from({ length: 30 }, (_, i) => 100 - i * 0.5), ...Array.from({ length: 30 }, (_, i) => 85 + i)]
    const bars = xs.map((c, i) => bar(i, c, c + 0.1, c - 0.1, c))
    drive(k, bot('momentum', { fast: 3, slow: 8, usd: 200 }), bars)
    t('momentum: long after the fast average crosses above the slow one', heldBy(k, 'momentum') > 0)
  }
  // Dip buyer: RSI under 30 buys; recovery sells.
  {
    t('rsi: straight down is 0, straight up 100', rsi([5, 4, 3, 2, 1], 4) === 0 && rsi([1, 2, 3, 4, 5], 4) === 100)
    const k = createBook({ cash: 1000, maxLev: 20 }); k.px = 100
    const xs = [100, 99, 98, 97, 96, 95, 96, 98, 100, 102]
    drive(k, bot('dip', { len: 3, buy: 30, sell: 55, usd: 200 }), xs.map((c, i) => bar(i, c, c + 0.05, c - 0.05, c)))
    const dip = k.fills.filter(f => f.tag === 'dip')
    t('dip: bought the dip and sold the recovery', dip.length === 2 && dip[0].side > 0 && dip[1].side < 0 && dip[1].pnl > 0, dip)
  }
  // Breakout: a close above the 3-candle high goes long.
  {
    const k = createBook({ cash: 1000, maxLev: 20 }); k.px = 100
    drive(k, bot('breakout', { look: 3, usd: 200 }), [bar(0, 100, 101, 99, 100), bar(1, 100, 101, 99, 100), bar(2, 100, 101, 99, 100), bar(3, 100, 103, 100, 102.5)])
    t('breakout: long on the close above the range', heldBy(k, 'breakout') > 0)
  }
  // Trailing stop: manages YOUR position, and only ever tightens.
  {
    const k = createBook({ cash: 1000, maxLev: 20 }); k.px = 100
    k.market(1, 500)
    const tr = bot('trail', { pct: 2 })
    drive(k, tr, [bar(0, 100, 104, 100, 104)])
    t('trail: the stop sits 2% under the best price', near(k.sl, 104 * 0.98), k.sl)
    drive(k, tr, [bar(1, 104, 104, 103, 103.2)])
    t('trail: and never moves back down', near(k.sl, 104 * 0.98))
    drive(k, tr, [bar(2, 103.2, 103.3, 101, 101.5)])
    t('trail: a fall through it closes the position', k.sz === 0 && k.fills.some(f => f.kind === 'stop'))
  }
  // A bot closes only what it opened.
  {
    const k = createBook({ cash: 1000, maxLev: 20 }); k.px = 100; k.setLev(3)
    k.market(1, 1000)   // yours
    const xs = [100, 99, 98, 97, 96, 95, 96, 98, 100, 102]
    drive(k, bot('dip', { len: 3, buy: 30, sell: 55, usd: 200 }), xs.map((c, i) => bar(i, c, c + 0.05, c - 0.05, c)))
    t('your own position is left alone when a bot exits', near(k.sz, 10) && k.fills.filter(f => f.tag === 'dip').length === 2, k.sz)
  }
}

console.log('\n-- the run\'s history --')
{
  const v = fs.readFileSync('src/mktreplayview.js', 'utf8')
  t('it lists the run\'s trades, saying whose', v.includes('function histHtml(') && v.includes("f.tag ? '🤖 ' + esc(botName(f.tag)) : T('You', 'Tú')"))
  t('during play and at the end', (v.match(/histHtml\(T\('History · this run'/g) ?? []).length === 2)
  t('and keeps nothing after the run (no storage of fills)', !/localStorage\.setItem\([^)]*fills/.test(v))
  t('cards are rebuilt only when they change, so typing in them is not wiped', v.includes('if (!el || run.keys[id] === key) return el'))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
