// Bot Pit 2.0 vs 1.0 on history: "do the fixes 1 and 2 (backtest)". The candle bots — Momentum,
// Dip buyer, Bull, Bear, Breakout — each version on its own $1,000, the same days, the same
// candles, the same costs (tests/_agentsim.mjs says what the simulation can and cannot see).
// The Oracle, Scalper and Funding bots are not here: the Oracle's call log keeps about a week and
// no funding history is on disk, so those are judged live.
//
// The candles are the server's: data/oracle/<coin>.json, the files the live bots read. Pack them:
//   ssh … 'cd /root/hliq-v2/data/oracle && node -e "…{coin: [[t,o,h,l,c,v],…]}…"' > daily.json
// Run:  node tests/agents2-backtest.mjs --data=path/to/daily.json [--json=out.json]
// Not in npm test: it needs that file, and it is a report, not a pass/fail.
import fs from 'node:fs'
import { AGENTS } from '../src/agents.js'
import { AGENTS_V2 } from '../src/agents2.js'
import { loadDaily, simulate, DAY } from './_agentsim.mjs'

const arg = (k) => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=') || null
const file = arg('data')
if (!file) { console.log('usage: node tests/agents2-backtest.mjs --data=daily.json'); process.exit(2) }
const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
// Either shape: the flat {coin: rows} the ssh one-liner produced, or the {daily, h4} that
// tests/agents2-fetch.mjs writes (h4 is what lets a simulation step inside the day).
const all = loadDaily(raw.daily ?? raw)
const h4 = raw.h4 ? loadDaily(raw.h4) : null
const lastT = Math.max(...Object.values(all).map(c => c.at(-1)?.t ?? 0))
const to = Math.floor(lastT / DAY) * DAY            // the last day with a candle (still forming: excluded)
const PAIRS = ['momentum', 'dip', 'bull', 'bear', 'breakout']
const bots = PAIRS.flatMap(id => [AGENTS.find(a => a.id === id), AGENTS_V2.find(a => a.v2 === id)])

const day = (t) => new Date(t).toISOString().slice(0, 10)
const btcRet = (from) => { const c = all.BTC; const a = c.find(k => k.t >= from)?.o, b = c.filter(k => k.t < to).at(-1)?.c; return (b / a - 1) * 100 }
const f1 = (x) => (x == null ? '—' : (x >= 0 ? '+' : '') + x.toFixed(1))

const periods = [
  ['last 12 months', to - 365 * DAY, to],
  ['last 6 months', to - 182 * DAY, to],
  ['last 3 months', to - 91 * DAY, to],
  ['the 6 months before that', to - 365 * DAY, to - 182 * DAY],
]
const out = {}
for (const [name, from, end] of periods) {
  const res = simulate(bots, all, { from, to: end })
  const btc = (() => { const c = all.BTC; const a = c.find(k => k.t >= from)?.o, b = c.filter(k => k.t < end).at(-1)?.c; return (b / a - 1) * 100 })()
  console.log(`\n== ${name}: ${day(from)} → ${day(end)}   (HODL BTC ${f1(btc)}%)`)
  console.log('bot'.padEnd(13), 'return'.padStart(8), 'max DD'.padStart(8), 'trades'.padStart(7), 'won'.padStart(6), 'PF'.padStart(6), 'stops'.padStart(6), 'fees'.padStart(7))
  for (const r of res) {
    console.log(r.id.padEnd(13), (f1(r.ret) + '%').padStart(8), (r.maxDD.toFixed(1) + '%').padStart(8), String(r.trades).padStart(7),
      (r.winRate == null ? '—' : r.winRate.toFixed(0) + '%').padStart(6), (r.pf == null ? '—' : r.pf.toFixed(2)).padStart(6), String(r.stops).padStart(6), ('$' + r.fees.toFixed(0)).padStart(7))
  }
  out[name] = { from, to: end, btc, bots: res.map(({ curve, tradesList, ...r }) => ({ ...r, curve: curve.filter((_, i) => i % 3 === 0) })) }
}
const j = arg('json')
if (j) fs.writeFileSync(j, JSON.stringify(out))
