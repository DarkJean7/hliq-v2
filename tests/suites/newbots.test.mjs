// The four bots added on "lets add more bots. like for example a scalper one, a shorter only,
// long only, etc": Scalper, Bull (long only), Bear (short only), Breakout. Their rules, driven
// through decide() on made-up markets.
import fs from 'fs'
import { agentById, smaOf } from '../../src/agents.js'

let pass = 0, fail = 0
const t = (n, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(ok ? '  PASS' : '  FAIL', n, ok ? '' : `→ ${JSON.stringify(got)} (wanted ${JSON.stringify(want)})`) }
const H = 3600e3, D = 24 * H, NOW = Date.UTC(2026, 10, 29, 12)
// 90 daily closes following `f(i)`, i = 0 oldest … 89 today. Volume falls with the index, so the
// "25 most traded" is predictable.
const series = (f, vol) => Array.from({ length: 90 }, (_, i) => { const c = f(i); return { t: NOW - (89 - i) * D, o: c, h: c, l: c, c, v: vol } })
const flat = (vol) => series(() => 100, vol)
const pick = (out) => (out ?? []).map(w => w.coin + ':' + w.side).sort()

console.log('-- Scalper: the Oracle\'s 1-hour calls --')
const sc = agentById('scalper')
const fast = { A: { score: 72, sigma: 0.01, t: NOW - 10 * 60e3 }, B: { score: -60, sigma: 0.02, t: NOW - 10 * 60e3 }, C: { score: 30, sigma: 0.01, t: NOW - 10 * 60e3 }, OLD: { score: 90, sigma: 0.01, t: NOW - 3 * H } }
const scCtx = (held = []) => ({ now: NOW, fast, held, cool: {} })
t('opens the strong fresh calls (≥ 50), both ways; not a weak or a stale one', pick(sc.decide(scCtx())), ['A:long', 'B:short'])
t('a tight stop, from the call\'s expected move (1.5–4%)', sc.decide(scCtx()).map(w => w.stopPct).sort(), [1.5, 3])
t('no 1-hour calls at all: could not look (null), not "sell everything"', sc.decide({ now: NOW, fast: {}, held: [] }), null)
t('…a held one past 6 hours is dropped even while its call holds', pick(sc.decide({ now: NOW, fast: { C: { score: 45, sigma: 0.01, t: NOW } }, held: [{ coin: 'C', side: 'long', openedAt: NOW - 7 * H }], cool: {} })), [])
t('…and kept before then while the call holds 20', pick(sc.decide({ now: NOW, fast: { C: { score: 45, sigma: 0.01, t: NOW } }, held: [{ coin: 'C', side: 'long', openedAt: NOW - 2 * H }], cool: {} })), ['C:long'])
t('closed when its call flips', pick(sc.decide({ now: NOW, fast: { C: { score: -30, sigma: 0.01, t: NOW } }, held: [{ coin: 'C', side: 'long', openedAt: NOW - H }], cool: {} })), [])

console.log('-- Bull and Bear: one side each --')
// Ten liquid markets: UP rises 1%/day, DN falls 1%/day, the rest flat.
const daily = { UP: series(i => 100 * 1.01 ** i, 9e6), DN: series(i => 100 * 0.99 ** i, 8e6) }
for (let k = 0; k < 10; k++) daily['F' + k] = flat(1e6 - k)
const ctx = (held = []) => ({ now: NOW, daily, held, cool: {} })
t('Bull buys the riser, never the faller', pick(agentById('bull').decide(ctx())), ['UP:long'])
t('Bear sells the faller, never the riser', pick(agentById('bear').decide(ctx())), ['DN:short'])
t('neither ever holds the other side', [pick(agentById('bull').decide(ctx([{ coin: 'DN', side: 'short', openedAt: NOW }]))), pick(agentById('bear').decide(ctx([{ coin: 'UP', side: 'long', openedAt: NOW }])))], [['UP:long'], ['DN:short']])

console.log('-- Breakout: 20-day highs and lows --')
// HI closes today above every close of the 20 days before; LO below. MID inside its range.
const hi = series(i => (i === 89 ? 120 : 100 + (i % 5)), 9e6), lo = series(i => (i === 89 ? 80 : 100 - (i % 5)), 8e6), mid = series(i => 100 + (i % 5), 7e6)
const bdaily = { HI: hi, LO: lo, MID: mid }
for (let k = 0; k < 10; k++) bdaily['F' + k] = flat(1e6 - k)
const bo = agentById('breakout')
t('long the new 20-day high, short the new 20-day low, nothing inside its range', pick(bo.decide({ now: NOW, daily: bdaily, held: [], cool: {} })), ['HI:long', 'LO:short'])
t('kept while above its 10-day average', pick(bo.decide({ now: NOW, daily: { ...bdaily, HI: series(i => (i < 85 ? 100 : 130), 9e6) }, held: [{ coin: 'HI', side: 'long', openedAt: NOW - 3 * D }], cool: {} })).includes('HI:long'), true)
t('out once it closes back under it', pick(bo.decide({ now: NOW, daily: { ...bdaily, HI: series(i => (i < 85 ? 100 : i < 89 ? 130 : 90), 9e6) }, held: [{ coin: 'HI', side: 'long', openedAt: NOW - 3 * D }], cool: {} })).includes('HI:long'), false)
t('out after 10 days, however it is doing', pick(bo.decide({ now: NOW, daily: { ...bdaily, HI: series(i => (i < 85 ? 100 : 130), 9e6) }, held: [{ coin: 'HI', side: 'long', openedAt: NOW - 11 * D }], cool: {} })).includes('HI:long'), false)
t('smaOf: the mean of the last n closes, null short of n', [smaOf([{ c: 1 }, { c: 2 }, { c: 3 }], 2), smaOf([{ c: 1 }], 2)], [2.5, null])

console.log('-- the runner gives the Scalper the 1-hour calls --')
const run = fs.readFileSync('src/agentrunner.js', 'utf8'), srv = fs.readFileSync('serve-prod.js', 'utf8')
// A 2.0 bot asks for them with uses: ['fast'] (Oracle 2.0, Scalper 2.0) — src/agents2.js.
t('the runner passes fastReadings to a bot marked fast', run.includes("fast: due.some(a => a.fast || a.uses?.includes('fast')) ? fastReadings() : {}"), true)
t('serve-prod gives it the Oracle\'s 1-hour calls', srv.includes('fastReadings: () => latestReadings(olLoad().entries, 1)'), true)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
