// The Bot Pit card has to add up.
//
// "If the account started at 1k, the unrealized and realized does not total ~$1700." It did not:
// equity $1,743.70 against $1,000 + $264.26 realized + $232.53 unrealized = $1,496.79, a gap of
// $246.91. The equity was right. The card was missing a column.
//
// FUNDING. It settles hourly against the balance and never produces a journal entry, and
// `realized` was the journal's close and trim entries added up. For the Oracle that hid $249.17
// — a third of everything the bot had made, nearly all of it carry on one short (mkts:BVIV paid
// +$244.29 across 75 settlements). A bot whose return is mostly that column is a carry trade
// wearing a direction call, which is worth seeing before copying it.
//
// Two separate drifts were possible and both are closed here: the journal is capped at
// JOURNAL_KEEP, so its sum loses the oldest trades, and s.funding is capped at 500 settlements,
// so adding THAT up drifts too. Realized is derived from the books; funding is accumulated as it
// is charged.
import fs from 'fs'

const run = fs.readFileSync('src/agentrunner.js', 'utf8').replace(/\r\n/g, '\n')
const pap = fs.readFileSync('src/paper.js', 'utf8').replace(/\r\n/g, '\n')
const view = fs.readFileSync('src/agentsview.js', 'utf8').replace(/\r\n/g, '\n')
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))

console.log('\n-- the four numbers reconcile by construction --')
t('realized is derived from the books, not summed from the journal',
  run.includes('realized: acct.equity - acct.deposited - upnlOf(acct) - (acct.funding ?? 0)'))
t('and the journal sum is gone', !/realized: \[\.\.\.closed, \.\.\.as\.journal/.test(run))
t('funding is reported alongside it', run.includes('funding: acct.funding ?? 0'))
t('from the engine, per account', run.includes('funding: P.paperFundingTotal()'))

// equity = deposited + realized + funding + unrealized, rearranged. The Oracle's real ledger on
// the day this was reported.
const check = (equity, deposited, upnl, funding) => equity - deposited - upnl - funding
t('the Oracle case: the gap becomes the funding line, exactly',
  Math.abs(check(1769.12, 1000, 257.95, 249.17) - 261.99) < 0.02, check(1769.12, 1000, 257.95, 249.17))
t('and the four add back to equity', (() => {
  const dep = 1000, upnl = 257.95, fund = 249.17, eq = 1769.12
  return Math.abs((dep + check(eq, dep, upnl, fund) + fund + upnl) - eq) < 1e-9
})())
t('an account that has only ever traded is unchanged by this',
  Math.abs(check(1200, 1000, 50, 0) - 150) < 1e-9)

console.log('\n-- funding is accumulated, because its log is capped --')
t('the log is capped at 500 settlements', pap.includes('s.funding.length > 500'))
t('so a running total is kept as it is charged', pap.includes('s.fundingTotal  = (s.fundingTotal ??'))
t('seeded from whatever the log still holds, for an account that predates this',
  /s\.fundingTotal\s*=\s*\(s\.fundingTotal \?\? \(s\.funding \?\? \[\]\)\.reduce/.test(pap))
t('and exposed', pap.includes('export function paperFundingTotal()'))
t('its sign is the cashflow: + means received', pap.includes('- paid') && pap.includes('+ = received'))
t('a store with neither total nor log answers 0, not NaN', (() => {
  // mirrors paperFundingTotal's expression
  const of = (s) => Number(s.fundingTotal ?? (s.funding ?? []).reduce((a, e) => a + (Number(e?.delta?.usdc) || 0), 0)) || 0
  return of({}) === 0 && of({ funding: [] }) === 0 && of({ funding: [{ delta: { usdc: 'x' } }] }) === 0
})())
t('and one with only a log still answers from it', (() => {
  const of = (s) => Number(s.fundingTotal ?? (s.funding ?? []).reduce((a, e) => a + (Number(e?.delta?.usdc) || 0), 0)) || 0
  return Math.abs(of({ funding: [{ delta: { usdc: '1.5' } }, { delta: { usdc: '-0.5' } }] }) - 1) < 1e-9
})())

console.log('\n-- and the card shows it --')
t('Funding is its own stat on the card', view.includes("kv(T('Funding', 'Financiamiento')"))
// There are two Funding labels in this file: a position row has had one all along (line ~125).
// The one that matters here is the ACCOUNT's, in the stats block right after Realized PnL.
t('it sits in the stats block, right after Realized PnL', (() => {
  const r = view.indexOf("T('Realized PnL'")
  const f = view.indexOf("T('Funding', 'Financiamiento')")
  return r > 0 && f > r && f - r < 700
})())
t('and the per-position Funding is still its own, untouched', view.includes("kv(T('Funding', 'Funding')"))
t('it says why it is separate', /carry was a third of everything it made/.test(view))

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
