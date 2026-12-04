// The two shells must agree about what an empty list looks like.
//
// The same empty positions list is drawn twice: emptyRow() in src/render.js for the desktop
// tables, and _emptyTeach() in src/main.js for the mobile cards. render.js has had an icon per
// list for a long time; _emptyTeach hardcoded one seedling for every caller, which is what got
// reported — a sprout over the positions list of an account down 41% on the day.
//
// Making the icon an argument fixed that and introduced a new way to be wrong: two shells
// picking different icons for the same list. The first pass did exactly that, giving orders a
// receipt while the desktop table had been showing a clipboard. So the pairing is asserted
// rather than remembered.
import fs from 'fs'

const main = fs.readFileSync('src/main.js', 'utf8').replace(/\r\n/g, '\n')
const render = fs.readFileSync('src/render.js', 'utf8').replace(/\r\n/g, '\n')
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, x))

// What render.js uses, read out of the source rather than copied into this file: if someone
// restyles the desktop tables, this suite follows them instead of failing on a stale copy.
const rows = [...render.matchAll(/emptyRow\(\s*\d+\s*,\s*'([^']+)'\s*,\s*'No ([^']+)'/g)]
  .map(m => ({ icon: m[1], list: m[2] }))
const iconFor = (list) => rows.find(r => r.list === list)?.icon

console.log('\n-- the desktop tables still name an icon per list --')
t('there are empty rows to compare against', rows.length >= 4, String(rows.length))
t('positions has one', !!iconFor('open positions'), String(iconFor('open positions')))
t('orders has one', !!iconFor('open orders'), String(iconFor('open orders')))
t('and they are not all the same icon', new Set(rows.map(r => r.icon)).size > 1)

console.log('\n-- the mobile cards choose, rather than taking one for everything --')
t('the icon is a parameter', /function _emptyTeach\(title, body, icon = '[^']+'\)/.test(main))
t('and it is what gets rendered', main.includes('class="empty-icon-lg"') || main.includes('>${icon}</div>'))
t('no caller is left on the default by accident',
  [...main.matchAll(/_emptyTeach\(/g)].length === [...main.matchAll(/_emptyTeach\([^;]*?,\s*'[^']+'\s*\)/gs)].length + 1,
  'one definition + every call site passing an icon')

console.log('\n-- and the two shells agree, list by list --')
const callIcon = (title) => {
  const i = main.indexOf(`_emptyTeach('${title}'`)
  if (i < 0) return null
  const seg = main.slice(i, main.indexOf('\n', i))
  const m = [...seg.matchAll(/'([^']+)'\s*\)/g)].pop()
  return m?.[1] ?? null
}
t('an empty positions list shows the same icon in both',
  callIcon('No open trades yet') === iconFor('open positions'),
  `mobile ${callIcon('No open trades yet')} vs desktop ${iconFor('open positions')}`)
t('so does an empty orders list',
  callIcon('No open orders') === iconFor('open orders'),
  `mobile ${callIcon('No open orders')} vs desktop ${iconFor('open orders')}`)

console.log('\n-- the seedling is gone, and not by being moved somewhere else --')
t('no seedling in either file', !main.includes('\u{1F331}') && !render.includes('\u{1F331}'))

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
