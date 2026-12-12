// Turning a displayed plan into an order ticket. "Lets add a button to execute the displayed
// plan for Signals. Do it with dry run and live. Also do the same for the Analysis plans."
//
// The plan prints entry, stop and target. It does not print a SIZE, so the button has to work
// one out, and that is the number that decides what the trade can cost. Sized by RISK — a fixed
// share of equity divided by the distance to the stop — so every plan risks the same money and
// the R:R printed beside it means what it says. Sized by notional instead, the same "R:R 1.5"
// would cost five times more on a plan with a far stop than on one with a tight stop.
//
// Everything this cannot know is REFUSED rather than defaulted. An account value that has not
// loaded, sized as zero or as some fallback, is an order for an amount nobody chose — the same
// rule that put a liq price at the entry and "$0 available" on a funded account.
import { planTicket, fmtUsd, ticketRows, TAKER_FEE, DEFAULT_RISK_PCT, MIN_NOTIONAL, MAX_RISK_PCT } from '../../src/planexec.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))
const near = (a, b, e = 0.01) => a != null && Math.abs(a - b) < e

// The plan from the reported screenshot: SPCX-PERP, "Open a long now: entry 144.74,
// stop 138.78, target 153.85 (R:R 1.5)".
const SPCX = { entry: 144.74, stop: 138.78, t1: 153.85 }
const base = { plan: SPCX, side: 'long', coin: 'SPCX', mark: 144.74, equity: 1000, available: 900, szDecimals: 2, leverage: 10, kind: 'now' }
const ok = (over = {}) => { const r = planTicket({ ...base, ...over }); if (!r.ok) throw new Error('expected a ticket: ' + r.error); return r.ticket }
const no = (over = {}) => { const r = planTicket({ ...base, ...over }); return r.ok ? null : r.error }

console.log('\n-- the size comes from the risk, not from the notional --')
{
  const k = ok()
  t('1% of $1,000 is risked at the stop', near(k.riskAtStop, 9.95, 0.06), k.riskAtStop)
  t('which is the size times the distance to the stop', near(k.sz * k.stopDist, k.riskAtStop, 1e-9))
  t('and the R:R matches the card', near(k.rr, 1.5, 0.05), k.rr)
  t('the target is kept', k.target === 153.85)
  t('nothing to warn about on a clean plan', k.warnings.length === 0, k.warnings)
}
{
  // Same risk, a stop twice as far: half the size. This is the whole point of the rule.
  const near_ = ok({ plan: { ...SPCX, stop: 141.76 } })   // half the distance
  const far = ok()
  t('half the stop distance buys twice the size', near(near_.sz / far.sz, 2, 0.02), [near_.sz, far.sz])
  t('and risks the same money either way', near(near_.riskAtStop, far.riskAtStop, 0.06), [near_.riskAtStop, far.riskAtStop])
}
t('a bigger account buys proportionally more', near(ok({ equity: 2000 }).sz / ok().sz, 2, 0.02))
t('and so does a bigger risk setting', near(ok({ riskPct: 2 }).sz / ok().sz, 2, 0.02))
t('the default risk is 1% of the account', DEFAULT_RISK_PCT === 1)

console.log('\n-- a short is the mirror of it --')
{
  const s = ok({ side: 'short', plan: { entry: 144.74, stop: 150.70, t1: 135.63 } })
  t('a short sizes the same way', near(s.riskAtStop, 9.95, 0.06), s.riskAtStop)
  t('it is a sell', s.isBuy === false)
  t('and keeps its target below the entry', s.target === 135.63)
}

console.log('\n-- what it refuses, rather than guessing --')
t('no account value yet: refused, not sized as zero', /has not loaded/.test(no({ equity: null }) ?? ''), no({ equity: null }))
t('an empty account: refused and said plainly', /nothing to trade with/.test(no({ equity: 0 }) ?? ''), no({ equity: 0 }))
t('no plan at all', no({ plan: null }) != null)
t('a plan with no stop: there is no size without one', /no stop/.test(no({ plan: { entry: 100 } }) ?? ''))
t('a plan with no entry', /no entry price/.test(no({ plan: { stop: 90 } }) ?? ''))
t('no side', no({ side: 'wait' }) != null)
// A stop above a long's entry fills the moment it is placed, and a negative risk distance is a
// size with the wrong sign — an order to the other side.
t('a long whose stop is ABOVE the entry', /wrong side/.test(no({ plan: { entry: 100, stop: 110 } }) ?? ''))
t('a short whose stop is BELOW the entry', /wrong side/.test(no({ side: 'short', plan: { entry: 100, stop: 90 } }) ?? ''))
t('a stop exactly at the entry: no distance, no size', no({ plan: { entry: 100, stop: 100 } }) != null)
t('risk of zero', no({ riskPct: 0 }) != null)
t('risk past the cap is refused, not clamped quietly', no({ riskPct: MAX_RISK_PCT + 1 }) != null)
t('and the cap is well under the whole account', MAX_RISK_PCT < 50)

