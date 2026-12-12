// Profit-taking and cadence on the Bot Pit's candle bots.
//
// From a live report: "the bear 2.0 did almost 30% and lose it, we also didn't tp". Both halves
// were true. These bots had no target of any kind — a trade's profit only became real when the
// trend broke, which is always some way back from the best price it saw — and they re-checked
// whether they still qualified only once every 24 hours, so a signal that turned at noon was
// held until midnight.
//
// What is asserted here is the SHAPE of the fix (the tier maths, the break-even lock, that a stop
// may only tighten) and the cadence each bot ended up with. The NUMBERS that chose those settings
// are not here: they come from tests/agents2-sweep.mjs, which needs candles this suite has no
// business fetching. The two bots deliberately left on a daily cadence are asserted too, because
// "make them all hourly" is the obvious next edit and it was measured to be wrong for those two.
import fs from 'fs'
import { AGENTS_V2, TREND_TP, takeProfit } from '../../src/agents2.js'

const src = fs.readFileSync('src/agents2.js', 'utf8').replace(/\r\n/g, '\n')
const HOUR = 3600e3
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))
const bot = (id) => AGENTS_V2.find(a => a.id === id)

// A long on a $1,000 account: 10 units from $100. A $1 move is 10/1000 = 1% of the account.
const H = (over = {}) => ({ side: 'long', entryPx: 100, mark: 100, sz0: 10, szi: 10, tier: 0, bestPx: 100, ...over })
const EQ = 1000

console.log('\n-- a step is a share of the ACCOUNT, not a price move --')
t('flat: nothing to take', takeProfit(H(), EQ) === null)
t('below the first step: still nothing', takeProfit(H({ mark: 105 }), EQ) === null)
{
  // +6% of a $1,000 account on 10 units = a $6 move.
  const r = takeProfit(H({ mark: 106 }), EQ)
  t('at the first step it trims', r?.trim?.frac === TREND_TP.steps[0].frac, r)
  t('and counts the step so it is taken once', r?.trim?.tier === 1, r)
  t('the reason says what it is in account terms', /\+6\.0% of the account/.test(r?.trim?.why ?? ''), r?.trim?.why)
}
t('a 2× bigger position reaches the step on half the move',
  takeProfit(H({ mark: 103, sz0: 20, szi: 20 }), EQ)?.trim?.tier === 1)
t('and a smaller account reaches it sooner still',
  takeProfit(H({ mark: 103 }), 500)?.trim?.tier === 1)

console.log('\n-- the step is measured on the size it OPENED at --')
{
  // After a 25% trim: 7.5 units left, but sz0 is still 10. A $14 move is +14% of the account on
  // the original size — the second step — and must fire. Measured on what is LEFT it would be
  // 7.5 × 14 / 1000 = 10.5%, and the bot would need a bigger move for every step after the first.
  const r = takeProfit(H({ mark: 114, szi: 7.5, tier: 1 }), EQ)
  t('a trimmed position still reaches the next step on the same move', r?.trim?.tier === 2, r)
}

console.log('\n-- the stop follows the steps taken --')
{
  const r = takeProfit(H({ mark: 106 }), EQ)
  t('break-even at the first step (lock 0)', Math.abs(r.stopPx - 100) < 1e-9, r.stopPx)
  t('which is below the mark, so it is a stop and not an exit', r.stopPx < 106)
}
{
  // Tier 1 already taken, now at the second: lock 0.45 of the best move seen.
  const r = takeProfit(H({ mark: 114, bestPx: 120, tier: 1 }), EQ)
  t('at the second step it locks a share of the BEST price seen, not the current one',
    Math.abs(r.stopPx - (100 + 0.45 * 20)) < 1e-9, r.stopPx)
}
{
  // A short $14 below entry is +14% of the account on 10 units: the second step, so lock 0.45 of
  // the best move (down to 80) applies. The lock is read from the LAST step taken, which is why
  // the same position one step earlier locks at break-even instead.
  const r = takeProfit(H({ side: 'short', mark: 86, bestPx: 80, tier: 1, szi: -10 }), EQ)
  t('a short locks the same way, the other way up', r.stopPx === 100 - 0.45 * 20, r?.stopPx)
  t('and its lock is ABOVE the mark', r.stopPx > 86, r?.stopPx)
}
t('one step taken still means break-even, however far the price later ran',
  takeProfit(H({ side: 'short', mark: 94, bestPx: 90, tier: 1, szi: -10 }), EQ)?.stopPx === 100)
// Two steps taken, the price has since fallen most of the way back: entry + 0.45 × (160 − 100) is
// 127, above a mark of 115. Sending it would close the position at a profit it is no longer at.
t('a lock that would sit the wrong side of the mark is not sent',
  takeProfit(H({ mark: 115, bestPx: 160, tier: 2 }), EQ)?.stopPx === undefined,
  takeProfit(H({ mark: 115, bestPx: 160, tier: 2 }), EQ))

