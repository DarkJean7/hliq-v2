// An "already running?" guard has to be CLEARED when the run ends.
//
// serve-prod.js refreshes several things on a timer-ish basis: the Popular board, the Real
// board's lines, the macro calendar, CoinGecko. Each one is written as
//
//   if (xInflight) return xInflight
//   xInflight = (async () => { … })().finally(…)
//
// and four of them never set xInflight back to null. A settled promise is truthy, so after the
// first run every later call returned early FOREVER: each of those refreshes ran exactly once per
// process and their TTL constants were dead code. The Popular board — its rows, not only its
// chart — showed whatever it held when the server last restarted, which is why a round turned up
// 53 minutes old against a three-minute TTL. It looked like a rate limit and was not.
//
// Nothing stops the next copy of this shape losing the line again, so it is read out of the
// source: every guard of this form must reset, and the three that already did are the proof it
// is the intended pattern rather than an opinion.
import fs from 'fs'

const sp = fs.readFileSync('serve-prod.js', 'utf8').replace(/\r\n/g, '\n')
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))

// Every `if (fooInflight) return fooInflight` in the file.
const guards = [...sp.matchAll(/if \((\w*[Ii]nflight)\) return \1/g)].map(m => m[1])
console.log('\n-- every in-flight guard in serve-prod.js --')
t('there are several, so this is a pattern and not one call site', guards.length >= 4, guards)
t('no duplicates in the list', new Set(guards).size === guards.length, guards)

for (const g of guards) {
  t(`${g} is cleared when its run ends`, new RegExp(`${g} = null`).test(sp), g)
}

console.log('\n-- the four that were stuck --')
for (const g of ['popInflight', 'lbsInflight', 'macroInflight', 'cgInflight']) {
  t(`${g} resets inside the finally that drops its lock file`,
    new RegExp(`\\.finally\\(\\(\\) => \\{ ${g} = null;`).test(sp), g)
}

console.log('\n-- and the work is still gated, so clearing them cannot start a storm --')
// Each body re-checks freshness and a lock file before doing anything, so a cleared guard means
// "ask again", not "fetch again".
t('the Popular round bails when the data is still fresh', sp.includes('if (popData && Date.now() - popData.at < POP_TTL) return'))
t('the macro round too', sp.includes('if (macroRaw && Date.now() - macroRaw.at < MACRO_TTL) return'))
t('CoinGecko too', sp.includes('if (cgFromDisk() && Date.now() - cgData.at < CG_TTL) return'))
t('and each takes a lock file so two workers do not both go', (sp.match(/statSync\((POP|LBS|MACRO|CG)_LOCK\)\.mtimeMs/g) ?? []).length >= 4,
  (sp.match(/statSync\((POP|LBS|MACRO|CG)_LOCK\)\.mtimeMs/g) ?? []))

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
