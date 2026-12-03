// Insolvent Index (src/indexbot.js): a Bot Pit bot on the featured "insolvent" index only.
// "behave like oracle 3.0 … more bullish bias … only trade the assets that are in the index …
// x3 leverage max … ~$60 margin / ~$200 position value. no stop losses. cross margin … capped at 4
// … rotate to the best 4 (only if signals say is favorable). tp when doubful in chunks."
// The replay is tests/indexbot-backtest.mjs.
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { indexBot, indexMarkets, takeWhenDoubtful, INDEX_BOT } from '../../src/indexbot.js'
import { createAgentRunner, ALL_AGENTS } from '../../src/agentrunner.js'
import { createPaperHost } from '../../src/paperhost.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))
const H = 3600e3
const NOW = Date.UTC(2026, 11, 3)
const R = (score) => ({ score, sigma: 0.03, t: NOW - H })
const IDX = [{ coin: 'HYPE', kind: 'perp' }, { coin: 'SOL', kind: 'perp' }, { coin: '@700', kind: 'spot' }, { coin: 'PUMP', kind: 'perp' }, { coin: 'xyz:CRCL', kind: 'hip3' }, { coin: 'UNI', kind: 'perp' }, { coin: 'NEAR', kind: 'perp' }]
const ctx = (o = {}) => ({ now: NOW, held: [], cool: {}, readings: {}, fast: {}, equity: 1000, index: IDX, ...o })
const held = (coin, side = 'long', o = {}) => ({ coin, side, entryPx: 100, mark: 100, szi: side === 'long' ? 1.8 : -1.8, sz0: 1.8, tier: 0, ...o })

console.log('-- only the index --')
{
  t('its perps and HIP-3, not its spot tokens', JSON.stringify(indexMarkets(IDX)) === JSON.stringify(['HYPE', 'SOL', 'PUMP', 'xyz:CRCL', 'UNI', 'NEAR']))
  t('no index (could not read it): null, nothing changes', indexBot.decide(ctx({ index: null, readings: { HYPE: R(70) } })) === null)
  t('no fresh call on any of its markets: null', indexBot.decide(ctx({ readings: { BTC: R(90) } })) === null)
  const w = indexBot.decide(ctx({ readings: { BTC: R(95), HYPE: R(40) } }))
  t('a strong call outside the index is ignored', w.length === 1 && w[0].coin === 'HYPE', w)
  t('a held market that left the index is closed', !indexBot.decide(ctx({ readings: { HYPE: R(40) }, held: [held('DOGE')] })).some(x => x.coin === 'DOGE'))
  t('reads the featured "insolvent" index, live (serve-prod passes it)', indexBot.indexName === 'insolvent' && fs.readFileSync('serve-prod.js', 'utf8').includes('indexOf: (name) => pfRead().find(p => p.name === name)?.items ?? null'))
}

console.log('-- bullish bias, small, 3×, no stop --')
{
  const w = indexBot.decide(ctx({ readings: { HYPE: R(30), SOL: R(-40), PUMP: R(-70), UNI: R(20) } }))
  t('long from +25', w.some(x => x.coin === 'HYPE' && x.side === 'long'))
  t('a −40 call is not enough to short; −60 is', !w.some(x => x.coin === 'SOL') && w.some(x => x.coin === 'PUMP' && x.side === 'short'), w)
  t('$180 at 3× ($60 of margin)', w.every(x => x.notional === 180 && x.lev === 3) && indexBot.lev === 3)
  t('no stop loss, no take-profit order', w.every(x => !x.stopPct && !x.stopPx && !x.tpPct))
  const many = indexBot.decide(ctx({ readings: { HYPE: R(80), SOL: R(70), PUMP: R(60), UNI: R(50), NEAR: R(40), 'xyz:CRCL': R(30) } }))
  t('at most 4, the strongest', many.length === 4 && JSON.stringify(many.map(x => x.coin)) === JSON.stringify(['HYPE', 'SOL', 'PUMP', 'UNI']), many.map(x => x.coin))
}

console.log('-- out only when the call flips --')
{
  t('a loser is kept while the call has not flipped (no stop)', indexBot.decide(ctx({ readings: { HYPE: R(-20) }, held: [held('HYPE', 'long', { mark: 70 })] })).some(x => x.coin === 'HYPE'))
  t('out at −25 the other way', !indexBot.decide(ctx({ readings: { HYPE: R(-25), SOL: R(40) }, held: [held('HYPE')] })).some(x => x.coin === 'HYPE'))
  t('no fresh call: kept (unknown is not against)', indexBot.decide(ctx({ readings: { SOL: R(40) }, held: [held('HYPE')] })).some(x => x.coin === 'HYPE'))
}

