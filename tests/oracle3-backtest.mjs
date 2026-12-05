// Oracle 1.0 against Oracle 3.0 (src/oracle3.js), replayed on the Oracle's real call log and the
// server's 4h candles (tests/_oraclesim.mjs). Not in npm test: it needs the server's data.
//
// The call log is complete only from 2026-11-27 (the log compacts older entries), so the main
// window starts there, seeded with the three positions 1.0 really held then — the replay of 1.0
// matches its live journal (MANTA, GMX, 2Y, CRDO; peak +18.6% vs live +19.4%). Six days is a small
// sample: read it as "does the mechanism do what it says", not as a forecast.
//
// Pack the data (read-only):
//   ssh … 'cd /root/hliq-v2/data && node -e "…entries.filter(h 24|1) → [coin,hours,score,sigma,t]"' > ol.json
//   ssh … 'cd /root/hliq-v2/data/oracle && node -e "…candles[\"4h\"] since 11-19 → {coin:[[t,o,h,l,c]]}"' > c4h.json
// Run:  node tests/oracle3-backtest.mjs --log=ol.json --candles=c4h.json
import fs from 'node:fs'
import { simulate } from './_oraclesim.mjs'
import { AGENTS } from '../src/agents.js'
import { makeOracle3, ORACLE3, oracle3x3, oracle4 } from '../src/oracle3.js'

const arg = (k) => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').split('=')[1]
const log = JSON.parse(fs.readFileSync(arg('log'))), candles = JSON.parse(fs.readFileSync(arg('candles')))
const to = arg('to') ? Date.parse(arg('to')) : Math.max(...log.map(e => e[4]))
const o1 = AGENTS.find(a => a.id === 'oracle')
const seed = [
  { coin: 'HMSTR', side: 'short', sz: 4839506, entry: 0.0001349595, stop: 0.00014697919 },
  { coin: 'MANTA', side: 'short', sz: 18178.4, entry: 0.035929218, stop: 0.03855134 },
  { coin: 'GMX', side: 'long', sz: 81.46, entry: 8.08072349, stop: 7.4668973 },
]
const V = {
  'Oracle 1.0': o1,
  'Oracle 3.0': makeOracle3(),
  'Oracle 3.0x3': oracle3x3,
  'Oracle 4.0': oracle4,
  '4.0, risk cap kept': makeOracle3({ ...ORACLE3, stopOnFade: true }),
  '4.0, stop as 3.0': makeOracle3({ ...ORACLE3, uncapAt: 90 }),
  '3.0x3, risk cap 7.5%': makeOracle3({ ...ORACLE3, risk: 0.075 }, { lev: 3 }),
  '3.0, no 4th slot': { ...makeOracle3(), max: 3 },
  '3.0, no risk cap': makeOracle3({ ...ORACLE3, risk: null }),
  '3.0, risk cap 4%': makeOracle3({ ...ORACLE3, risk: 0.04 }),
  '3.0, risk cap 6%': makeOracle3({ ...ORACLE3, risk: 0.06 }),
  'risk cap 5% only (no trims)': makeOracle3({ ...ORACLE3, steps: [] }),
  '3.0, steps 4/8/12%': makeOracle3({ ...ORACLE3, steps: [{ at: 0.04, lock: 0 }, { at: 0.08, lock: 0.5 }, { at: 0.12, lock: 0.6 }] }),
  '3.0, steps 7/14/21%': makeOracle3({ ...ORACLE3, steps: [{ at: 0.07, lock: 0 }, { at: 0.14, lock: 0.5 }, { at: 0.21, lock: 0.6 }] }),
  '3.0, always half': makeOracle3({ ...ORACLE3, small: 0.5 }),
  '3.0, trims only (no stop moves)': makeOracle3({ ...ORACLE3, steps: ORACLE3.steps.map(s => ({ ...s, lock: -99 })) }),
}
const windows = [
  ['live book from 11-27 (seeded with 1.0\'s positions)', Date.parse('2026-11-27T01:00:00Z'), { seed, seedEq: 1026.9 }],
  ['fresh $1,000 from 11-27', Date.parse('2026-11-27T01:00:00Z'), {}],
  ['fresh $1,000 from 11-29', Date.parse('2026-11-29T01:00:00Z'), {}],
]
for (const [name, from, extra] of windows) {
  console.log(`\n== ${name} → ${new Date(to).toISOString().slice(0, 13)} ==`)
  console.log('bot'.padEnd(34), 'end'.padStart(7), 'ret'.padStart(7), 'best'.padStart(7), 'gave back'.padStart(10), 'maxDD'.padStart(7), 'trims'.padStart(6))
  for (const [label, bot] of Object.entries(V)) {
    const r = simulate(bot, { log, candles, from, to, ...extra })
    const start = extra.seedEq ?? 1000
    const peak = Math.max(...r.curve.map(c => c[1]))
    console.log(label.padEnd(34), r.end.toFixed(0).padStart(7), ((r.end / 1000 - 1) * 100).toFixed(1).padStart(6) + '%', ((peak / 1000 - 1) * 100).toFixed(1).padStart(6) + '%',
      ((peak - r.end) / 1000 * 100).toFixed(1).padStart(9) + '%', r.maxDD.toFixed(1).padStart(6) + '%', String(r.journal.filter(j => j.kind === 'trim').length).padStart(6))
    if (process.argv.includes('--journal') && label === 'Oracle 3.0') for (const j of r.journal) console.log('   ', new Date(j.t).toISOString().slice(5, 13), j.kind.padEnd(5), j.coin.padEnd(11), j.side.padEnd(5), j.pnl != null ? j.pnl.toFixed(1).padStart(7) : '       ', j.why)
    void start
  }
}
