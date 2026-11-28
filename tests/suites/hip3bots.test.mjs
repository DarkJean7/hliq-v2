// The Bot Pit and HIP-3, and margin that fits.
//
// "make the price history include hip-3 markets", "make sure all bots accept hip3. also make
// sure they adjust margin to avoid error". The Oracle bot had journalled "Not enough margin
// ($294–$309 free)" for VVV every hour for a day: every position was sized as an equal share of
// equity, whatever the open ones had already taken. Driven through the real runner and the real
// paper engine, against a stubbed exchange with one HIP-3 dex.
import fs from 'fs'
import os from 'os'
import { join } from 'path'
import { liquidUniverse } from '../../src/agents.js'
import { createAgentRunner } from '../../src/agentrunner.js'
import { createPaperHost } from '../../src/paperhost.js'
import { resolveMarket, allowed, cleanConfig, universeOf } from '../../src/rekt.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))
const H = 3600e3, D = 24 * H
const NOW = Date.UTC(2026, 10, 24, 12)
const days = (n, drift, vol) => { const out = []; let p = 100; for (let i = n - 1; i >= 0; i--) { p *= 1 + drift; out.push({ t: NOW - i * D, o: p, h: p, l: p, c: p, v: vol }) } return out }

console.log('-- names: "NVDA" is xyz:NVDA --')
const daily = { BTC: days(90, 0.001, 1e6), A: days(90, 0.002, 9e5), B: days(90, 0.002, 8e5), 'xyz:NVDA': days(90, 0.004, 5e6) }
t('a bare name resolves to its HIP-3 market', resolveMarket('NVDA', daily) === 'xyz:NVDA')
t('a main-dex name stays itself', resolveMarket('BTC', daily) === 'BTC')
t('a name with its dex is taken as given', resolveMarket('xyz:NVDA', daily) === 'xyz:NVDA')
t('an unknown name stays the name (no history: it scores nothing)', resolveMarket('ZZZ', daily) === 'ZZZ')
const cfg = cleanConfig({ markets: { mode: 'allow', list: ['NVDA', 'xyz:meta'] } })
t('settings keep a dex-qualified name, dex lower case', cfg.markets.list.join() === 'NVDA,xyz:META', cfg.markets.list)
t('"NVDA" in the list allows xyz:NVDA', allowed('xyz:NVDA', cfg) && !allowed('xyz:TSLA', cfg))
t('Rekt-01 watches xyz:NVDA when told "NVDA"', universeOf({ daily }, cfg).includes('xyz:NVDA'))
t('every bot\'s market pick includes HIP-3 markets on the same terms', liquidUniverse(daily, 25)[0] === 'xyz:NVDA')

console.log('-- the runner: HIP-3 priced, margin that fits --')
const dir = fs.mkdtempSync(join(os.tmpdir(), 'hip3bots-'))
const oracleDir = join(dir, 'oracle')
fs.mkdirSync(oracleDir, { recursive: true })
for (const [coin, c] of Object.entries(daily)) fs.writeFileSync(join(oracleDir, coin.replace(':', '_') + '.json'), JSON.stringify({ coin, candles: { '1d': c } }))
const paperHost = createPaperHost({ dir: join(dir, 'paper') })
let clock = NOW
const main = { BTC: '100', A: '100', B: '100' }, xyz = { 'xyz:NVDA': '200' }
const posts = []
const post = async (body) => {
  posts.push(body)
  if (body.type === 'allMids') return body.dex === 'xyz' ? { ...xyz } : { ...main }
  if (body.type === 'metaAndAssetCtxs' && body.dex === 'xyz') return [{ universe: [{ name: 'xyz:NVDA', szDecimals: 3, maxLeverage: 10, marginMode: 'noCross' }] }, [{ funding: '0.00001' }]]
  if (body.type === 'metaAndAssetCtxs') return [{ universe: Object.keys(main).map(n => ({ name: n, szDecimals: 3, maxLeverage: 20 })) }, Object.keys(main).map(() => ({ funding: '0.00001' }))]
  return {}
}
// Oracle calls: A and B now; xyz:NVDA joins an hour later. A wide sigma keeps the stops far away.
let readings = { A: { score: 70, sigma: 0.2, t: NOW - 60e3 }, B: { score: 65, sigma: 0.2, t: NOW - 60e3 } }
const runner = createAgentRunner({ dir: join(dir, 'agents'), paperHost, post, readings: () => readings, oracleDir, now: () => clock, log: { warn: () => {} } })
const origNow = Date.now
Date.now = () => clock
try {
  await runner.tick()
  const o1 = JSON.parse(fs.readFileSync(runner.summaryFile, 'utf8')).agents.find(a => a.id === 'oracle')
  t('the Oracle bot opens A and B', o1.positions.map(p => p.coin).sort().join() === 'A,B', o1.positions.map(p => p.coin))
  t('the HIP-3 dex is priced before the bots decide', posts.some(b => b.type === 'allMids' && b.dex === 'xyz'))

  // Both go 15% against it: the equal share for a third ($326 of margin) no longer fits.
  main.A = '85'; main.B = '85'
  readings = { ...readings, A: { ...readings.A, t: NOW + H }, B: { ...readings.B, t: NOW + H }, 'xyz:NVDA': { score: 80, sigma: 0.2, t: NOW + H } }
  clock = NOW + H + 60e3
  await runner.tick()
  const o2 = JSON.parse(fs.readFileSync(runner.summaryFile, 'utf8')).agents.find(a => a.id === 'oracle')
  const nv = o2.positions.find(p => p.coin === 'xyz:NVDA')
  const opened = o2.journal.find(j => j.coin === 'xyz:NVDA' && j.kind === 'open')
  t('it opens the HIP-3 market, xyz:NVDA', !!nv && !!opened, o2.journal.slice(0, 4))
  t('…sized to the free margin, not refused: no "Not enough margin"', !o2.journal.some(j => j.kind === 'error'), o2.journal.filter(j => j.kind === 'error'))
  const fullShare = o1.equity * 0.98 * 2 / 3
  t('…smaller than the equal share it could not afford', opened && opened.sz * 200 < fullShare - 1, { notional: opened?.sz * 200, fullShare })
  t('…at HIP-3 leverage it is allowed (≤ 10×)', nv && nv.lev <= 10, nv)
  // xyz:NVDA is stubbed isolated-only (marginMode noCross), as some HIP-3 markets are.
  t('…and isolated, because that market forbids cross', nv && nv.cross === false, nv)

  t('the free margin went to it, nearly all of it', (o2.cash ?? 0) < 10, o2.cash)
} finally {
  Date.now = origNow
  fs.rmSync(dir, { recursive: true, force: true })
}

const src = fs.readFileSync('src/agentrunner.js', 'utf8')
t('the runner caps every new position by the free margin', src.includes('const notional = Math.min(target, free * 0.97 * lev)'))
t('and says once a day when there is too little to open anything', src.includes("kind: 'skip', coin: w.coin, why: `not enough free margin"))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