console.log('\n-- it cannot run away with the account --')
t('past the last step there is nothing left to take',
  takeProfit(H({ mark: 400, tier: TREND_TP.steps.length }), EQ)?.trim === undefined)
t('no equity, no answer', takeProfit(H({ mark: 106 }), 0) === null)
t('no entry price, no answer', takeProfit(H({ entryPx: 0, mark: 106 }), EQ) === null)
t('no size, no answer', takeProfit(H({ mark: 106, sz0: 0, szi: 0 }), EQ) === null)
t('every step takes a quarter or less, so a winner is never closed outright',
  TREND_TP.steps.every(s => s.frac > 0 && s.frac <= 0.34), TREND_TP.steps)
t('and the steps only ever get further away', TREND_TP.steps.every((s, i, a) => i === 0 || s.at > a[i - 1].at))

console.log('\n-- the trend bots take profit, through keepOnTrend --')
t('keepOnTrend asks for it', src.includes('const tp = takeProfit(h, ctx.equity)'))
t('and merges the two stops by TIGHTENING, never loosening',
  src.includes('const stopPx = tighter(h.side, chandelier(d, h.side, h.openedAt, k), tp?.stopPx)'))
t('tighter() picks the nearer stop per side', src.includes("return side === 'long' ? Math.max(a, b) : Math.min(a, b)"))
t('the three bots that scale out are the three that use keepOnTrend',
  ['momentum2', 'bull2', 'bear2'].every(id => new RegExp(`id: '${id}'[\\s\\S]*?keepOnTrend\\(`).test(src)))

console.log('\n-- cadence: what was measured, including what was left alone --')
t('Bear 2.0 checks hourly now, not once a day', bot('bear2').every === HOUR, bot('bear2').every)
t('Bull 2.0 too', bot('bull2').every === HOUR, bot('bull2').every)
t('Dip buyer 2.0 too', bot('dip2').every === HOUR, bot('dip2').every)
t('Momentum 2.0 stays daily: hourly was measured and it loses', bot('momentum2').every === 24 * HOUR, bot('momentum2').every)
// Was "stays daily". Daily was right while the rule read today's candle, but that candle is still
// forming and stored with volume 0, so live it never fired (eleven days, 2026-12-12). It now
// reads only closed days, so the hourly check is the same rule acted on just after the close.
t('Breakout 2.0 checks hourly, on CLOSED days only', bot('breakout2').every === HOUR && /closedDays\(ctx\.daily\[coin\], ctx\.now\)/.test(String(bot('breakout2').decide)), bot('breakout2').every)
t('and both say why in the source, so the next person does not just flip them',
  src.includes('Stays DAILY on purpose') && (src.match(/Stays DAILY on purpose/g) ?? []).length === 2)
t('no candle bot is left slower than daily', ['momentum2', 'dip2', 'bull2', 'bear2', 'breakout2']
  .every(id => bot(id).every <= 24 * HOUR))

console.log('\n-- going hourly costs no extra exchange weight --')
// The runner already ticks every minute and already runs Oracle 2.0 and Scalper 2.0 hourly, so
// the market load it does on an hourly boundary happens whether or not these three join in. They
// read ctx.daily, which agentrunner.js caches on disk and re-reads at most hourly.
t('an hourly bot already existed before this change',
  ['oracle2', 'scalper2'].every(id => bot(id).every === HOUR))
t('and the ones changed here read only daily candles, which are cached, not fetched per run',
  ['dip2', 'bull2', 'bear2'].every(id => bot(id).uses?.length === 1 && bot(id).uses[0] === 'daily'))

console.log('\n-- the blurbs describe what the bot now does --')
for (const id of ['bull2', 'bear2']) {
  const b = bot(id)
  t(`${id} says it checks hourly`, /hourly/i.test(b.blurb[0]), b.blurb[0].slice(0, 80))
  t(`${id} says it takes profit on the way up`, /scaled out/i.test(b.blurb[0]), b.blurb[0].slice(-90))
  t(`${id} says so in Spanish too`, /cada hora/i.test(b.blurb[1]) && /ganancias/i.test(b.blurb[1]), b.blurb[1].slice(0, 90))
}
t('Momentum 2.0 says it takes profit but still decides once a day',
  /scaled out/i.test(bot('momentum2').blurb[0]) && /once a day/i.test(bot('momentum2').blurb[0]), bot('momentum2').blurb[0].slice(-110))
t('every 2.0 still has both languages', AGENTS_V2.every(a => a.blurb?.length === 2 && a.blurb[0] && a.blurb[1]))

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
