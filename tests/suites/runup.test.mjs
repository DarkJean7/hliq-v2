// Max upside, wherever the app shows one: the highest the curve got above where it STARTED.
// It first shipped as a climb from the lowest low, and Dip buyer read "+35%" beside a chart that
// peaked at +21% (−10% first, then $900 → $1,210). "do number 2": measured from the start, so it
// is the peak of the "return since start" chart. The old low-based cases no longer describe it.
// (A wallet's track record has its own suite, trackupside.test.mjs: trackrecord.js is loaded by
// the strategy server, so it ships on its own.)
import { maxRunupPct, maxRunupUsd } from '../../src/runup.js'
import { maxAdverse } from '../../src/drawdown.js'
let pass = 0, fail = 0
const t = (n, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(ok ? '  PASS' : '  FAIL', n, ok ? '' : `→ ${JSON.stringify(got)} (wanted ${JSON.stringify(want)})`) }
const r1 = (x) => x == null ? x : Math.round(x * 10) / 10

// ── an equity curve, in percent of the low ──
t('100 → 80 → 120: +20% above the start, not +50% from the low', r1(maxRunupPct([[1, 100], [2, 80], [3, 120]])), 20)
t('Dip buyer: 1000 → 900 → 1210 is +21%, the chart\'s own peak', r1(maxRunupPct([[1, 1000], [2, 900], [3, 1210], [4, 1090]])), 21)
t('a curve that never got above its start: 150 → 100 → 110 is 0', r1(maxRunupPct([[1, 150], [2, 100], [3, 110]])), 0)
t('a curve that only fell has no upside — 0, not unknown', maxRunupPct([[1, 100], [2, 90], [3, 80]]), 0)
t('fewer than two points is unknown', maxRunupPct([[1, 100]]), null)
t('{ x, y } and bare numbers read the same', [r1(maxRunupPct([{ x: 1, y: 100 }, { x: 2, y: 80 }, { x: 3, y: 120 }])), r1(maxRunupPct([100, 80, 120]))], [20, 20])
t('non-finite points are skipped', r1(maxRunupPct([[1, 100], [2, NaN], [3, 80], [4, 120]])), 20)

// ── a PnL curve, in dollars and when ──
const u = maxRunupUsd([[1, 0], [2, -300], [3, 200], [4, 100]])
t('PnL 0 → −300 → +200: +$200 above the start, peaking at point 3', [u.rise, u.from, u.to], [200, 1, 3])
t('a PnL curve that only fell: $0', maxRunupUsd([[1, 0], [2, -50]]).rise, 0)

// ── one trade: its best point, from the same candles as its worst ──
const candles = [{ t: 0, l: 99, h: 101 }, { t: 60e3, l: 95, h: 104 }, { t: 120e3, l: 97, h: 112 }]
const long = maxAdverse({ side: 'LONG', entryPx: 100, entryTime: 0, exitTime: 180e3, size: 2 }, candles)
t('a long: worst −5% at the low, best +12% at the high, $24 on 2', [long.pct, r1(long.up.pct), r1(long.up.usd), long.up.px], [-5, 12, 24, 112])
const short = maxAdverse({ side: 'SHORT', entryPx: 100, entryTime: 0, exitTime: 180e3, size: 1 }, candles)
t('a short: best is the LOWEST low, +5%', [r1(short.up.pct), short.up.px], [5, 95])
const never = maxAdverse({ side: 'LONG', entryPx: 120, entryTime: 0, exitTime: 180e3, size: 1 }, candles)
t('a trade that never got above its entry: upside exactly 0', never.up.pct, 0)
t('no candles is still unknown, not zero', maxAdverse({ side: 'LONG', entryPx: 100, entryTime: 0, exitTime: 1 }, []), null)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
