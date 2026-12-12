// Oracle 3.0 (src/oracle3.js): Oracle 1.0 with profit-taking, and the runner's trims
// (src/agentrunner.js). "reducing size in very profitable positions … 25%, 50% … depending the
// signals … the account has reached almost 20% but now is at ~8%. make oracle 3.0 with this
// fixes. dont add anything of oracle 2.0". The replay is tests/oracle3-backtest.mjs.
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { oracle3, oracle3x3, oracle4, scaleOut, ORACLE3 } from '../../src/oracle3.js'
import { AGENTS } from '../../src/agents.js'
import { createAgentRunner } from '../../src/agentrunner.js'
import { createPaperHost } from '../../src/paperhost.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))
const H = 3600e3
const NOW = Date.UTC(2026, 11, 2)
const R = (score, sigma = 0.03) => ({ score, sigma, t: NOW - H })
const o1 = AGENTS.find(a => a.id === 'oracle')
const ctx = (o = {}) => ({ now: NOW, held: [], cool: {}, readings: {}, fast: {}, equity: 1000, ...o })

console.log('-- 1.0\'s entries and exits, unchanged --')
{
  const rd = { A: R(70), B: R(-60), C: R(50), D: R(45), E: R(30) }
  const w1 = o1.decide(ctx({ readings: rd })), w3 = oracle3.decide(ctx({ readings: rd }))
  t('the same three picks as 1.0, same sides, same stops', JSON.stringify(w1.map(w => [w.coin, w.side, w.stopPct])) === JSON.stringify(w3.map(w => [w.coin, w.side, w.stopPct])), [w1, w3])
  t('no fresh call: null (could not look), as 1.0', oracle3.decide(ctx()) === null)
  const held = [{ coin: 'A', side: 'long', entryPx: 100, mark: 101, szi: 6, sz0: 6 }]
  t('out when the call fades below 15', !oracle3.decide(ctx({ readings: { A: R(10) }, held })).some(w => w.coin === 'A'))
  t('kept while it holds 15+', oracle3.decide(ctx({ readings: { A: R(20) }, held })).some(w => w.coin === 'A'))
  t('unknown is not faded: no fresh call on a held coin keeps it', oracle3.decide(ctx({ readings: { B: R(60) }, held })).some(w => w.coin === 'A'))
  t('nothing of 2.0: no 1h agreement to enter, no take-profit order, no time limit', w3.every(w => !w.tpPct) && oracle3.decide(ctx({ readings: { A: R(70) }, fast: { A: R(-80) } }))[0]?.coin === 'A' && oracle3.decide(ctx({ readings: { A: R(70) }, held: [{ ...held[0], openedAt: NOW - 30 * 24 * H }] })).some(w => w.coin === 'A'))
}

console.log('-- sized so the stop never costs more than 5% of the account --')
{
  const calm = oracle3.decide(ctx({ readings: { A: R(70, 0.02) } }))[0]          // 4% stop
  const wild = oracle3.decide(ctx({ readings: { A: R(70, 0.10) } }))[0]          // 15% stop
  t('a calm call gets 1.0\'s third of the account (at 2×)', Math.abs(calm.notional - 1000 * 0.98 * 2 / 3) < 1e-6, calm)
  t('a wild one is cut so its 15% stop loses $50, not ~$100 (SOPH, CRDO)', Math.abs(wild.notional * wild.stopPct / 100 - 50) < 1e-6, wild)
}

console.log('-- Oracle 3.0x3: the same bot at 3× --')
{
  // "a clone of Oracle 3.0, except that this one instead of being in x2 leverage is going to be x3"
  t('its own id, name and colour; 3× where 3.0 is 2×', oracle3x3.id === 'oracle3x3' && oracle3x3.name === 'Oracle 3.0x3' && oracle3x3.lev === 3 && oracle3.lev === 2 && oracle3x3.color !== oracle3.color)
  t('everything else as in 3.0: slots, 4th slot, cadence, inputs', oracle3x3.slots === oracle3.slots && oracle3x3.max === oracle3.max && oracle3x3.every === oracle3.every && JSON.stringify(oracle3x3.uses) === JSON.stringify(oracle3.uses))
  const rd = { A: R(70), B: R(-55), C: R(45), D: R(20) }
  const a = oracle3.decide(ctx({ readings: rd })), b = oracle3x3.decide(ctx({ readings: rd }))
  t('the same calls, the same sides, the same stops', JSON.stringify(a.map(w => [w.coin, w.side, w.stopPct])) === JSON.stringify(b.map(w => [w.coin, w.side, w.stopPct])))
  const calm = oracle3x3.decide(ctx({ readings: { A: R(70, 0.02) } }))[0], wild = oracle3x3.decide(ctx({ readings: { A: R(70, 0.10) } }))[0]
  t('a calm call: a third of the account at 3×, 1.5 times the size 3.0 opens',Math.abs(calm.notional - 1000 * 0.98 * 3 / 3) < 1e-6, calm)
  t('a wild one: the 5% risk cap of 3.0 still binds, so the same size as 3.0',Math.abs(wild.notional - oracle3.decide(ctx({ readings: { A: R(70, 0.10) } }))[0].notional) < 1e-6, wild)
  t('in the live list beside 3.0', fs.readFileSync('src/agentrunner.js', 'utf8').includes('oracle3, oracle3x3, oracle4, oracle41, indexBot'))
}

