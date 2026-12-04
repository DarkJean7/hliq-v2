// Paper accounts visited like real ones (src/paperview.js, paper.js's visited slot).
// "is possible to make paper accounts visitable just like real accounts?" … "yes build it, full
// trade history public too". Only what is on the board is visitable; a name is tied to its owner's
// account only by someone who holds BOTH the name's secret and the account; and a visited account
// is never written, synced, advanced or traded on this device.
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { createPaperViews, publicStore, storeKeyOf } from '../../src/paperview.js'
import { ownerOf } from '../../src/paperhost.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))

const SECRET = 'a'.repeat(64), OTHER = 'b'.repeat(64), AGENTS = 'c'.repeat(64)
const store = (o = {}) => JSON.stringify({ balance: 900, positions: [{ coin: 'BTC', szi: 0.01, entryPx: 90000 }], orders: [{ oid: 7, coin: 'ETH' }],
  fills: Array.from({ length: 300 }, (_, i) => ({ coin: 'BTC', tid: 'f' + i, time: 1e12 + i })), equity: [[1, 1000], [2, 1010]], deposited: 1000, ledger: [], funding: [], created: 1, secretThing: 'never', ...o })
const owners = {
  [ownerOf(SECRET)]: { kv: { hliq_paper_v2: { v: store() }, hliq_paper_s_x1: { v: store({ balance: 5 }) } } },
  [ownerOf(OTHER)]: { kv: { hliq_paper_v2: { v: store({ balance: 1 }) } } },
  [ownerOf(AGENTS)]: { kv: { hliq_paper_s_oracle3: { v: store({ balance: 1234 }) } } },
}
let rows = [{ name: 'Alice', secret: 'alice-secret' }, { name: 'Hidden', secret: 'h', hidden: true }, { name: 'Bob', secret: 'bob-secret' }]
const dir = fs.mkdtempSync(join(os.tmpdir(), 'pview-'))
const V = createPaperViews({ dir, readOwner: (o) => owners[o] ?? null, ownerOf, boardRows: () => rows,
  agents: () => [{ id: 'oracle3', row: { name: 'Oracle 3.0 (agent)' } }, { id: 'rekt01', hidden: true, row: { name: 'Rekt-01 (agent)' } }], agentOwner: () => ownerOf(AGENTS) })

console.log('-- linking needs both proofs --')
t('the store key of a slot is the engine\'s', storeKeyOf('main') === 'hliq_paper_v2' && storeKeyOf('challenge') === 'hliq_paper_chal_v2' && storeKeyOf('x1') === 'hliq_paper_s_x1' && storeKeyOf('../x') === null)
t('a name not on the board: 404', V.link({ name: 'Nobody', boardSecret: 'x', ownerSecret: SECRET, slot: 'main' }).code === 404)
t('the wrong board secret: 403, whatever account is offered', V.link({ name: 'Alice', boardSecret: 'guess', ownerSecret: SECRET, slot: 'main' }).code === 403)
t('a bad owner secret: 400', V.link({ name: 'Alice', boardSecret: 'alice-secret', ownerSecret: 'nope', slot: 'main' }).code === 400)
t('an account not synced yet: 409, retried later', V.link({ name: 'Alice', boardSecret: 'alice-secret', ownerSecret: SECRET, slot: 'zz9' }).code === 409)
t('a bad slot: 400', V.link({ name: 'Alice', boardSecret: 'alice-secret', ownerSecret: SECRET, slot: '../../etc' }).code === 400)
t('not visitable before it is linked (and says it is on the board)', (() => { const r = V.view('Alice'); return r.code === 404 && r.board === true })())
t('both proofs: linked', V.link({ name: 'alice', boardSecret: 'alice-secret', ownerSecret: SECRET, slot: 'main' }).ok === true)
const links = JSON.parse(fs.readFileSync(V.file, 'utf8'))
t('the link keeps no secret, only the owner id, the key and a hash', JSON.stringify(links).indexOf('alice-secret') < 0 && JSON.stringify(links).indexOf(SECRET) < 0 && links.alice.owner === ownerOf(SECRET) && links.alice.key === 'hliq_paper_v2')

