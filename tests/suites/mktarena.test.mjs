// Infinite Forest: the Bot Pit's bots trading a past day (src/mktreplayarena.js).
//
// Asked: "i would like to have the bots in the arena to be also usable in the market replay".
// The same decide() as live, with the context rebuilt for a moment in the past. What this pins:
//   - nothing from after the start reaches a bot (a candle still forming then is dropped);
//   - one coin: the rule applied to the run's coin alone, and the live Bot Pit unchanged;
//   - live sizing, its own stop, and the day's cooldown after a stop-out.
import fs from 'node:fs'
import { ARENA, closedBy, series, load, makeArenaBot, rateAt, arenaTag } from '../../src/mktreplayarena.js'
import { AGENTS, universeOf, liquidUniverse } from '../../src/agents.js'
import { createBook, barPath } from '../../src/mktreplay.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))
const H = 3600e3, D = 24 * H
const start = Date.UTC(2026, 9, 10, 13, 15)

console.log('\n-- nothing from after the start --')
{
  const rows = [{ t: start - 2 * D, o: 1, h: 1, l: 1, c: 1 }, { t: start - D - 13.25 * H, o: 1, h: 1, l: 1, c: 1 }, { t: Math.floor(start / D) * D, o: 1, h: 99, l: 0.1, c: 50 }]
  const k = closedBy(rows, D, start)
  t('the daily candle still forming at the start is dropped (its high and low are the future)', k.length === 2 && !k.some(x => x.h === 99), k)
  let asked = []
  const get = async (iv, s, e) => { asked.push({ iv, s, e }); return [] }
  await load({ start, get, funding: async () => [], oracle: true })
  t('every history request ends before the start', asked.length === 4 && asked.every(a => a.e < start), asked)
}

console.log('\n-- building candles as the run plays --')
{
  const closed = [{ t: 0, o: 1, h: 2, l: 1, c: 2, v: 1 }]
  const pieces = [{ t: D, o: 2, h: 3, l: 2, c: 3, v: 1 }, { t: D + H, o: 3, h: 5, l: 1, c: 4, v: 1 }]
  const s = series(closed, pieces, D)
  t('later pieces become the next candle: open of the first, high/low of all, close of the last', s.length === 2 && s[1].o === 2 && s[1].h === 5 && s[1].l === 1 && s[1].c === 4, s)
  t('the funding rate in force is the last one paid', rateAt([{ time: 1, rate: 0.1 }, { time: 5, rate: 0.2 }], 4) === 0.1 && rateAt([{ time: 5, rate: 1 }], 4) === null)
}

console.log('\n-- one coin, and the live Bot Pit unchanged --')
{
  const mk = (n, f) => Array.from({ length: n }, (_, i) => ({ t: i * D, o: f(i), h: f(i) * 1.01, l: f(i) * 0.99, c: f(i), v: 1000 }))
  const daily = { ETH: mk(80, i => 100 - i * 0.6) }
  t('live (no ctx.only): the universe is the most-traded markets, as before', JSON.stringify(universeOf({ daily })) === JSON.stringify(liquidUniverse(daily)))
  t('live: one market is too few to look, so Momentum answers null', AGENTS.find(a => a.id === 'momentum').decide({ now: 80 * D, daily, held: [] }) === null)
  t('ctx.only: the rule runs on that coin', universeOf({ daily, only: 'ETH' })[0] === 'ETH')
  t('and still needs its 60 days of history', universeOf({ daily: { ETH: mk(30, () => 1) }, only: 'ETH' }).length === 0)
  t('every Bot Pit bot but HODL is offered', JSON.stringify(ARENA.map(a => a.id)) === JSON.stringify(AGENTS.filter(a => !a.baseline).map(a => a.id)))
}

console.log('\n-- a Bot Pit bot trading the run --')
{
  // ETH down ~20% over 30 days and still falling this week: Bear shorts it, with its 12% stop.
  const d1 = Array.from({ length: 90 }, (_, i) => { const c = 100 - i * 0.5; return { t: start - (90 - i) * D - 13.25 * H, o: c, h: c + 0.2, l: c - 0.2, c, v: 1000 } })
  const data = { d1, h1: [], fundingBefore: [], h4: null, w1: null }
  const book = createBook({ cash: 1000, maxLev: 25 }); book.setLev(5)
  book.px = d1.at(-1).c; book.t = start
  const played = []
  const bear = ARENA.find(a => a.id === 'bear')
  const bot = makeArenaBot(bear, () => ({ coin: 'ETH', data, played: () => played, rates: [], barMs: 900_000 }))
  bot.start({ book })
  const f = book.fills[0]
  t('Bear opens a short on the run\'s coin, tagged as its own', f && f.side < 0 && f.tag === arenaTag('bear'), book.fills)
  t('sized as live: equity × its leverage ÷ its slots', f && Math.abs(f.sz * book.px - 1000 * bear.lev / bear.max) < 2, f && f.sz * book.px)
  t('with its own 12% stop resting', book.stops.length === 1 && Math.abs(book.stops[0].trigger / book.px - 1.12) < 1e-9 && book.stops[0].side > 0, book.stops)
  t('and the reason in its journal', /30d/.test(bot.journal.at(-1)?.why ?? ''), bot.journal)
  // A spike through the stop: it fills as a market exit at the trigger.
  const spike = { t: start, o: book.px, h: book.px * 1.2, l: book.px, c: book.px * 1.15 }
  const p = barPath(spike, Math.sign(book.sz))
  book.tick(spike.o, spike.t); for (const x of p.slice(1)) book.tick(x, spike.t + 1)
  t('the stop closes it', book.sz === 0 && book.fills.some(x => x.kind === 'stop' && x.tag === arenaTag('bear')))
  // Next day the trend still says short, but it was stopped out: a day's cooldown, as live.
  played.push({ t: start, o: spike.o, h: spike.h, l: spike.l, c: spike.c, v: 0 })
  bot.onBar({ book, bar: { t: start + 12 * H } })
  t('not reopened inside the day\'s cooldown', book.sz === 0)
}

console.log('\n-- the screen --')
{
  const v = fs.readFileSync('src/mktreplayview.js', 'utf8')
  t('Bot Pit bots are offered beside the strategies', v.includes("<optgroup label=\"${T('Bot Pit bots'") && v.includes('ARENA.map(a =>'))
  t('their history is loaded through the metered client, once per run', v.includes('if (!r.arena) r.arena = await loadArena(') && v.includes('infoClient.candleSnapshot({ coin: r.coin, interval, startTime, endTime })'))
  t('it says what differs from live (one coin; no order book for the Oracle)', v.includes('here its rule is applied to') && v.includes('without the order book'))
  t('renamed: Infinite Forest', v.includes("T('Infinite Forest', 'Bosque Infinito')") && !v.includes("T('Market Replay'"))
  const h = fs.readFileSync('index.html', 'utf8')
  // A tab on desktop now (the menu and the sidebar), full screen from the phone's More.
  t('and in the menus', />Infinite Forest<\/button>/.test(h) && /<span>Infinite Forest<\/span>/.test(h) && h.includes(`onclick="switchTab('forest',this)">Infinite Forest`) && !/>Market Replay</.test(h))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
