// Bot Pit 2.0 (src/agents2.js) and what the runner learned for it (src/agentrunner.js): a
// take-profit, a trailing stop that only tightens, a longer wait after a LOSING stop, and HIP-3
// stock splits read as splits. "do the fixes 1 and 2 (backtest)" — the backtest is
// tests/agents2-backtest.mjs; this pins the rules each fix stands on.
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { AGENTS_V2, atrPct, volOf, chandelier, atrStop, splitAdjusted, closedDays } from '../../src/agents2.js'
import { AGENTS } from '../../src/agents.js'
import { createAgentRunner, COOL_MS } from '../../src/agentrunner.js'
import { createPaperHost } from '../../src/paperhost.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))
const H = 3600e3, D = 24 * H
const NOW = Date.UTC(2026, 10, 30)
const bot = (id) => AGENTS_V2.find(a => a.id === id)
// n daily candles ending the day before NOW, closes from f(i), a 2% range, volume v(i).
const mk = (n, f, v = () => 1000, o = null) => Array.from({ length: n }, (_, i) => { const c = f(i), op = o ? o(i) : c; return { t: NOW - (n - i) * D, o: op, h: Math.max(op, c) * 1.01, l: Math.min(op, c) * 0.99, c, v: v(i) } })
const flat = () => mk(80, () => 100)
// Ten quiet markets so the universe is "enough"; the ones under test are added on top.
const base = () => Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['Q' + i, flat()]))
const ctx = (o = {}) => ({ now: NOW, held: [], cool: {}, funding: {}, readings: {}, fast: {}, ...o, daily: { ...base(), ...(o.daily ?? {}) } })

console.log('-- the measures --')
{
  const c = mk(30, () => 100)
  t('ATR of a steady 2% range is about 2%', Math.abs(atrPct(c) - 2) < 0.1, atrPct(c))
  t('no history, no ATR (unknown, not zero)', atrPct(mk(5, () => 1)) === null && volOf(mk(5, () => 1)) === null)
  t('a stop of k ATRs, held inside its bounds', Math.abs(atrStop(c, 2.5, 4, 25) - 5) < 0.3 && atrStop(c, 1, 4, 25) === 4)
  const up = mk(40, i => 100 + i)
  const ch = chandelier(up, 'long', up[30].t, 3)
  t('chandelier: the high since the entry less 3 ATRs', Math.abs(ch - (139 * 1.01 - 3 * atrPct(up) / 100 * 139)) < 1e-6, ch)
  t('only candles after the entry count', chandelier(up, 'long', NOW + D) === null)
}

console.log('-- stock splits --')
{
  // xyz:SNDK, 2026-11-20: 753.69 → 92.58 overnight.
  const raw = [...mk(30, () => 750).map((k, i) => ({ ...k })), { t: NOW, o: 92.58, h: 103, l: 78, c: 92, v: 1000 }]
  const adj = splitAdjusted('xyz:SNDK', raw)
  const r = 92 / 750
  t('earlier candles scaled by the split', Math.abs(adj[0].c - 750 * r) < 1e-9 && Math.abs(adj[29].h - raw[29].h * r) < 1e-9)
  t('the split day flattened to its close', adj.at(-1).h === 92 && adj.at(-1).l === 92 && adj.at(-1).o === 92)
  t('so the month reads as flat, not −88%', Math.abs(adj.at(-1).c / adj[0].c - 1) < 1e-9)
  t('the raw candles are not touched', raw[0].c === 750)
  t('main-dex crypto is never "split": a 60% crash is real', splitAdjusted('LUNA', raw) === raw)
  t('the live runner reads the candles split-adjusted', fs.readFileSync('src/agentrunner.js', 'utf8').includes("splitAdjusted(m.coin, m.candles['1d'])"))
}