console.log('-- the visit --')
{
  const r = V.view('ALICE')
  t('by name, any case', r.ok && r.name === 'Alice', r)
  t('positions, orders, equity and EVERY trade', r.store.positions.length === 1 && r.store.orders.length === 1 && r.store.equity.length === 2 && r.store.fills.length === 300)
  t('only the engine\'s own fields', !('secretThing' in r.store) && r.store.balance === 900 && r.store.deposited === 1000)
  t('a hidden row: 404', V.view('Hidden').code === 404)
  t('an agent comes from the arena\'s own store', (() => { const a = V.view('oracle 3.0 (agent)'); return a.ok && a.agent && a.store.balance === 1234 })())
  t('a hidden agent: not visitable', !V.view('Rekt-01 (agent)').ok)
  // The name is released and claimed by someone else: its secret changes, the old link is void.
  rows = rows.map(x => x.name === 'Alice' ? { ...x, secret: 'new-owner' } : x)
  t('a reclaimed name does not show the old owner\'s account', V.view('Alice').ok === false)
  t('the new holder cannot link it to the old account without that account\'s secret', V.link({ name: 'Alice', boardSecret: 'new-owner', ownerSecret: OTHER, slot: 'main' }).ok && V.view('Alice').store.balance === 1)
  rows = rows.filter(x => x.name !== 'Alice')
  t('off the board (removed, or opted out): gone', V.view('Alice').code === 404)
  t('publicStore refuses what is not a store', publicStore('{"x":1}') === null && publicStore('nope') === null)
}

console.log('-- the visited slot in paper.js: in memory, read-only --')
{
  const mem = new Map()
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) }
  const P = await import('../../src/paper.js')
  P.setPaperMarks({ BTC: '100000' })
  P.setPaperSlot('main'); P.paperStore(); P.paperSave()
  const before = new Map(mem)
  t('unknown until a store is given', !P.paperSlotKnown(P.PAPER_VISIT))
  P.setPaperVisit(JSON.parse(store()))
  P.setPaperSlot(P.PAPER_VISIT)
  t('then it is the account shown', P.paperVisiting() && P.paperStore().balance === 900 && P.paperPerpState().assetPositions.length === 1)
  t('its equity reads at the live mark (a long in profit is worth more than its cash)', P.paperEquity() > 900, P.paperEquity())
  t('it has no store key: nothing to sync or lease', P.paperStoreKey() === null)
  const o = P.paperOrder({ orders: [{ a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Ioc' } } }] }, 'BTC')
  t('an order is refused', /read-only/.test(JSON.stringify(o)), o)
  t('so are cancel, leverage, margin, deposit and withdraw', /read-only/.test(JSON.stringify([P.paperCancel(7), P.paperSetLeverage('BTC', 5), P.paperAdjustMargin('BTC', 1, true), P.paperDeposit(100), P.paperWithdraw(1)])))
  t('it is never advanced here', P.paperTick().length === 0 && P.paperAccrueFunding(true).length === 0)
  P.paperReset(); P.paperSave()
  t('reset and save write nothing, anywhere', JSON.stringify([...mem]) === JSON.stringify([...before]) && P.paperStore().balance === 900)
  P.setPaperSlot('main')
  t('leaving it writes nothing either', JSON.stringify([...mem]) === JSON.stringify([...before]))
  P.setPaperVisit(null)
  t('and once taken away it is no account at all', !P.paperSlotKnown(P.PAPER_VISIT))
}

console.log('-- wiring --')
{
  const sp = fs.readFileSync('serve-prod.js', 'utf8'), cli = fs.readFileSync('src/main.js', 'utf8')
  t('served by serve-prod (no bot restart), reading the board file it never writes', sp.includes("url === '/paper-view' || url === '/paper-view/link'") && sp.includes("readFileSync(join(__dirname, 'leaderboard-paper.json'), 'utf8')"))
  t('the owner\'s app links after each board post', cli.includes('if (r?.ok) { _lbPaperSynced(slot, Date.now(), key); _pvLink(slot, name) }'))
  t('a visited account sends no alerts and settles nothing', cli.includes('if (!isPaper() || paperVisiting()) return') && cli.includes('if (!isPaper() || paperVisiting() ||'))
  t('and is never restored on reload', cli.includes("if (paperSlot() !== PAPER_VISIT) { try { localStorage.setItem('hliq_paper_slot', paperSlot()) } catch {} }"))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