console.log('\n-- the exchange minimum --')
{
  // 1% of $30 is 30c; over a $5.96 stop that is 0.05 SPCX, a $7.24 order.
  const e = no({ equity: 30, riskPct: 1 })
  t('an order under the exchange minimum is refused, not rounded up', e != null && /\$10/.test(e), e)
  t('and the refusal says what to do about it', /tighter stop|Raise the risk/.test(e ?? ''), e)
  t('the minimum is the exchange\'s', MIN_NOTIONAL === 10)
}
t('a size that floors to nothing is refused', no({ equity: 1000, szDecimals: 0, plan: { entry: 144.74, stop: 1 } }) != null)

console.log('\n-- warnings, which do not block --')
{
  const w = ok({ leverage: 1, available: 5 })
  t('not enough free margin is a warning, since the exchange decides', w.warnings.some(x => /margin/.test(x)), w.warnings)
  const back = ok({ plan: { ...SPCX, t1: 100 } })
  t('a target on the wrong side is dropped and said', back.target === null && back.warnings.some(x => /target/.test(x)), back)
  const chase = ok({ kind: 'pullback', mark: 140 })
  t('a pullback entry already past the market would fill at once', chase.warnings.some(x => /immediately/.test(x)), chase.warnings)
  const wait = ok({ kind: 'pullback', mark: 150 })
  t('but a real pullback does not warn', wait.warnings.length === 0, wait.warnings)
}

console.log('\n-- the order it describes --')
t('"now" is a market order', ok().orderType === 'market')
t('anything else rests at the plan\'s entry', ok({ kind: 'pullback', mark: 150 }).orderType === 'limit')
t('margin is the notional over the leverage', near(ok().margin, ok().notional / 10, 0.01))
t('and is unknown, not zero, without a leverage', ok({ leverage: null }).margin === null)

console.log('\n-- what it can win and lose, and where it liquidates --')
{
  const k = ok()
  t('the stop costs more than its distance: fees in and out are added', k.lossNet > k.riskAtStop && near(k.lossNet - k.riskAtStop, k.notional * TAKER_FEE + k.sz * k.stop * TAKER_FEE, 1e-9))
  t('the target nets less than its distance', k.winNet != null && k.winNet < k.sz * Math.abs(k.target - k.entry))
  t('a resting entry pays the maker fee, not the taker', ok({ kind: 'pullback', mark: 150 }).feeIn < k.feeIn)
  t('stop and target as % moves from the entry', k.stopPct < 0 && k.targetPct > 0)
  t('no liquidation estimate: unknown, not zero', k.liqPx === null && !k.liqKnown)
  const far = ok({ liqOf: (sz, e) => ({ px: e * 0.5 }) })
  t('a liquidation past the stop is shown and not warned about', far.liqPx > 0 && !far.warnings.some(w => /Liquidation/.test(w)))
  const near_ = ok({ liqOf: (sz, e) => ({ px: (e + SPCX.stop) / 2 }) })
  t('a liquidation BEFORE the stop is warned about', near_.warnings.some(w => /before the stop/.test(w)))
  t('nothing liquidates it: said, not a dash', ok({ liqOf: () => ({ none: true }) }).liqNone === true)
  t('a liqOf that throws is unknown, not a crash', ok({ liqOf: () => { throw new Error('x') } }).liqPx === null)
  const rows = Object.fromEntries(ticketRows(ok({ liqOf: (sz, e) => ({ px: e * 0.9 }) })).map(([a, b]) => [a, b]))
  t('the sheet lists liq, win, loss and fees', ['Liq. price (est.)', 'If the target fills', 'If the stop fills', 'Fees (in + out)'].every(r => r in rows), rows)
  t('win reads +, loss reads −, both with % of the account', /^\+\$[\d.]+ · \+[\d.]+%$/.test(rows['If the target fills']) && /^−\$[\d.]+ · −[\d.]+%$/.test(rows['If the stop fills']), rows)
}

console.log('\n-- money reads as money --')
t('thousands', fmtUsd(1234.5) === '$1,235')
t('dollars', fmtUsd(24.166) === '$24.17')
t('cents', fmtUsd(0.5) === '$0.5000')
t('millions', fmtUsd(2.5e6) === '$2.50M')
t('negative uses a real minus', fmtUsd(-5) === '−$5.00')
t('unknown is a dash, not $0.00', fmtUsd(null) === '—' && fmtUsd(undefined) === '—' && fmtUsd('x') === '—')

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
