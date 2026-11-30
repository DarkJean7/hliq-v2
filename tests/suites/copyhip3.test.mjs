// The copy bot on HIP-3 builder dexes — "add hip3 to the copy bot".
//
// It used to skip every xyz:/para: fill as "not a main-dex perp": following a Bot Pit bot or a
// wallet that trades stocks copied none of it. Driven here for real: strategies/copytrade.js runs
// against a stubbed Hyperliquid (tests/_hlstub-copy.mjs) and a stubbed paper feed, resuming a
// copy that holds 2 xyz:TSLA. In one poll the target halves its TSLA and opens xyz:NVDA, and the
// bot must:
//   - load the xyz dex and number its markets 100000 + 1*10000 + i, not by their place in it;
//   - see its TSLA on the xyz dex (the main dex's clearinghouseState does not list it — read
//     there, the copy reconciles to zero and the exit never goes);
//   - price both from the xyz dex's allMids;
//   - set leverage isolated and capped at the market's max (NVDA refuses cross, max 5×).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 400)))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copyhip3-'))
const LOG = path.join(dir, 'hl.jsonl')
fs.writeFileSync(LOG, '')
const ME = '0x2222222222222222222222222222222222222222'
const NAME = 'Momentum (agent)'
const now = Date.now()
// A copy that was running a minute ago, holding 2 TSLA on the builder dex.
fs.writeFileSync(path.join(dir, '.copytrade-state.json'), JSON.stringify({
  [`${ME}:paper:${NAME.toLowerCase()}`]: { mine: { 'xyz:TSLA': 2 }, paper: { realized: 0, entry: {} }, cursor: now - 30_000, seen: [], ts: now - 30_000 },
}))

const fills = [
  { coin: 'xyz:TSLA', side: 'A', sz: '5', px: '400', startPosition: '10', time: now - 5_000, tid: 1 },
  { coin: 'xyz:NVDA', side: 'B', sz: '10', px: '200', startPosition: '0', time: now - 4_000, tid: 2 },
  { coin: 'para:XYZ', side: 'B', sz: '1', px: '1', startPosition: '0', time: now - 3_000, tid: 3 },
]
const feed = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ fills, row: { positions: [] } }))
})
await new Promise(r => feed.listen(0, '127.0.0.1', r))

const out = []
const child = spawn(process.execPath, [
  '--import', pathToFileURL(path.join(root, 'tests', '_hlstub-copy.mjs')).href,
  path.join(root, 'strategies', 'copytrade.js'),
  '--address', ME, '--paper-target', NAME, '--scale', '20', '--max-usd', '1000', '--leverage', '8', '--interval', '10',
], { cwd: dir, env: { ...process.env, AGENT_KEY: '0x' + '11'.repeat(32), HL_STUB_LOG: LOG, HLIQ_API: `http://127.0.0.1:${feed.address().port}` } })
child.stdout.on('data', d => out.push(String(d)))
child.stderr.on('data', d => out.push(String(d)))

const reqs = () => fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const orders = () => reqs().filter(b => b.action?.type === 'order').flatMap(b => b.action.orders)
const t0 = Date.now()
while (Date.now() - t0 < 15_000 && orders().length < 2 && child.exitCode == null) await new Promise(r => setTimeout(r, 100))
await new Promise(r => setTimeout(r, 300))   // let the save land
child.kill()
feed.close()
const log = out.join('')
const R = reqs()
const O = orders()
const tsla = O.find(o => o.a === 110000)
const nvda = O.find(o => o.a === 110001)
const lev = R.filter(b => b.action?.type === 'updateLeverage').map(b => b.action)

t('the builder dex is loaded the first time it is needed', R.some(b => b.type === 'meta' && b.dex === 'xyz') && R.some(b => b.type === 'perpDexs'), R.map(b => b.type))
t('the copy reads its own positions on that dex', R.some(b => b.type === 'clearinghouseState' && b.dex === 'xyz' && b.user === ME))
t('and prices from that dex', R.some(b => b.type === 'allMids' && b.dex === 'xyz'))
t('their 50% TSLA exit closes half the copy: sell 1 on asset 110000, reduce-only', tsla && !tsla.b && +tsla.s === 1 && tsla.r === true, tsla ?? log)
t('their NVDA open is copied at 20%: buy 2 on asset 110001, not reduce-only', nvda && nvda.b && +nvda.s === 2 && nvda.r === false, nvda ?? log)
t('priced from the dex mid, inside the slippage', nvda && Math.abs(+nvda.p - 201) < 0.5, nvda?.p)
t('leverage set isolated (NVDA refuses cross) and capped at its 5× max', lev.length === 1 && lev[0].asset === 110001 && lev[0].isCross === false && lev[0].leverage === 5, lev)
t('a dex that does not exist is skipped, not guessed at', /para:XYZ — not a perp market/.test(log) && !O.some(o => o.a >= 120000), log.slice(-600))
t('no fatal error', !/Fatal|\[ERROR/.test(log), log.slice(-800))
const st = JSON.parse(fs.readFileSync(path.join(dir, '.copytrade-state.json'), 'utf8'))[`${ME}:paper:${NAME.toLowerCase()}`]
t('the copy record is 1 TSLA and 2 NVDA', st?.mine?.['xyz:TSLA'] === 1 && st?.mine?.['xyz:NVDA'] === 2, st?.mine)

fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
