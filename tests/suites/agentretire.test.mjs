// Retired Bot Pit bots and the dated reviews (src/agentretire.js), and what the runner does with
// them: a retired bot closes what it holds once and never trades again; its record stays.
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { RETIRED, REVIEWS, reviewVerdict, retSince, curveAt } from '../../src/agentretire.js'
import { ALL_AGENTS, createAgentRunner } from '../../src/agentrunner.js'
import { createPaperHost } from '../../src/paperhost.js'
import { oracle41, oracle4, ORACLE3 } from '../../src/oracle3.js'
import { scalper2x3, AGENTS_V2 } from '../../src/agents2.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))
const H = 3600e3, D = 24 * H

console.log('-- which bots, and that each one exists --')
const ids = new Set(ALL_AGENTS.map(a => a.id))
t('every retired id is a real bot', Object.keys(RETIRED).every(id => ids.has(id)), Object.keys(RETIRED))
t('every reviewed id is a real bot, and so is what it is compared with', Object.entries(REVIEWS).every(([id, r]) => ids.has(id) && (!r.vs || ids.has(r.vs))))
t('the v1 bots 2.0 replaced, Rekt-01 and Oracle 4.0 are retired', ['momentum', 'bear', 'bull', 'dip', 'breakout', 'rekt01', 'oracle4'].every(id => RETIRED[id]))
t('the benchmark and the winners are not', ['hodl', 'oracle', 'oracle3', 'scalper', 'scalper2', 'funding'].every(id => !RETIRED[id]))
t('each retirement says why, in both languages', Object.values(RETIRED).every(r => r.why?.length === 2 && r.why.every(s => s.length > 10)))
t('Oracle 3.0x3 is reviewed against Oracle 3.0 on Dec 19', REVIEWS.oracle3x3?.vs === 'oracle3' && REVIEWS.oracle3x3.at === Date.UTC(2026, 11, 19))
t('Breakout 2.0 is reviewed on Dec 26: up or out', REVIEWS.breakout2?.below === 0 && REVIEWS.breakout2.at === Date.UTC(2026, 11, 26))

console.log('-- the new bots --')
t('Oracle 4.1 runs beside the retired 4.0', ids.has('oracle41') && ids.has('oracle4'))
t('Scalper 2.0x3 runs beside Scalper 2.0', ids.has('scalper2x3') && ids.has('scalper2'))
const s2 = AGENTS_V2.find(a => a.id === 'scalper2')
t('Scalper 2.0x3 is Scalper 2.0 at 3×, nothing else', scalper2x3.lev === 3 && s2.lev === 2 && scalper2x3.decide === s2.decide && scalper2x3.max === s2.max && scalper2x3.every === s2.every)
t('and stays out of AGENTS_V2 (one 2.0 per v1 bot)', !AGENTS_V2.some(a => a.id === 'scalper2x3'))
t('Oracle 4.1 differs from 3.0 only in its stop rule and a 7.5% cap', oracle41.lev === 2 && /7\.5%/.test(oracle41.blurb[0]) && oracle41.id !== oracle4.id && ORACLE3.risk === 0.05)

console.log('-- the review arithmetic --')
const day = (n) => Date.UTC(2026, 11, n)
const curve = (pts) => pts.map(([d, v]) => [day(d), v])
t('curveAt is the last point at or before', curveAt(curve([[1, 100], [3, 110]]), day(2)) === 100 && curveAt(curve([[1, 100]]), day(0)) === null)
t('retSince from a time to the end', Math.abs(retSince(curve([[1, 100], [5, 120], [9, 90]]), day(5)) - -25) < 1e-9)
const c3 = curve([[2, 1000], [5, 1200], [19, 1320]])    // 3.0: +10% from Dec 5
const lose = curve([[5, 1000], [19, 1050]])               // 3.0x3: +5% over the same days
const win = curve([[5, 1000], [19, 1150]])                // +15%
t('not before the date', reviewVerdict('oracle3x3', REVIEWS.oracle3x3, { oracle3x3: lose, oracle3: c3 }, day(18)) === null)
t('behind 3.0 over the SAME days: retired', reviewVerdict('oracle3x3', REVIEWS.oracle3x3, { oracle3x3: lose, oracle3: c3 }, day(19))?.retire === true)
t('ahead of it: kept, and it says so', (() => { const v = reviewVerdict('oracle3x3', REVIEWS.oracle3x3, { oracle3x3: win, oracle3: c3 }, day(19)); return v?.retire === false && /Review passed/.test(v.why[0]) })())
t('measured from 3.0x3\'s start, not 3.0\'s: 3.0 is +32% from its own start but +10% over the window',
  reviewVerdict('oracle3x3', REVIEWS.oracle3x3, { oracle3x3: curve([[5, 1000], [19, 1120]]), oracle3: c3 }, day(19))?.retire === false)
