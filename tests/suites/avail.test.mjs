// Drives the REAL _availEffective from main.js with the live-verified HL payload shape.
import fs from 'fs'

const src = fs.readFileSync('src/main.js', 'utf8').replace(/\r\n/g, '\n')
const grab = (sig) => {
  const start = src.indexOf(sig)
  if (start < 0) throw new Error(`not found: ${sig}`)
  let i = src.indexOf('{', start), depth = 0
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1) }
  }
  throw new Error('unbalanced')
}

let state = {}, _availCache = {}, canAct = true, selAcct = -1
// _availKnown holds the logic now and _availEffective is its number-for-arithmetic wrapper, so
// both are lifted. _snapshotAvail reads state.perpState, which the cases below set.
const mk = (want) => new Function('getState', 'getCache', 'canActFn', 'getSel', `
  const _selectedAcctAvail = () => getSel()
  const _canAct = () => canActFn()
  Object.defineProperty(globalThis, '__st', { get: getState, configurable: true })
  ${[grab('function _snapshotAvail('), grab('function _availKnown('), grab('function _availEffective(')]
      .join('\n')
      .replace(/\bstate\./g, '__st.')
      .replace(/_availCache/g, 'getCache()')}
  return ${want}
`)(() => state, () => _availCache, () => canAct, () => selAcct)
const _availEffective = mk('_availEffective')
const _availKnown = mk('_availKnown')

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, x))

// Exactly what HL returned for the user's short PUMP position.
const LONG = 967.898889, SHORT = 431.866961
_availCache = { long: LONG, short: SHORT, coin: 'PUMP' }
state = { selectedCoin: 'PUMP', isAllAccounts: false, tradeSide: 'long' }

// ── the reported bug ─────────────────────────────────────────────────────────
t('LONG (reduces the short) gets the LARGER figure', _availEffective() === LONG, `got ${_availEffective()}`)
state.tradeSide = 'short'
t('SHORT (adds to the short) gets the SMALLER figure', _availEffective() === SHORT, `got ${_availEffective()}`)
t('long > short with a short open — not inverted', LONG > SHORT)

// ── flipping sides must actually change the number ───────────────────────────
state.tradeSide = 'long'
const a = _availEffective()
state.tradeSide = 'short'
const b = _availEffective()
t('toggling side changes the displayed value', a !== b)

// ── flat account: HL reports both sides equal, so neither is favoured ────────
_availCache = { long: 500, short: 500, coin: 'PUMP' }
state.tradeSide = 'long';  const fl = _availEffective()
state.tradeSide = 'short'; const fs_ = _availEffective()
t('flat account reads the same both ways', fl === 500 && fs_ === 500)

// ── a LONG position mirrors it: selling is now the reducing side ─────────────
_availCache = { long: 431.87, short: 967.90, coin: 'PUMP' }
state.tradeSide = 'short'
t('with a LONG open, SHORT gets the larger figure', _availEffective() === 967.90)
state.tradeSide = 'long'
t('with a LONG open, LONG gets the smaller figure', _availEffective() === 431.87)

// ── combined view falls back only while the cache is for another coin ────────
_availCache = { long: LONG, short: SHORT, coin: 'ETH' }
state = { selectedCoin: 'PUMP', isAllAccounts: true, tradeSide: 'long' }
t('combined view falls back on a coin mismatch', _availEffective() === -1)
_availCache = { long: LONG, short: SHORT, coin: 'PUMP' }
t('combined view uses the cache once the coin matches', _availEffective() === LONG)

// ── no side selected yet defaults to long, never undefined ───────────────────
state = { selectedCoin: 'PUMP', isAllAccounts: false, tradeSide: undefined }
t('missing tradeSide defaults to long (never undefined)', _availEffective() === LONG)

// ── structural: the inverting inference is gone ──────────────────────────────
const fn = grab('function _availEffective(')
t('opposing-side inference removed', !fn.includes('opposing'))
t('no leftover .min/.max readers', !/_availCache\.(min|max)/.test(src))
t('fetch labels the array by side', src.includes('[0] = buy/long, [1] = sell/short'))


// ── "sometimes when enter to trade it displays 0 available balance" ──────────
// _availCache is filled per COIN. The combined view checked that; the single-account path read
// it whatever coin it held, so before the first fetch answered it returned the { long: 0 } it
// starts at — "$0.00" on a funded account — and on a coin switch it returned the PREVIOUS
// coin's number, which looks right and is not. The account snapshot covers the gap instead.
state = { selectedCoin: 'NVDA', isAllAccounts: false, tradeSide: 'long',
  perpState: { marginSummary: { accountValue: '250.00' }, crossMarginSummary: { totalMarginUsed: '45.11' } } }
_availCache = { long: 0, short: 0, coin: null }
t('nothing fetched yet: the snapshot, not the 0 the cache starts at', _availEffective() === 204.89, _availEffective())
_availCache = { long: 967.9, short: 431.8, coin: 'PUMP' }
t('cache holds ANOTHER coin: still the snapshot, not that coin\'s figure', _availEffective() === 204.89, _availEffective())
_availCache = { long: 111, short: 222, coin: 'NVDA' }
t('cache is for THIS coin: HL\'s exact figure wins', _availEffective() === 111, _availEffective())

// Unknown has to be distinguishable from zero, or the panel prints "$0.00" and means "wait".
state.perpState = null
_availCache = { long: 0, short: 0, coin: null }
t('no snapshot either: unknown, so the panel can say \u2014', _availKnown() === null, _availKnown())
t('and arithmetic still gets a number', _availEffective() === 0)
state.perpState = { marginSummary: { accountValue: '0' }, crossMarginSummary: { totalMarginUsed: '0' } }
t('a genuinely empty account is 0, not unknown', _availKnown() === 0)
state.perpState = { marginSummary: {}, crossMarginSummary: {} }
t('a snapshot with no accountValue is unknown, not 0', _availKnown() === null)

// ── it has to self-heal, or the user still backs out and re-enters ──────────
// The order preview is computed when the sheet opens and then only on input. A sheet opened
// before the account answered kept what it worked out from nothing until something was typed.
const SRC = fs.readFileSync('src/main.js', 'utf8').replace(/\r\n/g, '\n')
t('the fetch landing redraws the mobile preview', SRC.includes("if (document.getElementById('mobPpLiq')) _mobUpdateOrderSummary()"))
t('and the desktop one', SRC.includes("if (document.getElementById('pp-new-liq')) updateOrderSummary()"))
t('only while a panel is open, so an idle tab pays nothing',
  /try \{ if \(document\.getElementById\('mobPpLiq'\)\)/.test(SRC))
t('the fetch runs on a timer, so there is something to land', SRC.includes('_availTimer = setInterval(_fetchAvail, 5000)'))
t('the cache still records which coin it is for', SRC.includes('_availCache = { long, short, coin }'))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
