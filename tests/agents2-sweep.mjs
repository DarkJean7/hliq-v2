// Does checking more often help, and does taking profit help? One variable at a time.
//
// Both questions came from a live complaint — "the bear 2.0 did almost 30% and lose it, we also
// didn't tp" — and neither could be answered by tests/agents2-backtest.mjs, which steps one day
// at a time and never reads a bot's `every` at all: a cadence change there produces byte-for-byte
// identical numbers. tests/_agentsim.mjs can now step every 4 hours and honours `every`, so the
// question is answerable.
//
// Four runs, so the two changes can be told apart (and so a win can be attributed):
//   base      as shipped: the candle bots decide once a day, no profit-taking
//   hourly    every = 1h, nothing else changed
//   tp        profit-taking on, cadence left daily
//   both      what is proposed
//
// EVERY RUN IS 4h-STEPPED, including `base`. A daily-stepped run is not a fair control: max
// drawdown is read off the equity curve and a 4h curve has six times the samples, so it finds
// dips a daily one steps straight over. Comparing a daily `base` against an hourly variant would
// credit the cadence with drawdown that was only ever a sampling artefact.
//
// The 4h step also bounds what "hourly" can be shown to do: the live bots would check every hour,
// this models them checking every four. It understates the change rather than flattering it.
//
//   node tests/agents2-sweep.mjs --data=d.json [--months=12] [--steps=0.06:0.25:0,...]
import fs from 'node:fs'
import { AGENTS_V2, TREND_TP } from '../src/agents2.js'
import { loadDaily, simulate, DAY, H4 } from './_agentsim.mjs'

const arg = (k, d) => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=') || d
const file = arg('data')
if (!file) { console.log('usage: node tests/agents2-sweep.mjs --data=daily.json [--months=12]'); process.exit(2) }
const HOUR = 3600e3
const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
if (!raw.h4) { console.log('this file has no 4h candles: refetch with tests/agents2-fetch.mjs'); process.exit(2) }
const all = loadDaily(raw.daily), h4 = loadDaily(raw.h4)

// The window is whatever BOTH series cover: the 4h history is shorter, and silently running the
// first months of it with no intraday candles would be a daily run wearing a 4h label.
const lastT = Math.max(...Object.values(all).map(c => c.at(-1)?.t ?? 0))
const h4From = Math.min(...Object.values(h4).filter(c => c.length).map(c => c[0].t))
const to = Math.floor(lastT / DAY) * DAY
const want = Number(arg('months', 12)) * 30 * DAY
const from = Math.max(to - want, Math.ceil(h4From / DAY) * DAY + 60 * DAY)   // +60d: liquidUniverse needs the history
const day = (t) => new Date(t).toISOString().slice(0, 10)
const f1 = (x) => (x == null ? '—' : (x >= 0 ? '+' : '') + x.toFixed(1))

const IDS = ['momentum2', 'dip2', 'bull2', 'bear2', 'breakout2']
const base = IDS.map(id => AGENTS_V2.find(a => a.id === id)).filter(Boolean)

// Profit-taking is turned OFF by emptying the steps, which is the one honest way to get a control
// out of the same code path the live bots run: no step ever fires, so takeProfit returns null and
// keepOnTrend behaves exactly as it did before the feature existed.
const SHIPPED = TREND_TP.steps
const parseSteps = (s) => s.split(',').map(x => { const [at, frac, lock] = x.split(':').map(Number); return { at, frac, lock } })
const custom = arg('steps') ? parseSteps(arg('steps')) : null
const withTp = custom ?? SHIPPED

const run = (label, { hourly, tp }) => {
  TREND_TP.steps = tp ? withTp : []
  const bots = base.map(b => (hourly ? { ...b, every: HOUR } : b))
  const res = simulate(bots, all, { from, to, h4, step: H4 })
  TREND_TP.steps = SHIPPED
  return { label, res }
}

console.log(`\n${day(from)} → ${day(to)}   4h steps   ${Object.keys(all).length} markets`)
console.log(`profit-taking steps: ${withTp.map(s => `+${(s.at * 100).toFixed(0)}% of acct → ${s.frac * 100}% off, lock ${s.lock}`).join(' | ')}`)

const runs = [
  run('base', { hourly: false, tp: false }),
  run('hourly', { hourly: true, tp: false }),
  run('tp', { hourly: false, tp: true }),
  run('both', { hourly: true, tp: true }),
]

const byBot = {}
for (const { label, res } of runs) for (const r of res) (byBot[r.id] ??= {})[label] = r

for (const id of IDS) {
  const rows = byBot[id]
  if (!rows) continue
  console.log(`\n── ${id}`)
  console.log('  variant'.padEnd(10), 'return'.padStart(9), 'max DD'.padStart(8), 'trades'.padStart(7), 'won'.padStart(6), 'PF'.padStart(6), 'stops'.padStart(6), 'trims'.padStart(6), 'fees'.padStart(7))
  for (const v of ['base', 'hourly', 'tp', 'both']) {
    const r = rows[v]; if (!r) continue
    console.log('  ' + v.padEnd(8), (f1(r.ret) + '%').padStart(9), (r.maxDD.toFixed(1) + '%').padStart(8), String(r.trades).padStart(7),
      (r.winRate == null ? '—' : r.winRate.toFixed(0) + '%').padStart(6), (r.pf == null ? '—' : r.pf.toFixed(2)).padStart(6),
      String(r.stops).padStart(6), String(r.trims ?? 0).padStart(6), ('$' + r.fees.toFixed(0)).padStart(7))
  }
}

// The portfolio view: these run side by side on their own $1,000, so what matters to the Bot Pit
// as a whole is the sum, not the best single bot.
console.log('\n── all five together (equal $1,000 each)')
console.log('  variant'.padEnd(10), 'return'.padStart(9), 'worst DD'.padStart(9), 'trades'.padStart(7), 'trims'.padStart(6))
for (const { label, res } of runs) {
  const ret = res.reduce((s, r) => s + r.ret, 0) / res.length
  const dd = Math.max(...res.map(r => r.maxDD))
  console.log('  ' + label.padEnd(8), (f1(ret) + '%').padStart(9), (dd.toFixed(1) + '%').padStart(9),
    String(res.reduce((s, r) => s + r.trades, 0)).padStart(7), String(res.reduce((s, r) => s + (r.trims ?? 0), 0)).padStart(6))
}

const j = arg('json')
if (j) fs.writeFileSync(j, JSON.stringify(Object.fromEntries(runs.map(({ label, res }) => [label, res.map(({ curve, tradesList, ...r }) => r)]))))
