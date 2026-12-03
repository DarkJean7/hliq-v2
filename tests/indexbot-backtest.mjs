// Insolvent Index (src/indexbot.js) replayed on the Oracle's real call log and the server's 4h
// candles (tests/_oraclesim.mjs), beside buying the index's perps and holding them. Not in npm
// test: it needs the server's data — packed as for tests/oracle3-backtest.mjs.
// The call log is complete only from 2026-11-27, so this is days, not months: it shows what the
// rules do, not what they will return.
// Run:  node tests/indexbot-backtest.mjs --log=ol.json --candles=c4h.json [--journal]
import fs from 'node:fs'
import { simulate } from './_oraclesim.mjs'
import { makeIndexBot, INDEX_BOT } from '../src/indexbot.js'

const arg = (k) => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').split('=')[1]
const log = JSON.parse(fs.readFileSync(arg('log'))), candles = JSON.parse(fs.readFileSync(arg('candles')))
const to = arg('to') ? Date.parse(arg('to')) : Math.max(...log.map(e => e[4]))
// The featured "insolvent" index as published (2026-12-03): two of its eleven are spot.
const index = ['HYPE', 'SOL', 'PUMP', 'UNI', 'PYTH', 'xyz:CRCL', 'PURR', 'NEAR', 'VVV'].map(coin => ({ coin, kind: coin.includes(':') ? 'hip3' : 'perp', side: 'long' }))
  .concat([{ coin: '@700', kind: 'spot' }, { coin: '@334', kind: 'spot' }])
const V = {
  'Insolvent Index': makeIndexBot(),
  'long only': makeIndexBot({ ...INDEX_BOT, shortIn: 999 }),
  'no rotation': makeIndexBot({ ...INDEX_BOT, rotateIn: 999 }),
  'no profit-taking': makeIndexBot({ ...INDEX_BOT, steps: [] }),
}
// Buy and hold: $180 at 3× in each of the 9, entered at `from` (what the index itself did).
function hold(from) {
  const px = (c, T) => { const k = (candles[c] ?? []).find(x => x[0] <= T && T < x[0] + 4 * 3600e3); return k ? k[1] + (k[4] - k[1]) * ((T - k[0]) / (4 * 3600e3)) : null }
  let pnl = 0
  for (const { coin } of index.filter(i => i.kind !== 'spot')) { const a = px(coin, from), b = px(coin, to); if (a && b) pnl += 180 * (b / a - 1) }
  return pnl
}
for (const from of [Date.parse('2026-11-27T01:00:00Z'), Date.parse('2026-11-29T01:00:00Z')]) {
  console.log(`\n== fresh $1,000 from ${new Date(from).toISOString().slice(0, 10)} → ${new Date(to).toISOString().slice(0, 13)} ==`)
  for (const [label, bot] of Object.entries(V)) {
    const r = simulate(bot, { log, candles, from, to, index })
    const peak = Math.max(...r.curve.map(c => c[1]))
    console.log(label.padEnd(18), r.end.toFixed(0).padStart(6), `${r.ret.toFixed(1)}%`.padStart(7), `best ${((peak / 1000 - 1) * 100).toFixed(1)}%`.padStart(11), `dd ${r.maxDD.toFixed(1)}%`.padStart(9),
      `opens ${r.journal.filter(j => j.kind === 'open').length}`.padStart(9), `trims ${r.journal.filter(j => j.kind === 'trim').length}`.padStart(8), 'open now:', r.open.join(','))
    if (process.argv.includes('--journal') && label === 'Insolvent Index') for (const j of r.journal) console.log('   ', new Date(j.t).toISOString().slice(5, 13), j.kind.padEnd(5), j.coin.padEnd(9), j.side.padEnd(5), j.pnl != null ? j.pnl.toFixed(1).padStart(7) : '       ', j.why)
  }
  console.log('hold the 9 perps'.padEnd(18), `PnL $${hold(from).toFixed(0)} on $1,620 notional`)
}
