// Rekt-01: which sides it trades, and clearing its trades without its learning.
//
// "i would like to add a new setting for that bot to have an option of trading both sides, or
// just one side" and "currently i would want to just clean my tx but not what it has learned".
import fs from 'fs'
import os from 'os'
import { join } from 'path'
import { rektAgent, cleanConfig, initLearn } from '../../src/rekt.js'
import { createAgentRunner } from '../../src/agentrunner.js'
import { createPaperHost } from '../../src/paperhost.js'

let pass = 0, fail = 0
const t = (n, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(ok ? '  PASS' : '  FAIL', n, ok ? '' : `→ ${JSON.stringify(got)} (wanted ${JSON.stringify(want)})`) }
const H = 3600e3, D = 24 * H, NOW = Date.UTC(2026, 10, 28, 12)
const days = (drift) => { const out = []; let p = 100; for (let i = 89; i >= 0; i--) { p *= 1 + drift; out.push({ t: NOW - i * D, o: p, h: p, l: p, c: p, v: 1e6 }) } return out }

console.log('-- sides --')
t('both sides by default', cleanConfig({}).sides, 'both')
t('long or short only, kept as given', [cleanConfig({ sides: 'long' }).sides, cleanConfig({ sides: 'short' }).sides], ['long', 'short'])
t('anything else is both', cleanConfig({ sides: 'sideways' }).sides, 'both')

// UP trends up and DN down: with nothing else to go on, a long on UP and a short on DN.
const daily = { UP: days(0.01), DN: days(-0.01) }
const ctx = (sides, held = []) => ({
  now: NOW, daily, readings: {}, funding: {}, marks: { UP: 1, DN: 1 }, held, cool: {}, learn: initLearn(NOW - 10 * D),
  config: cleanConfig({ style: 'aggressive', sides, markets: { mode: 'allow', list: ['UP', 'DN'] } }), equity: 1000, rng: () => 0.99,
})
const picks = (sides, held) => rektAgent.decide(ctx(sides, held)).map(w => w.coin + ':' + w.side).sort()
t('both: long the riser, short the faller', picks('both'), ['DN:short', 'UP:long'])
t('long only: just the long', picks('long'), ['UP:long'])
t('short only: just the short', picks('short'), ['DN:short'])
t('switched to short only, a held long is closed', picks('short', [{ coin: 'UP', side: 'long', openedAt: NOW - H }]), ['DN:short'])

console.log('-- clear trades: a fresh account, the learning kept --')
const dir = fs.mkdtempSync(join(os.tmpdir(), 'rektctl-'))
const oracleDir = join(dir, 'oracle')
fs.mkdirSync(oracleDir, { recursive: true })
for (const [coin, c] of Object.entries({ ...daily, BTC: days(0.001) })) fs.writeFileSync(join(oracleDir, coin + '.json'), JSON.stringify({ coin, candles: { '1d': c } }))
const main = { BTC: '100', UP: String(daily.UP.at(-1).c), DN: String(daily.DN.at(-1).c) }
const post = async (b) => b.type === 'allMids' ? { ...main }
  : b.type === 'metaAndAssetCtxs' ? [{ universe: Object.keys(main).map(n => ({ name: n, szDecimals: 3, maxLeverage: 20 })) }, Object.keys(main).map(() => ({}))]   // no funding: the trend alone decides
  : {}
let clock = NOW
const runner = createAgentRunner({ dir: join(dir, 'agents'), paperHost: createPaperHost({ dir: join(dir, 'paper') }), post, readings: () => ({}), oracleDir, now: () => clock, log: { warn() {} }, agents: [rektAgent] })
const origNow = Date.now
Date.now = () => clock
try {
  runner.saveConfig({ style: 'aggressive', markets: { mode: 'allow', list: ['UP', 'DN'] } })
  await runner.tick()
  const before = runner._state().agents.rekt01
  t('it traded something to clear', before.journal.some(j => j.kind === 'open'), true)
  // What it has learned, made distinctive so it can be recognised afterwards.
  const stf = join(dir, 'agents', 'state.json')
  const st = JSON.parse(fs.readFileSync(stf, 'utf8'))
  st.agents.rekt01.learn.w = { oracle: 0.1, momentum: 0.2, reversion: 0.6, funding: 0.1 }
  st.agents.rekt01.learn.arms.stop['5'] = { n: 3, sum: 1.5 }
  fs.writeFileSync(stf, JSON.stringify(st))

  runner.control('reset')
  clock += 60e3
  await runner.tick()
  const after = runner._state().agents.rekt01
  const sum = JSON.parse(fs.readFileSync(runner.summaryFile, 'utf8')).agents.find(a => a.id === 'rekt01')
  t('its learned weights are kept', after.learn.w, { oracle: 0.1, momentum: 0.2, reversion: 0.6, funding: 0.1 })
  t('…and what its stops taught it', after.learn.arms.stop['5'], { n: 3, sum: 1.5 })
  t('its old trades are gone from the record', after.journal.filter(j => j.t < clock - 60e3).length, 0)
  t('it says what happened', after.journal.some(j => /trades cleared/.test(j.why ?? '')), true)
  t('a fresh $1,000 account', Math.round(sum.start), 1000)
} finally {
  Date.now = origNow
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