t('a missing curve is unknown, not a failure', reviewVerdict('oracle3x3', REVIEWS.oracle3x3, { oracle3x3: lose }, day(19)) === null)
t('Breakout 2.0 below zero: retired', reviewVerdict('breakout2', REVIEWS.breakout2, { breakout2: curve([[1, 1000], [26, 980]]) }, day(26))?.retire === true)
t('above zero: kept', reviewVerdict('breakout2', REVIEWS.breakout2, { breakout2: curve([[1, 1000], [26, 1010]]) }, day(26))?.retire === false)

console.log('-- the runner: a retired bot closes once, then never trades --')
{
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'agentretire-'))
  const paperHost = createPaperHost({ dir: join(dir, 'paper') })
  const mids = { BTC: '100', AAA: '100' }
  const post = async (body) => body.type === 'allMids' ? { ...mids } : body.type === 'metaAndAssetCtxs' ? [{ universe: ['BTC', 'AAA'].map(n => ({ name: n, szDecimals: 3, maxLeverage: 20 })) }, [{ funding: '0' }, { funding: '0' }]] : {}
  let calls = 0
  // Wears a retired id ('momentum'); it wants AAA long every hour.
  const bot = { id: 'momentum', name: 'Momentum', color: '#000', lev: 2, max: 2, every: H, uses: [],
    decide() { calls++; return [{ coin: 'AAA', side: 'long', stopPct: 5, why: 'test' }] } }
  let clock = RETIRED.momentum.at - 2 * H
  const runner = createAgentRunner({ dir: join(dir, 'agents'), paperHost, post, oracleDir: join(dir, 'none'), now: () => clock, log: { warn: () => {} }, agents: [bot] })
  const orig = Date.now
  Date.now = () => clock
  const posOf = () => paperHost.withStore(runner.secret(), 'momentum', null, (P) => P.paperStore().positions.filter(p => p.szi).length)
  try {
    await runner.tick()
    t('before its date it trades', posOf() === 1 && calls === 1)
    clock = RETIRED.momentum.at + H
    await runner.tick()
    const st = runner._state().agents.momentum
    t('on its date it closes what it holds', posOf() === 0, st.journal)
    t('and records why', st.retired?.t === clock && /Retired/.test(st.journal.at(-1).why))
    t('the close is in its journal', st.journal.some(j => j.kind === 'close' && j.why === 'retired'))
    const n = calls
    clock += 5 * H
    await runner.tick()
    t('and never decides again', calls === n && posOf() === 0)
    const sum = JSON.parse(fs.readFileSync(runner.summaryFile, 'utf8')).agents.find(a => a.id === 'momentum')
    t('its row is still on the board, marked retired', sum?.retired?.t > 0 && Number.isFinite(sum.equity))
    const board = JSON.parse(fs.readFileSync(runner.boardFile, 'utf8')).agents.find(a => a.id === 'momentum')
    t('and it leaves the paper leaderboard', board?.hidden === true)
    t('its curve stops where it retired', sum.curve.at(-1)[0] <= st.retired.t)
  } finally { Date.now = orig }
}

console.log('-- the arena shows them behind a button --')
const view = fs.readFileSync('src/agentsview.js', 'utf8')
t('retired bots are out of the standings and the chart', /const activeAgents = \(\) => \(data\?\.agents \?\? \[\]\)\.filter\(a => !a\.retired\)/.test(view) && /chartHtml\(activeAgents\(\)/.test(view))
t('a button shows them', view.includes('data-ag-retired') && view.includes('Show retired bots'))
t('a retired bot cannot be followed', /if \(a\.baseline \|\| a\.hidden \|\| a\.retired\) return ''/.test(view))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