console.log('-- each 2.0 against its v1 flaw --')
{
  t('every v1 bot but HODL has a 2.0, and Rekt-01 does not', JSON.stringify(AGENTS_V2.map(a => a.v2).sort()) === JSON.stringify(AGENTS.filter(a => !a.baseline).map(a => a.id).sort()))
  t('each 2.0 has its own id and a bilingual description', AGENTS_V2.every(a => a.id.endsWith('2') && a.blurb?.length === 2 && a.uses?.length))

  // Momentum: v1 shorted a coin already down 92%. 2.0 skips it, and takes the −20% one instead.
  const crashed = mk(80, i => (i < 50 ? 100 : 100 - (i - 49) * 3))     // −90% over 30 days
  const falling = mk(80, i => (i < 50 ? 100 : 100 - (i - 49) * 0.7))   // about −21%
  const m = bot('momentum2').decide(ctx({ daily: { CRASH: crashed, FALL: falling } }))
  t('Momentum 2.0: no short in a coin already down 50%+', !m.some(w => w.coin === 'CRASH') && m.some(w => w.coin === 'FALL' && w.side === 'short'), m)
  t('Momentum 2.0: its stop is from the coin\'s range, not a flat 12%', m.every(w => w.stopPct >= 4 && w.stopPct <= 25 && w.stopPct !== 12))

  // Dip: a 7-day drop in a coin still up over 60 days, on a green day — not a falling knife.
  const dipUp = mk(80, i => (i < 72 ? 100 + i : 172 - (i - 71) * 4), undefined, i => (i === 79 ? 135 : null) ?? (i < 72 ? 100 + i : 172 - (i - 71) * 4))
  dipUp[79].o = dipUp[79].c * 0.97                                        // the last day closed green
  const knife = mk(80, i => 200 - i * 1.5)
  const d = bot('dip2').decide(ctx({ daily: { DIP: dipUp, KNIFE: knife } }))
  t('Dip 2.0: buys the dip in an uptrend, with a +10% take-profit', d.some(w => w.coin === 'DIP' && w.tpPct === 10), d)
  t('Dip 2.0: not the falling knife', !d.some(w => w.coin === 'KNIFE'))
  dipUp[79].o = dipUp[79].c * 1.03
  t('Dip 2.0: waits for a green day', !bot('dip2').decide(ctx({ daily: { DIP: dipUp } })).some(w => w.coin === 'DIP'))
  t('Dip 2.0: a losing stop keeps the coin away for 7 days', bot('dip2').coolStop === 7 * D)

  // Bear: short the bounce in a downtrend, not the crash.
  const bounce = mk(80, i => (i < 60 ? 100 : i < 76 ? 100 - (i - 59) * 2.5 : 60 + (i - 75) * 3))
  const crash = mk(80, i => (i < 60 ? 100 : 100 - (i - 59) * 2.5))
  const b = bot('bear2').decide(ctx({ daily: { BOUNCE: bounce, CRASH: crash } }))
  t('Bear 2.0: shorts the bounce back to the 10-day average', b.some(w => w.coin === 'BOUNCE' && w.side === 'short'), b)
  t('Bear 2.0: not the coin still in free fall', !b.some(w => w.coin === 'CRASH'))
  // Proposed at 4×; the backtest said 4× is what lost the money (Bull 2.0: −68% at 4×, +23% at 1×).
  t('leverage as the 2× backtest chose: 2× trend/Oracle bots, 1× Dip and Breakout', ['oracle2', 'momentum2', 'funding2', 'scalper2', 'bull2', 'bear2'].every(id => bot(id).lev === 2) && bot('dip2').lev === 1 && bot('breakout2').lev === 1)
  // Oracle 3.0 (src/oracle3.js) and Insolvent Index (src/indexbot.js) joined the list after them; they are still all in it.
  t('they run live, beside v1 and Rekt-01', fs.readFileSync('src/agentrunner.js', 'utf8').includes('export const ALL_AGENTS = [...AGENTS, ...AGENTS_V2, scalper2x3, oracle3, oracle3x3, oracle4, oracle41, indexBot, rektAgent]'))

  // Bull: v1 sat out a falling week. 2.0 buys what beats BTC while in its own uptrend.
  const btcDown = mk(80, i => 100 - i * 0.1)
  const leader = mk(80, i => 100 + i * 0.8)
  const u = bot('bull2').decide(ctx({ daily: { BTC: btcDown, LEAD: leader } }))
  t('Bull 2.0: trades in a falling market — the coin beating BTC', u.some(w => w.coin === 'LEAD' && w.side === 'long'), u)
  const keep = bot('bull2').decide(ctx({ daily: { LEAD: leader }, held: [{ coin: 'LEAD', side: 'long', openedAt: leader[60].t }] })).find(w => w.coin === 'LEAD')
  t('Bull 2.0: a kept long carries its trailing stop', keep?.stopPx > 0 && keep.stopPx < leader.at(-1).c, keep)

  // Breakout: 10-day, and only on volume.
  const br = mk(80, i => (i === 79 ? 110 : 100), i => (i === 79 ? 2000 : 1000))
  const brQuiet = mk(80, i => (i === 79 ? 110 : 100))
  const k = bot('breakout2').decide(ctx({ daily: { BR: br, QUIET: brQuiet } }))
  t('Breakout 2.0: a 10-day high on 1.5× volume, not a quiet one', k.some(w => w.coin === 'BR') && !k.some(w => w.coin === 'QUIET'), k)
  // Live, the series ends with TODAY's candle, still forming and stored with volume 0. Judged on
  // that, the breakout above never fires: eleven days without a trade. It must read yesterday's.
  const forming = (d) => [...d, { t: NOW, o: d.at(-1).c, h: d.at(-1).c, l: d.at(-1).c, c: d.at(-1).c, v: 0 }]
  const kLive = bot('breakout2').decide(ctx({ now: NOW + 5 * H, daily: { BR: forming(br), QUIET: forming(brQuiet) } }))
  t('Breakout 2.0: a forming candle with no volume yet does not hide a finished breakout', kLive.some(w => w.coin === 'BR') && !kLive.some(w => w.coin === 'QUIET'), kLive)
  t('closedDays drops only an unfinished last day', closedDays(forming(br), NOW + 5 * H).length === br.length && closedDays(br, NOW).length === br.length && closedDays(forming(br), NOW + D).length === br.length + 1)

  // Funding: main markets, held its first day even if the rate dips.
  const fd = bot('funding2').decide(ctx({ funding: { Q0: 0.0001, 'xyz:Q1': 0.0002, Q2: 0.000001 }, daily: { 'xyz:Q1': flat() }, held: [{ coin: 'Q2', side: 'short', openedAt: NOW - 2 * H }] }))
  t('Funding 2.0: main markets only', fd.some(w => w.coin === 'Q0' && w.side === 'short') && !fd.some(w => w.coin === 'xyz:Q1'), fd)
  t('Funding 2.0: a position is held its first day', fd.some(w => w.coin === 'Q2'))

  // Oracle and Scalper: the two horizons must agree.
  const R = (score, sigma = 0.02, ago = H) => ({ score, sigma, t: NOW - ago })
  const o = bot('oracle2').decide(ctx({ readings: { A: R(60), B: R(70) }, fast: { A: R(30), B: R(-40) } }))
  t('Oracle 2.0: only where the 1h call agrees', o.map(w => w.coin).join() === 'A' && o[0].tpPct > o[0].stopPct, o)
  t('Oracle 2.0: out after 3 days, however strong the call', !bot('oracle2').decide(ctx({ readings: { A: R(90) }, fast: {}, held: [{ coin: 'A', side: 'long', openedAt: NOW - 3 * D }] })).some(w => w.coin === 'A'))
  const s = bot('scalper2').decide(ctx({ fast: { A: R(60, 0.01), B: R(70, 0.01), 'xyz:C': R(80, 0.01) }, readings: { A: R(20), B: R(-30), 'xyz:C': R(50) } }))
  t('Scalper 2.0: the 24h call must lean the same way; main markets only', s.map(w => w.coin).join() === 'A', s)
  t('Scalper 2.0: stop 2.5–6%, take-profit 1.5× it, 2× leverage', s[0].stopPct >= 2.5 && s[0].stopPct <= 6 && Math.abs(s[0].tpPct - 1.5 * s[0].stopPct) < 1e-9 && bot('scalper2').lev === 2)
}

