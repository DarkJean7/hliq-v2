// Phase 04 of "The 55-Second Burst": All Accounts skips the REST history delta for a wallet the
// socket has kept complete (src/histcover.js), asks once an hour anyway, and reports what that
// backstop finds (kind=histgap). "do phase 4".
import fs from 'node:fs'
import { createHistCover, gaps, BACKSTOP_MS, SETTLE_MS } from '../../src/histcover.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))

let clock = 1_000_000
const C = createHistCover({ now: () => clock })
const K = '0xabc'

console.log('-- when the socket can vouch --')
t('never streamed: ask', !C.covered(K, clock))
C.mark(K, 'fills'); clock += 10
t('one stream is not enough: funding can arrive alone', !C.covered(K, clock))
C.mark(K, 'fundings'); clock += 10
const S = clock
t('streaming began AFTER the last read: ask (the gap before it was never sent)', !C.covered(K, S - 100))
t('a read that started after both snapshots: skip', C.covered(K, S))
t('no read at all: ask', !C.covered(K, null) && !C.covered(K, 0))
clock = S + BACKSTOP_MS - 1
t('just inside the hour: skip', C.covered(K, S))
clock = S + BACKSTOP_MS
t('an hour after the read: ask anyway (the backstop)', !C.covered(K, S))
t('…and that read is one the socket was vouching for', C.wasCovering(K, S))

console.log('-- what loses it --')
clock = S + 100
C.drop(K)
t('an event not stored: only complete from now, so the old read no longer does', !C.covered(K, S))
clock += 10
t('…and the next read restores it', C.covered(K, clock))
C.clear()
t('the socket closed: every wallet asks', !C.covered(K, clock) && C._state().size === 0)
C.mark(K, 'fills'); C.mark(K, 'fundings'); clock += 10
const R = clock
C.forget(K)
t('REST found what the socket missed: nothing until it resubscribes', !C.covered(K, R) && !C.wasCovering(K, R))
C.mark(K, 'fills'); clock += 5; C.mark(K, 'fills')
t('a repeated snapshot does not move the start forward', C._state().get(K).fills === clock - 5)

console.log('-- gaps --')
const key = r => r.tid
const stored = [{ tid: 1, time: 100 }, { tid: 2, time: 200 }]
const fresh = [{ tid: 1, time: 100 }, { tid: 2, time: 200 }, { tid: 3, time: 300 }, { tid: 4, time: 90 }, { tid: 5, time: 100_000 - SETTLE_MS + 1 }]
const g = gaps(stored, fresh, key, 150, 100_000)
t('a row in the socket\'s window that the store lacks is a gap', g.length === 1 && g[0].tid === 3, g)
t('older than the last read: REST\'s job, not a gap; too recent: may be in flight', !g.some(r => r.tid === 4 || r.tid === 5))
t('nothing missing: no gaps', gaps(fresh, fresh, key, 0, 1e9).length === 0 && gaps(null, null, key, 0, 1).length === 0)

console.log('-- wiring --')
const m = fs.readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8')
const api = fs.readFileSync(new URL('../../src/api.js', import.meta.url), 'utf8')
t('imported where it is used', m.includes("import { createHistCover, gaps as _histGaps } from './histcover.js'") && m.includes('subsSocket, fetchAllFills'))
t('the socket\'s close drops everyone', api.includes('export const subsSocket = () => _wsTransport?.socket ?? null') && m.includes("sock.addEventListener('close', () => _histCover.clear())"))
t('coverage starts at each stream\'s snapshot', m.includes("if (ev.isSnapshot) _histCover.mark(key, 'fills')") && m.includes("if (ev.isSnapshot) _histCover.mark(key, 'fundings')"))
t('an event not stored restarts it', (m.match(/if \(!state\.isAllAccounts\) \{ _histCover\.drop\(key\); return \}/g) ?? []).length === 2 && m.includes('if (!cur) { _histCover.drop(key); return false }'))
t('stopping the subscriptions drops it', /async function _stopHistWs\(\) \{\s*_histCover\.clear\(\)/.test(m))
t('the fan skips both halves of the delta only when covered', m.includes('const _skip = !!_hc && _histCover.covered(key, _hc.restAt)') && m.includes('_skip ? Promise.resolve(_hc.fills ?? [])') && m.includes('_skip ? Promise.resolve(_hc.funding ?? [])'))
t('the portfolio snapshot is still read: it is not a log', /_skip = [^\n]*\n[\s\S]{0,700}info\.portfolio\(\{ user: entry\.addr \}\)\.catch\(\(\) => null\)/.test(m))
t('restAt moves only when both halves of a read succeeded', (m.match(/if \(_okF && _okU\) _restAt = _rs/g) ?? []).length === 1 && m.includes('if (!_skip && _okF && _okU) { _histCheckGap(key, entry.addr, _hc, fills, funding, _rs); _restAt = _rs }'))
t('every fan write carries restAt', (m.match(/restAt: _restAt \}\)/g) ?? []).length === 4)
t('every fan write merges what the socket appended meanwhile', (m.match(/\.\.\._histLive\(key, fills, funding\)/g) ?? []).length === 4)
t('a gap forgets the wallet and is reported, clean backstops too', m.includes('if (missed) _histCover.forget(key)') && m.includes("kind: 'histgap'") && m.includes("'backstop clean'"))
t('after the user\'s own trade it always asks', m.includes('Always asks, socket or not'))

// "all accounts, desktop, still not showing": a closed trade reached state.fills and the desktop
// History tab, rendered once on first visit, was never redrawn by the combined path.
{
  const re = m.slice(m.indexOf('function _allAcctReaggregate()'), m.indexOf("let _allAcctFillsSig = ''"))
  t('the combined rebuild redraws a visited History tab when the fills change', re.includes("if (_fSig !== _allAcctFillsSig) { _allAcctFillsSig = _fSig; _refreshVisitedSection('trades'); _refreshVisitedSection('calendar') }"))
  t('and Transfers when the ledger does', re.includes("_refreshVisitedSection('transfers')"))
  t('a live fill reaches that rebuild', /_comboFillsT = setTimeout\(\(\) => \{[^}]*_allAcctReaggregate\(\)/.test(m))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
