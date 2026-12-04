// The two shells must agree about what an empty list looks like, including when it has no icon.
//
// The same empty positions list is drawn twice: emptyRow() in src/render.js for the desktop
// tables, and _emptyTeach() in src/main.js for the mobile cards. _emptyTeach hardcoded one
// seedling for every caller, which is what got reported — a sprout over the positions list of
// an account down 41% on the day.
//
// Making the icon an argument fixed that and introduced a new way to be wrong: two shells
// picking different icons for the same list. The first pass did exactly that, giving orders a
// receipt while the desktop table had been showing a clipboard.
//
// Then the positions icon itself was rejected, and rightly: a mailbox is about mail, not
// trades. Nothing means "you hold no trades", so that list has no icon in either shell — which
// is what the app's five other empty positions lists (ov-empty, lb-no-pos, ma-section-empty,
// explorerview, liqdeposit) have always done. So "no icon" is an assertion here too, not an
// absence of one: a future caller must not be able to quietly reintroduce one on one shell.
import fs from 'fs'

const main = fs.readFileSync('src/main.js', 'utf8').replace(/\r\n/g, '\n')
const render = fs.readFileSync('src/render.js', 'utf8').replace(/\r\n/g, '\n')
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, x))

// What render.js uses, read out of the source rather than copied into this file: if someone
// restyles the desktop tables, this suite follows them instead of failing on a stale copy.
const rows = [...render.matchAll(/emptyRow\(\s*\d+\s*,\s*'([^']*)'\s*,\s*'No ([^']+)'/g)]
  .map(m => ({ icon: m[1], list: m[2] }))
const iconFor = (list) => rows.find(r => r.list === list)?.icon

console.log('\n-- both helpers treat the icon as optional --')
t('emptyRow leaves the element out rather than drawing an empty one',
  render.includes("${icon ? `<div class=\"empty-icon\">${icon}</div>` : ''}"))
t('_emptyTeach does the same', /\$\{icon \? `<div style="font-size:34px;[^`]*`\s*:\s*''\}/.test(main))
t('and its default is no icon, so a caller that says nothing gets none, not a wrong one',
  /function _emptyTeach\(title, body, icon = ''\)/.test(main))

console.log('\n-- an empty positions list is bare in both shells --')
t('the desktop table passes no icon', iconFor('open positions') === '', JSON.stringify(iconFor('open positions')))
t('the mobile card passes no icon either', /_emptyTeach\('No open trades yet',[^\n]*first\.'\)/.test(main))
t('and the mailbox is gone from both', !main.includes('\u{1F4ED}') && !render.includes('\u{1F4ED}'))
t('as is the seedling it replaced', !main.includes('\u{1F331}') && !render.includes('\u{1F331}'))

console.log('\n-- the icons that do carry information are still there, and still agree --')
const callIcon = (title) => {
  const i = main.indexOf(`_emptyTeach('${title}'`)
  if (i < 0) return null
  const seg = main.slice(i, main.indexOf('\n', i))
  const m = [...seg.matchAll(/,\s*'([^']+)'\s*\)/g)].pop()
  return m?.[1] ?? ''
}
t('the desktop orders table still names one', !!iconFor('open orders'), JSON.stringify(iconFor('open orders')))
t('the mobile orders card shows the same one',
  callIcon('No open orders') === iconFor('open orders'),
  `mobile ${callIcon('No open orders')} vs desktop ${iconFor('open orders')}`)
t('spot still has one', !!iconFor('spot balances'))
t('history still has one', !!iconFor('trade history'))
// A list drawn more than once in render.js (open orders has a single-account table and an
// All-Accounts one) must pick the same icon each time — the second-copy trap from CLAUDE.md,
// which is how the same fix gets shipped once and reported twice.
t('a list drawn twice uses the same icon both times', (() => {
  const byList = new Map()
  for (const r of rows) {
    if (byList.has(r.list) && byList.get(r.list) !== r.icon) return false
    byList.set(r.list, r.icon)
  }
  return [...byList.keys()].length >= 4
})(), rows.map(r => `${r.list}=${r.icon || '(none)'}`).join(' '))
t('and two different lists never share one', (() => {
  const used = [...new Map(rows.map(r => [r.list, r.icon])).values()].filter(Boolean)
  return new Set(used).size === used.length
})(), rows.map(r => `${r.list}=${r.icon || '(none)'}`).join(' '))

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