console.log('-- the runner: take-profit, trailing stop, the wait after a losing stop --')
{
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'agents2-'))
  const oracleDir = join(dir, 'oracle')
  fs.mkdirSync(oracleDir, { recursive: true })
  const daily = { BTC: mk(80, () => 100), AAA: mk(80, () => 100) }
  for (const [coin, c] of Object.entries(daily)) fs.writeFileSync(join(oracleDir, coin + '.json'), JSON.stringify({ coin, candles: { '1d': c } }))
  const paperHost = createPaperHost({ dir: join(dir, 'paper') })
  const mids = { BTC: '100', AAA: '100' }
  const post = async (body) => body.type === 'allMids' ? { ...mids } : body.type === 'metaAndAssetCtxs' ? [{ universe: ['BTC', 'AAA'].map(n => ({ name: n, szDecimals: 3, maxLeverage: 20 })) }, [{ funding: '0' }, { funding: '0' }]] : {}
  // A test bot: long AAA with a 5% stop and a 10% target; once held, it asks for a stop at `trail`.
  let trail = null
  const T1 = { id: 'aaa2', name: 'AAA 2.0', color: '#000', lev: 2, max: 2, every: H, coolStop: 5 * D, uses: ['daily'],
    decide(c) { return [{ coin: 'AAA', side: 'long', stopPct: 5, tpPct: 10, ...(c.held.length && trail ? { stopPx: trail } : {}), why: 'test' }] } }
  let clock = NOW
  const runner = createAgentRunner({ dir: join(dir, 'agents'), paperHost, post, oracleDir, now: () => clock, log: { warn: () => {} }, agents: [T1] })
  const orig = Date.now
  Date.now = () => clock
  const orders = () => paperHost.withStore(runner.secret(), 'aaa2', null, (P) => P.paperStore().orders.map(o => ({ tpsl: o.tpsl, px: Number(o.triggerPx) })))
  try {
    await runner.tick()
    const o1 = orders()
    t('opened with a stop AND a take-profit resting', o1.some(o => o.tpsl === 'tp' && Math.abs(o.px / 100 - 1.1) < 0.01) && o1.some(o => o.tpsl === 'sl' && Math.abs(o.px / 100 - 0.95) < 0.01), o1)
    // The price rises; the bot asks for its stop at 104.
    mids.AAA = '108'; trail = 104; clock += H + 1000
    await runner.tick()
    const sl2 = orders().find(o => o.tpsl === 'sl')
    t('a trailing stop moves up', Math.abs(sl2.px - 104) < 1e-9, orders())
    trail = 101; clock += H + 1000
    await runner.tick()
    t('and never back down', Math.abs(orders().find(o => o.tpsl === 'sl').px - 104) < 1e-9, orders())
    t('the take-profit is still there', orders().some(o => o.tpsl === 'tp'))
    trail = 109; clock += H + 1000
    await runner.tick()
    t('a stop at or past the mark is not placed (it would fire at once)', Math.abs(orders().find(o => o.tpsl === 'sl').px - 104) < 1e-9)
    // It falls through 104: the paper tick fills the stop — a profit, so the usual day's wait.
    mids.AAA = '103'
    paperHost.tick({ marks: mids, assets: { AAA: { szDecimals: 3, maxLeverage: 20 }, BTC: { szDecimals: 3, maxLeverage: 20 } }, funding: {} })
    clock += H + 1000; trail = null
    await runner.tick()
    const st = runner._state().agents.aaa2
    const j = st.journal.findLast(x => x.kind === 'stop')
    t('a trailing stop that closes in profit says so', j?.pnl > 0 && /trailing/.test(j.why), j)
    t('and the coin waits the usual day, not the losing-stop wait', st.cool.AAA === clock + COOL_MS, st.cool)
  } finally { Date.now = orig }
  const r = fs.readFileSync('src/agentrunner.js', 'utf8')
  t('after a LOSING stop, the bot\'s own wait', r.includes('pnl != null && pnl < 0 && a.coolStop ? a.coolStop : COOL_MS'))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