console.log('-- rotation, only when it is favourable --')
{
  const four = ['HYPE', 'SOL', 'PUMP', 'UNI'].map(c => held(c))
  const r1 = indexBot.decide(ctx({ readings: { HYPE: R(60), SOL: R(50), PUMP: R(40), UNI: R(5), NEAR: R(70) }, held: four }))
  t('a 70 waiting, UNI gone neutral (5): NEAR takes its slot', r1.length === 4 && r1.some(x => x.coin === 'NEAR') && !r1.some(x => x.coin === 'UNI'), r1.map(x => x.coin))
  t('…and says why', /rotated in for UNI/.test(r1.find(x => x.coin === 'NEAR')?.why), r1)
  const r2 = indexBot.decide(ctx({ readings: { HYPE: R(60), SOL: R(50), PUMP: R(40), UNI: R(30), NEAR: R(90) }, held: four }))
  t('every held call still favourable: no rotation, however strong the newcomer', !r2.some(x => x.coin === 'NEAR'))
  const r3 = indexBot.decide(ctx({ readings: { HYPE: R(60), SOL: R(50), PUMP: R(40), UNI: R(5), NEAR: R(35) }, held: four }))
  t('a newcomer under 45 does not rotate anyone out', !r3.some(x => x.coin === 'NEAR') && r3.some(x => x.coin === 'UNI'))
}

console.log('-- profit in chunks, when doubtful --')
{
  // +6% on price = +18% on the margin at 3×.
  const h = held('HYPE', 'long', { mark: 106, lev: 3 })
  t('call still strong: let it run', takeWhenDoubtful(h, 50, null, INDEX_BOT, NOW) === null)
  const a = takeWhenDoubtful(h, 10, null, INDEX_BOT, NOW)
  t('call faded below 15: a third off, step 1', a?.frac === INDEX_BOT.chunk && a.tier === 1 && /faded/.test(a.why), a)
  const b = takeWhenDoubtful(h, 50, { score: -45, t: NOW - H }, INDEX_BOT, NOW)
  t('1h call 40+ against: a third off', b?.frac === INDEX_BOT.chunk && /1h/.test(b.why), b)
  t('call crossed to the other side (still above −25): half off', takeWhenDoubtful(h, -10, null, INDEX_BOT, NOW)?.frac === 0.5)
  t('not yet +15% on margin: nothing', takeWhenDoubtful(held('HYPE', 'long', { mark: 104 }), 5, null, INDEX_BOT, NOW) === null)
  t('step 2 needs +35%', takeWhenDoubtful({ ...h, tier: 1 }, 5, null, INDEX_BOT, NOW) === null && takeWhenDoubtful({ ...h, mark: 112, tier: 1 }, 5, null, INDEX_BOT, NOW)?.tier === 2)
  const k = indexBot.decide(ctx({ readings: { HYPE: R(10) }, held: [h] })).find(x => x.coin === 'HYPE')
  t('decide() carries the trim, and keeps the position', k?.trim?.tier === 1 && k.side === 'long', k)
}

console.log('-- live in the runner: cross, 3×, $180, no stop order --')
{
  t('in the Bot Pit list', ALL_AGENTS.some(a => a.id === 'insolvent'))
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'indexbot-'))
  const oracleDir = join(dir, 'oracle')
  fs.mkdirSync(oracleDir, { recursive: true })
  const paperHost = createPaperHost({ dir: join(dir, 'paper') })
  const mids = { BTC: '100', HYPE: '40' }
  const post = async (body) => body.type === 'allMids' ? { ...mids } : body.type === 'metaAndAssetCtxs' ? [{ universe: ['BTC', 'HYPE'].map(n => ({ name: n, szDecimals: 2, maxLeverage: 10 })) }, [{ funding: '0' }, { funding: '0' }]] : {}
  let clock = NOW
  const runner = createAgentRunner({ dir: join(dir, 'agents'), paperHost, post, oracleDir, now: () => clock, log: { warn: () => {} }, agents: [indexBot],
    readings: () => ({ HYPE: { score: 50, sigma: 0.03, t: clock - H } }), indexOf: (n) => n === 'insolvent' ? [{ coin: 'HYPE', kind: 'perp' }] : null })
  const orig = Date.now
  Date.now = () => clock
  try {
    await runner.tick()
    const s = paperHost.withStore(runner.secret(), 'insolvent', null, (P) => ({ pos: P.paperPerpState().assetPositions.map(a => a.position), orders: P.paperStore().orders }))
    const p = s.pos.find(x => x.coin === 'HYPE')
    t('opened HYPE long, ~$180', p && Number(p.szi) > 0 && Math.abs(Number(p.szi) * 40 - 180) < 1, p)
    t('at 3×, cross margin', p?.leverage?.value === 3 && p.leverage.type === 'cross', p?.leverage)
    t('and no stop order resting', !s.orders.length, s.orders)
  } finally { Date.now = orig }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
