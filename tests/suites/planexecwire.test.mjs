// The wiring behind "Place this plan" — the button on an Analysis plan and on the Signals card,
// the confirm sheet, and the two ways out of it.
// "Lets add a button to execute the displayed plan for Signals. Do it with dry run and live.
//  Also do the same for the Analysis plans."
//
// The sizing arithmetic is tested in planexec.test.mjs against the real module. What is tested
// here is everything that module deliberately cannot see: which account a plan is sized
// against, which gates a live order answers to, and — the one that costs money if it is ever
// wrong — that the dry run cannot become a real order.
import fs from 'fs'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 220)))

const trading = fs.readFileSync('src/trading.js', 'utf8')
const main    = fs.readFileSync('src/main.js', 'utf8')
const tb      = fs.readFileSync('src/tradebrief.js', 'utf8')
const ts      = fs.readFileSync('src/tradesuggest.js', 'utf8')

console.log('-- the dry run cannot sign --')
// placeOrdersRaw's paper guard is the single point every order path funnels through. `paper`
// has to OR into it: a ternary or an assignment there would let a caller passing `paper: false`
// place a REAL order while the app is in paper mode, which is the opposite of a dry run.
t('the paper guard ORs the flag in, so it can only turn simulation ON',
  /if \(paper \|\| isPaper\(\)\) \{/.test(trading))
t('and nothing reassigns or inverts isPaper() around it',
  !/isPaper\s*=\s*/.test(trading) && !/paper\s*\?\s*[^:]*:\s*isPaper/.test(trading))
t('the flag defaults to false, so every existing caller is unchanged',
  /paper\s+=\s+false,\s+\/\/ force simulation/.test(trading))

// A ticket is an entry plus two protective triggers. If any one of the three could not be
// forced to paper, a dry run would put a real order on the book.
for (const fn of ['placeMarketOrder', 'placeLimitOrder', 'placeTriggerOrder']) {
  const sig = new RegExp(`export async function ${fn}\\(\\{[^}]*paper = false`).test(trading)
  t(`${fn} takes paper`, sig)
}
t('and each passes it down rather than dropping it on the floor',
  (trading.match(/^    paper,$/gm) ?? []).length >= 3)
t('placeOrderRaw forwards it to placeOrdersRaw',
  /leverage, isIsolated, skipLevUpdate, acct, paper,/.test(trading))

console.log('-- sized against the account that will place it --')
// 1% of a $5,000 wallet is five times 1% of a $1,000 paper account, so the sheet cannot size
// one and place the other. This was the whole reason the sheet picks paper-or-live BEFORE it
// draws the ticket rather than offering two buttons over one set of numbers.
t('paper sizes off the paper account', /function _planExecEquity\(paper\) \{[\s\S]{0,160}if \(paper\) \{ const v = paperEquity\(\)/.test(main))
t('and paper free margin off the paper account', /function _planExecAvail\(paper\) \{[\s\S]{0,120}paperWithdrawable\(\)/.test(main))
// state.addr is `__all_accounts__` in the combined view, which is not an account. Sizing off a
// summed total would risk the whole group's 1% on whichever single wallet signs.
t('the combined view sizes off the signing account, not the group total',
  /function _planExecEquity[\s\S]{0,700}if \(state\.isAllAccounts\) \{[\s\S]{0,320}__getTradeAcct\(\)[\s\S]{0,320}_allAcctLastResults\.find/.test(main))
// Empty is not the same as unknown: a zero read would size a position of nothing.
t('an equity that has not loaded is null, never zero',
  /function _planExecEquity[\s\S]{0,900}Number\.isFinite\(v\) \? v : null\s*\n\}/.test(main))
t('and planTicket refuses a null equity rather than guessing',
  /Account value has not loaded yet/.test(fs.readFileSync('src/planexec.js', 'utf8')))

console.log('-- a live order answers to every gate --')
// A plan is not a side door around the ticket's own submit. Each of these is a gate submitOrder
// applies; the exec path has to apply the same ones before anything is signed.
const exec = main.slice(main.indexOf('  exec: async (req) => {'))
t('the exec callback exists on the trade brief', main.includes('  exec: async (req) => {'))
for (const [label, re] of [
  ['the agent key',        /__canTradeUI\(\)/],
  ['the builder fee',      /isBuilderFeeEnabled\(\)/],
  ['the risk pause',       /riskMgmtEnabled && isPaused\(\)/],
  ['the news pause',       /if \(newsPaused\)/],
  ['the one-time consent', /_riskAckGate\(\)/],
]) t(`${label} gates a live placement`, re.test(exec.slice(0, 2600)))
t('and all of them sit behind the paper check, so a dry run is never blocked by them',
  /const \{ ticket, paper \} = res[\s\S]{0,260}if \(!paper\) \{[\s\S]{0,1900}_riskAckGate\(\)\)\) return\n    \}/.test(exec))

console.log('-- placement, and what it reports --')
// An entry that filled with no stop is an unprotected position. It reads as a failure of the
// whole run however well the entry itself went, because that is what it is.
t('a stop that fails to place is reported as a failure, not a footnote',
  /stopFailed/.test(main) && /STOP DID NOT PLACE/.test(main))
t('the target failing is not', /prot\.push\('target failed'\)/.test(main))
t('protective orders are reduce-only on the other side', /placeTriggerOrder\(\{ coin, isBuy: !isBuy, sz, triggerPx: ticket\.stop, tpsl: 'sl'/.test(main))
// placeOrdersRaw RETURNS an error status rather than throwing on one, so a rejected order reads
// as placed unless the status is read. Caught by planexec-browser.mjs: paperOrder refused for
// want of a mark, the toast said the plan was placed, and nothing had been.
t('a rejected order is read as rejected, not reported as placed',
  /const er = parseOrderResult\(entry\)\s*\n\s*if \(!er\.ok\) throw new Error/.test(main))
t('and the protective orders are checked the same way',
  (main.match(/parseOrderResult\(await placeTriggerOrder/g) ?? []).length === 2)
// The paper engine prices fills from marks it is FED, and the app only feeds them in paper mode.
// A dry run from a real account arrived with none and was refused on the coin being placed.
t('a dry run from a real account seeds the paper marks first',
  /if \(paper && state\.allMids && Object\.keys\(state\.allMids\)\.length\) setPaperMarks\(state\.allMids\)/.test(main))
// paper.js drops a reduce-only order while no position exists ("gone" is indistinguishable
// from "not yet"), so on paper a limit entry's stop would be swept by the next 15s tick.
// Placing it and letting it vanish is worse than not placing it: the toast would say "stop set".
t('on paper a limit entry does not place protection that the tick would sweep',
  /const canProtect = !\(paper && ticket\.orderType === 'limit'\)/.test(main))
t('and the sheet says so before the press, not after',
  /paperLimitNote = \(\) => paper && kind !== 'now'/.test(main))
t('the paper engine really does drop those orders',
  /if \(o\.reduceOnly && !pos\) \{ s\.orders\.splice/.test(fs.readFileSync('src/paper.js', 'utf8')))

console.log('-- the buttons --')
t('an Analysis plan carries one', /data-tb-exec="\$\{side\}"/.test(tb))
t('the Signals card carries one', /data-tb-exec="sug"/.test(ts))
t('both are stashed with the side and the entry kind', /execPlans\[side\] = \{ plan: pl, side, kind: 'pullback'/.test(tb) && /\{ plan: a\.plan, side: a\.side, kind: a\.kind/.test(tb))
// signalsHtml() has no `c` — that is cardHtml's parameter — so stashing `coin: c` there threw
// on every render and took BOTH cards down with it. A regex cannot see scope, which is why
// planexec-browser.mjs exists; this only stops the same line coming back.
t('the Signals stash uses the module\'s own coin, which is in scope there',
  /kind: a\.kind, coin, source: 'signals'/.test(tb) && !/coin: c, source: 'signals'/.test(tb))
t('and neither renders without a plan to place', /ctx\.exec && pl\.entry > 0 && pl\.stop > 0/.test(tb) && /const canExec = exec && pl && pl\.entry > 0 && pl\.stop > 0/.test(ts))
// A plan whose entry is not an order we know how to place must not offer a button at all.
t('only entry kinds that map to an order get one', /ENTRY_KINDS = new Set\(\['now', 'pullback', 'atStretched'\]\)/.test(ts))
t('one handler serves both, so they cannot drift apart', /const req = execPlans\[x\.dataset\.tbExec\]/.test(tb))

console.log('-- the risk box --')
t('the risk default comes from the module, not a literal in the sheet', /_planRiskPct = \(\(\) => \{[\s\S]{0,220}DEFAULT_RISK_PCT/.test(main))
t('a junk value keeps the last good one rather than refusing the sheet', /if \(Number\.isFinite\(v\) && v > 0 && v <= MAX_RISK_PCT\) \{/.test(main))
t('and it is clamped to the module ceiling', /max="\$\{MAX_RISK_PCT\}"/.test(main))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