console.log('-- Oracle 4.0: 3.0 that lets a strong winner run --')
{
  // "make those changes to the v4", after 3.0 sold BVIV at ~$95 while 1.0 held it to $116.
  t('its own id, name and colour, at 2× like 3.0', oracle4.id === 'oracle4' && oracle4.name === 'Oracle 4.0' && oracle4.lev === 2 && oracle4.color !== oracle3.color && oracle4.color !== oracle3x3.color)
  const w90 = oracle4.decide(ctx({ readings: { A: R(93, 0.10) } }))[0], w89 = oracle4.decide(ctx({ readings: { A: R(89, 0.10) } }))[0]
  t('a call of 90+ opens at the full third, no risk cap (BVIV +93)', Math.abs(w90.notional - 1000 * 0.98 * 2 / 3) < 1e-6, w90)
  t('below 90 the 5% cap still binds, as in 3.0', Math.abs(w89.notional * w89.stopPct / 100 - 50) < 1e-6 && Math.abs(oracle3.decide(ctx({ readings: { A: R(93, 0.10) } }))[0].notional * 15 / 100 - 50) < 1e-6, w89)
  const P4 = { ...ORACLE3, uncapAt: 90, stopOnFade: true }
  const h = (mark, o = {}) => ({ coin: 'A', side: 'long', entryPx: 100, mark, szi: 6.53, sz0: 6.53, bestPx: mark, tier: 0, ...o })
  const strong = scaleOut(h(108), 60, null, 1000, P4, NOW)
  t('a strong call: the trim still happens, the stop does not move', strong?.trim?.frac === 0.25 && strong.stopPx == null, strong)
  t('3.0 on the same position moves its stop to break-even', scaleOut(h(108), 60, null, 1000, ORACLE3, NOW)?.stopPx === 100)
  const faded = scaleOut(h(116, { tier: 2, bestPx: 120 }), 30, null, 1000, P4, NOW)
  t('the call fades: the stop catches up to half the best move', faded?.stopPx === 110 && !faded.trim, faded)
  const turned = scaleOut(h(116, { tier: 2, bestPx: 120 }), 60, { score: -50, t: NOW - H }, 1000, P4, NOW)
  t('the 1h call turns against it: the stop catches up too', turned?.stopPx === 110, turned)
  t('in the live list after 3.0x3', fs.readFileSync('src/agentrunner.js', 'utf8').includes('oracle3, oracle3x3, oracle4, oracle41, indexBot'))
}

console.log('-- scaling out of a winner, by the signals --')
{
  // Long 6.53 @ 100 on $1,000: +$50 (5%) at 107.66.
  const h = (mark, o = {}) => ({ coin: 'A', side: 'long', entryPx: 100, mark, szi: 6.53, sz0: 6.53, bestPx: mark, tier: 0, ...o })
  t('below +5% of the account: nothing', scaleOut(h(105), 60, null, 1000, ORACLE3, NOW) === null)
  const s1 = scaleOut(h(108), 60, null, 1000, ORACLE3, NOW)
  t('+5% with the call still strong: a quarter off, step 1', s1?.trim?.frac === 0.25 && s1.trim.tier === 1, s1)
  t('…and the stop to break-even', s1?.stopPx === 100, s1)
  const s2 = scaleOut(h(108), 25, null, 1000, ORACLE3, NOW)
  t('+5% with the call faded (15–40): half off', s2?.trim?.frac === 0.5 && /faded/.test(s2.trim.why), s2)
  const s3 = scaleOut(h(108), 60, { score: -55, t: NOW - H }, 1000, ORACLE3, NOW)
  t('+5% with the 1h call turned against it: half off', s3?.trim?.frac === 0.5 && /against/.test(s3.trim.why), s3)
  t('a stale 1h call is not read', scaleOut(h(108), 60, { score: -55, t: NOW - 5 * H }, 1000, ORACLE3, NOW)?.trim?.frac === 0.25)
  t('a step is taken once: at step 1, +6% asks for no trim', !scaleOut(h(109, { tier: 1 }), 60, null, 1000, ORACLE3, NOW)?.trim)
  // Measured on the size it opened at: after a quarter off, 4.9 left — +10% of $1,000 is still 115.3.
  const s4 = scaleOut(h(115.5, { tier: 1, szi: 4.9 }), 60, null, 1000, ORACLE3, NOW)
  t('step 2 at +10%, on the size it opened at (not what is left)', s4?.trim?.tier === 2, s4)
  t('…and the stop locks half the best move', Math.abs(s4.stopPx - (100 + 0.5 * 15.5)) < 1e-9, s4)
  const sh = scaleOut({ coin: 'B', side: 'short', entryPx: 100, mark: 92, szi: -6.53, sz0: 6.53, bestPx: 90, tier: 1 }, 60, null, 1000, ORACLE3, NOW)
  t('a short: the stop locks from the best (lowest) price, above the mark never below', !sh?.trim && sh?.stopPx === 100, sh)
  t('three steps, then it rides', !scaleOut(h(140, { tier: 3 }), 60, null, 1000, ORACLE3, NOW)?.trim)
  const k = oracle3.decide(ctx({ readings: { A: R(60) }, held: [h(108)] })).find(w => w.coin === 'A')
  t('decide() carries the trim on the position it keeps', k?.trim?.frac === 0.25 && k.side === 'long', k)
}

