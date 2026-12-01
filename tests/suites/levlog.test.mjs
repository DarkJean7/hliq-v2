// The leverage setting an order went in at (src/levlog.js): "can we include the amount of leverage
// used in history and in trade journal?" — answered "Setting only, from now on". Hyperliquid's
// fills carry no leverage, so it is recorded when this app places an order, and only shown where
// it was recorded.
import fs from 'node:fs'
const mem = new Map()
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) }
const { recordLev, levOf, levLabel, levOfOrders, oidsOf, setLevScope, levScope, _resetForTests, MAX } = await import('../../src/levlog.js')
const { roundTrips } = await import('../../src/journal.js')

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))
const res = (...st) => ({ status: 'ok', response: { type: 'order', data: { statuses: st } } })

console.log('\n-- recording --')
{
  t('order ids from a response, resting or filled, in order', JSON.stringify(oidsOf(res({ resting: { oid: 7 } }, { error: 'x' }, { filled: { oid: 9, totalSz: '1' } }))) === '[7,null,9]')
  recordLev({ scope: 'hl', res: res({ filled: { oid: 101 } }), opens: [true], lev: 10, cross: true, t: 1 })
  t('an opening order is recorded with its leverage and margin mode', JSON.stringify(levOf(101, 'hl')) === '{"lev":10,"cross":true}')
  t('labelled the way History shows it', levLabel(levOf(101, 'hl')) === '10× cross' && levLabel({ lev: 3, cross: false }) === '3× isolated')
  recordLev({ scope: 'hl', res: res({ resting: { oid: 102 } }, { resting: { oid: 103 } }), opens: [true, false], lev: 5, cross: false })
  t('a reduce-only order in the batch is not (it did not go in at a leverage)', levOf(102, 'hl')?.lev === 5 && levOf(103, 'hl') === null)
  t('an order this app did not record has nothing, not 1×', levOf(999, 'hl') === null && levOf(null) === null)
  t('no leverage, nothing recorded', recordLev({ scope: 'hl', res: res({ filled: { oid: 104 } }), opens: [true], lev: undefined }) === 0)
  recordLev({ scope: 'paper:main', res: res({ filled: { oid: 101 } }), opens: [true], lev: 2, cross: true })
  t('each paper account is its own scope: its order 101 is not the real 101', levOf(101, 'paper:main').lev === 2 && levOf(101, 'hl').lev === 10)
  setLevScope(() => 'paper:main')
  t('the scope comes from main.js (the account on screen)', levScope() === 'paper:main' && levOf(101).lev === 2)
  setLevScope(() => 'hl')
  _resetForTests()
  t('kept across a reload (on this device)', levOf(101, 'hl').lev === 10)
}

console.log('\n-- a trade\'s leverage, from its entry orders --')
{
  recordLev({ scope: 'hl', res: res({ filled: { oid: 201 } }), opens: [true], lev: 3, cross: true })
  recordLev({ scope: 'hl', res: res({ filled: { oid: 202 } }), opens: [true], lev: 5, cross: true })
  t('one setting', levOfOrders([201], 'hl').lev === 3 && !levOfOrders([201], 'hl').mixed)
  const m = levOfOrders([201, 202, 999], 'hl')
  t('added at another setting: a range, lowest to highest', m.mixed && m.min === 3 && m.max === 5)
  t('none recorded: null', levOfOrders([998, 999], 'hl') === null)
  let tid = 0
  const F = (side, sz, start, oid, time) => ({ coin: 'ETH', side, sz: String(sz), px: '100', startPosition: String(start), time, oid, tid: ++tid, closedPnl: '0', fee: '0' })
  const [tr] = roundTrips([F('B', 1, 0, 201, 1), F('B', 1, 1, 202, 2), F('A', 2, 2, 203, 3)])
  t('a round trip knows its entry orders, not its exit', JSON.stringify(tr.entryOids) === '[201,202]')
}

console.log('\n-- trimmed to the most recent --')
{
  for (let i = 0; i < MAX + 50; i++) recordLev({ scope: 'hl', res: res({ filled: { oid: 10_000 + i } }), opens: [true], lev: 2, cross: true, t: 1000 + i })
  _resetForTests()
  t(`at most ${MAX} orders kept, the oldest dropped`, levOf(10_000, 'hl') === null && levOf(10_000 + MAX + 49, 'hl')?.lev === 2)
}

console.log('\n-- wired in --')
{
  const tr = fs.readFileSync('src/trading.js', 'utf8')
  t('every order path records where it SETS leverage, on the real path', tr.includes("if (anyOpening && !skipLevUpdate && !isSpot && !isOutcome) noteLev(res, orders, leverage, isIsolated)"))
  t('and on paper', tr.includes('if (anyOpening && !_is && !_io) noteLev(out, orders, leverage, isIsolated)'))
  t('a bookkeeping failure never touches the order', /function noteLev[\s\S]{0,200}try \{ recordLev\(/.test(tr))
  const r = fs.readFileSync('src/render.js', 'utf8')
  t('desktop History: the grouped row keeps its order id, and shows the pill', r.includes('oid: f.oid ?? null, _acct: f._acct') && r.includes('${levPill(t.oid)}'))
  const m = fs.readFileSync('src/main.js', 'utf8')
  t('phone History and the per-coin history show it too', (m.match(/\$\{_levPill\(f\.oid\)\}/g) ?? []).length === 2)
  t('the scope follows the account on screen', m.includes("setLevScope(() => isPaper() ? 'paper:' + paperSlot() : 'hl')"))
  const j = fs.readFileSync('src/journalview.js', 'utf8')
  t('the Journal: on the row and in the write-up, "not recorded" when it was not', j.includes('levOfOrders(tr.entryOids, J.levScope)') && j.includes("T('not recorded', 'no registrado')"))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
