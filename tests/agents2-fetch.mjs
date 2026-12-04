// Candles for the Bot Pit backtests, straight from Hyperliquid.
//
// tests/agents2-backtest.mjs wants the server's own files (data/oracle/<coin>.json), packed over
// ssh. That is fine on a box that has them and useless anywhere else, which is why the backtest
// could not be run at all from a fresh checkout. This fetches the same thing from the public
// /info endpoint instead, so the backtest is runnable by anyone with a terminal.
//
// It writes BOTH resolutions:
//   daily  what the live bots read (src/agentrunner.js daily()), and what the old flat file held
//   h4     4-hour candles, so a simulation can step inside the day
// The 4h series is what makes a cadence change measurable. The live bots read daily candles whose
// LAST one is patched to the live price (src/oraclelogger.js patchLast), so a bot that runs more
// often than daily sees a moving last close and a moving average — and a daily stepper cannot
// show that either way. 4h is also the finest the production logger keeps (SPAN in oraclelogger),
// so nothing here pretends to a resolution the live bots would not have had.
//
// WEIGHT. Hyperliquid meters by IP, 1200/min shared across /info and /exchange, and candles cost
// 1 per 60 returned — so this is ~36 per coin and would trip the limiter if fired at once. It is
// paced to a fraction of the budget (RATE below) and prints what it spent. Keep --coins modest.
//
//   node tests/agents2-fetch.mjs --out=tests/fixtures/daily.json
//   node tests/agents2-fetch.mjs --out=/tmp/d.json --coins=40 --days=500 --h4days=270
import fs from 'node:fs'
import { dirname } from 'node:path'

const arg = (k, d) => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=') || d
const OUT = arg('out', '')
const COINS = Number(arg('coins', 40))
const DAYS = Number(arg('days', 500))
const H4DAYS = Number(arg('h4days', 270))
if (!OUT) { console.log('usage: node tests/agents2-fetch.mjs --out=path.json [--coins=40] [--days=500] [--h4days=270]'); process.exit(2) }

const DAY = 864e5
const API = 'https://api.hyperliquid.xyz/info'
const RATE = 10              // weight per second to spend; the limiter refills at ~20
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

let spent = 0, peak = 0, bucket = 0, last = Date.now()
/** Claim weight BEFORE the request, then wait for it: check-then-act on a shared budget is a race. */
async function claim(w) {
  bucket += w; spent += w; peak = Math.max(peak, bucket)
  const need = (bucket / RATE) * 1000 - (Date.now() - last)
  if (need > 0) await sleep(need)
  bucket = 0; last = Date.now()
}

async function post(body, weight) {
  await claim(weight)
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      if (r.status === 429) { await sleep(2000 * (i + 1)); continue }
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return await r.json()
    } catch (e) {
      if (i === 3) throw e
      await sleep(1000 * (i + 1))
    }
  }
}

const rows = (c) => (c ?? []).map(k => [k.t, Number(k.o), Number(k.h), Number(k.l), Number(k.c), Number(k.v)])
  .filter(r => r.every(Number.isFinite)).sort((a, b) => a[0] - b[0])

console.log(`universe: top ${COINS} main-dex perps by 24h volume`)
const [meta, ctxs] = await post({ type: 'metaAndAssetCtxs' }, 20)
const universe = (meta?.universe ?? [])
  .map((u, i) => ({ coin: u?.name, delisted: !!u?.isDelisted, vlm: Number(ctxs?.[i]?.dayNtlVlm) || 0 }))
  .filter(x => x.coin && !x.delisted)
  .sort((a, b) => b.vlm - a.vlm)
  .slice(0, COINS)
console.log(universe.map(x => x.coin).join(' '))

const now = Date.now()
const daily = {}, h4 = {}
for (const { coin } of universe) {
  try {
    const d = await post({ type: 'candleSnapshot', req: { coin, interval: '1d', startTime: now - DAYS * DAY, endTime: now } }, Math.ceil(DAYS / 60))
    const q = await post({ type: 'candleSnapshot', req: { coin, interval: '4h', startTime: now - H4DAYS * DAY, endTime: now } }, Math.ceil(H4DAYS * 6 / 60))
    const dr = rows(d), qr = rows(q)
    if (dr.length < 60) { console.log(`  ${coin.padEnd(10)} skipped (${dr.length} daily)`); continue }
    daily[coin] = dr; h4[coin] = qr
    console.log(`  ${coin.padEnd(10)} ${String(dr.length).padStart(4)} daily  ${String(qr.length).padStart(5)} 4h`)
  } catch (e) {
    console.log(`  ${coin.padEnd(10)} FAILED ${e.message}`)
  }
}

fs.mkdirSync(dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify({ at: now, daily, h4 }))
const n = Object.keys(daily).length
console.log(`\n${n} coins → ${OUT}  (${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB)`)
console.log(`weight spent ${spent}, largest single burst ${peak}`)
if (!n) process.exit(1)