console.log('-- the room a trim frees: a 4th position, only for a call of 50+ --')
{
  const held = ['A', 'B', 'C'].map(c => ({ coin: c, side: 'long', entryPx: 100, mark: 101, szi: 6, sz0: 6, tier: 0 }))
  const rd = { A: R(60), B: R(60), C: R(60), D: R(70), E: R(45) }
  t('three held, none trimmed: no 4th', oracle3.decide(ctx({ readings: rd, held })).length === 3)
  held[0].tier = 1
  const w = oracle3.decide(ctx({ readings: rd, held }))
  t('one trimmed: a 4th, the strong call', w.length === 4 && w[3].coin === 'D', w.map(x => x.coin))
  t('but not a call under 50', oracle3.decide(ctx({ readings: { ...rd, D: R(45) }, held })).length === 3)
  t('fresh start opens three, as 1.0', oracle3.decide(ctx({ readings: rd })).length === 3)
}

console.log('-- the runner: a trim closes part, keeps the rest and its stop, once --')
{
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'oracle3-'))
  const oracleDir = join(dir, 'oracle')
  fs.mkdirSync(oracleDir, { recursive: true })
  const paperHost = createPaperHost({ dir: join(dir, 'paper') })
  const mids = { BTC: '100', AAA: '100' }
  const post = async (body) => body.type === 'allMids' ? { ...mids } : body.type === 'metaAndAssetCtxs' ? [{ universe: ['BTC', 'AAA'].map(n => ({ name: n, szDecimals: 3, maxLeverage: 20 })) }, [{ funding: '0' }, { funding: '0' }]] : {}
  let clock = NOW
  const runner = createAgentRunner({ dir: join(dir, 'agents'), paperHost, post, oracleDir, now: () => clock, log: { warn: () => {} }, agents: [oracle3], readings: () => ({ AAA: { score: 70, sigma: 0.02, t: clock - H } }) })
  const orig = Date.now
  Date.now = () => clock
  const store = () => paperHost.withStore(runner.secret(), 'oracle3', null, (P) => ({ pos: P.paperStore().positions.find(p => p.coin === 'AAA'), orders: P.paperStore().orders.filter(o => o.coin === 'AAA').map(o => ({ tpsl: o.tpsl, px: Number(o.triggerPx), sz: o.sz })) }))
  try {
    await runner.tick()
    const s0 = store()
    t('opened AAA long with its stop', s0.pos?.szi > 0 && s0.orders.some(o => o.tpsl === 'sl'), s0)
    const sz0 = s0.pos.szi
    // +5% of the account: 6.53 units × move ≥ $50 → ~108.
    mids.AAA = '109'; clock += H + 1000
    await runner.tick()
    const s1 = store(), st = runner._state().agents.oracle3
    const tr = st.journal.findLast(j => j.kind === 'trim')
    t('a quarter taken off at the mark', Math.abs(s1.pos.szi - sz0 * 0.75) < 0.002, { before: sz0, after: s1.pos.szi })
    t('journaled as profit taken, with its size and PnL', tr?.pnl > 0 && Math.abs(tr.sz - sz0 * 0.25) < 0.002 && /25% off/.test(tr.why), tr)
    t('the step remembered on the position', st.held.find(h => h.coin === 'AAA')?.tier === 1 && Math.abs(st.held[0].sz0 - sz0) < 1e-9, st.held)
    t('the stop moved up to break-even', Math.abs(s1.orders.find(o => o.tpsl === 'sl').px - s0.pos.entryPx) < 1e-6, s1.orders)
    clock += H + 1000
    await runner.tick()
    t('and not taken again next hour', runner._state().agents.oracle3.journal.filter(j => j.kind === 'trim').length === 1 && Math.abs(store().pos.szi - s1.pos.szi) < 1e-9)
    const sum = JSON.parse(fs.readFileSync(runner.summaryFile, 'utf8')).agents[0]
    t('the board counts the trim as realized, not as a trade', sum.realized > 0 && sum.trades === 0, { realized: sum.realized, trades: sum.trades })
  } finally { Date.now = orig }
}
{
  const v = fs.readFileSync('src/agentsview.js', 'utf8')
  t('the journal names a trim', /trim: T\('Took profit'/.test(v))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
