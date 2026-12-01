// Trade Journal (src/journal.js): "yes build the trade journal". Fills in, round trips out, and
// the review's tallies. The rules most worth pinning are the "unknown is not empty" ones: a
// trade we did not see open is left out, a call not logged is null, not neutral.
import fs from 'node:fs'
import { roundTrips, roundTripsByAccount, excursions, chartInterval, oracleSide, review, notesKey, holdBucket, TAGS } from '../../src/journal.js'
import { callAt, emptyLog } from '../../src/outlooklog.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 400)))
const near = (a, b, e = 1e-6) => Math.abs(a - b) <= e * Math.max(1, Math.abs(b))
const H = 3600e3, D = 24 * H
let tid = 0
// A fill as Hyperliquid sends it: side B/A, sizes as strings, the position BEFORE it.
const F = (coin, side, sz, px, start, time, { closedPnl = 0, fee = 0, oid = ++tid } = {}) =>
  ({ coin, side, sz: String(sz), px: String(px), startPosition: start == null ? undefined : String(start), time, closedPnl: String(closedPnl), fee: String(fee), oid, tid: ++tid })

console.log('\n-- round trips: flat to flat --')
{
  const fs_ = [
    F('ETH', 'B', 1, 100, 0, 1000, { fee: 0.05 }),
    F('ETH', 'B', 1, 110, 1, 2000, { fee: 0.05 }),                  // adds: entry 105
    F('ETH', 'A', 1, 120, 2, 3000, { closedPnl: 15, fee: 0.06 }),  // half off
    F('ETH', 'A', 1, 90, 1, 4000, { closedPnl: -15, fee: 0.05 }),  // flat
  ]
  const [tr] = roundTrips(fs_, { acct: '0xabc' })
  t('one trade, not four fills or four orders', roundTrips(fs_).length === 1)
  t('long, from the first fill to the one that went flat', tr.side === 1 && tr.t0 === 1000 && tr.t1 === 4000)
  t('entry is the average of the adds, exit of the exits', near(tr.entryPx, 105) && near(tr.exitPx, 105))
  t('size is the largest it got', tr.maxSz === 2 && near(tr.maxNotional, 220))
  t('pnl is closed PnL less every fee', near(tr.gross, 0) && near(tr.fees, 0.21) && near(tr.pnl, -0.21))
  t('id is account, coin and opening time', tr.id === '0xabc|ETH|1000')
  t('a trade still open is not written up', roundTrips(fs_.slice(0, 3)).length === 0)
}
{
  // A flip: short 2, then buy 3 → the short closes and a long of 1 opens, its share of the fee with it.
  const fs_ = [F('BTC', 'A', 2, 100, 0, 1), F('BTC', 'B', 3, 90, -2, 2, { closedPnl: 20, fee: 0.3 }), F('BTC', 'A', 1, 95, 1, 3, { closedPnl: 5, fee: 0.1 })]
  const ts = roundTrips(fs_)
  t('a flip through zero closes one trade and opens the next', ts.length === 2 && ts[0].side === -1 && ts[1].side === 1, ts)
  t('the fee is split between them by size', near(ts[0].fees, 0.2) && near(ts[1].fees, 0.1 + 0.1), ts.map(x => x.fees))
  t('the new trade enters at the flip price', near(ts[1].entryPx, 90) && ts[1].t0 === 2)
}
{
  const midway = [F('SOL', 'A', 5, 20, 5, 1, { closedPnl: 10 }), F('SOL', 'B', 2, 19, 0, 2), F('SOL', 'A', 2, 21, 2, 3, { closedPnl: 4 })]
  const ts = roundTrips(midway)
  t('a position already open when the history starts is left out (its entry is unknown)', ts.length === 1 && ts[0].t0 === 2, ts)
  const gap = [F('SOL', 'B', 1, 20, 0, 1), F('SOL', 'B', 1, 21, null, 2), F('SOL', 'A', 2, 22, 2, 3, { closedPnl: 3 })]
  t('a fill with no startPosition stops the walk for that coin, rather than guessing', roundTrips(gap).length === 0)
  t('spot is not a round trip here', roundTrips([F('@107', 'B', 1, 1, 0, 1), F('@107', 'A', 1, 2, 1, 2)]).length === 0)
  t('parsed fills (BUY/SELL) read the same as raw ones', roundTrips([{ coin: 'X', side: 'BUY', sz: 1, px: 1, startPosition: '0', time: 1 }, { coin: 'X', side: 'SELL', sz: 1, px: 2, startPosition: '1', time: 2, closedPnl: 1 }]).length === 1)
}

console.log('\n-- All Accounts: per wallet --')
{
  // "make trade journal work in all accounts". Two wallets long ETH at once: walked as one, the
  // first close would read as a partial and neither trade would ever finish.
  const A = '0x' + 'a'.repeat(40), B = '0x' + 'B'.repeat(40)
  const w = (f, addr, label) => ({ ...f, _acctAddr: addr, _acct: label })
  const fs_ = [
    w(F('ETH', 'B', 1, 100, 0, 1000), A, 'Main'),
    w(F('ETH', 'B', 2, 101, 0, 1500), B, 'Bot'),
    w(F('ETH', 'A', 1, 110, 1, 2000, { closedPnl: 10 }), A, 'Main'),
    w(F('ETH', 'A', 2, 99, 2, 3000, { closedPnl: -4 }), B, 'Bot'),
    F('ETH', 'B', 1, 1, 0, 1),   // whose? not said: left out
  ]
  const ts = roundTripsByAccount(fs_)
  t('each wallet\'s position is its own trade', ts.length === 2 && ts[0].pnl === 10 && ts[1].pnl === -4, ts)
  t('labelled with its wallet, id keyed by it (lower case)', ts[0].acctLabel === 'Main' && ts[1].acct === B.toLowerCase() && ts[1].id.startsWith(B.toLowerCase() + '|'))
  t('walked as one, they would not close', roundTrips(fs_.slice(0, 4)).length < 2)
  t('oldest close first, as roundTrips', ts[0].t1 < ts[1].t1)
}

console.log('\n-- how far it went for and against --')
{
  const long = { side: 1, t0: 0, t1: 3 * H, entryPx: 100, maxSz: 2, pnl: -4, fees: 0.2 }
  const cs = [{ t: 0, h: 104, l: 99, ms: H }, { t: H, h: 106, l: 97, ms: H }, { t: 2 * H, h: 101, l: 96, ms: H }, { t: 9 * H, h: 200, l: 1, ms: H }]
  const x = excursions(long, cs)
  t('a long: worst is the lowest low, best the highest high, while it was open only', near(x.mae, -4) && near(x.mfe, 6), x)
  t('in dollars at its largest size', near(x.maeUsd, -8) && near(x.mfeUsd, 12))
  t('gave back: the best it was worth less what it closed at', near(x.gaveBack, 16))
  t('in profit at one point, closed at a loss', x.greenThenRed === true)
  const short = { ...long, side: -1, pnl: 3 }
  const y = excursions(short, cs)
  t('a short is the mirror', near(y.mae, -6) && near(y.mfe, 4) && y.greenThenRed === false)
  t('no candles: unknown, not zero', excursions(long, []) === null)
}

console.log('\n-- the chart\'s candles --')
{
  const now = Date.UTC(2026, 10, 30)
  t('a short recent trade: 5-minute', chartInterval({ t0: now - D, t1: now - D + 2 * H }, now) === '5m')
  t('a two-week swing: hourly', chartInterval({ t0: now - 20 * D, t1: now - 10 * D }, now) === '4h' || chartInterval({ t0: now - 20 * D, t1: now - 13 * D }, now) === '1h')
  t('never finer than Hyperliquid still keeps: a 1h scalp from 30 days ago is 15-minute', chartInterval({ t0: now - 30 * D, t1: now - 30 * D + H }, now) === '15m')
}

console.log('\n-- the Oracle at entry --')
{
  const tr = { side: 1 }
  t('with, against, no lean, unknown', oracleSide(tr, { score: 40 }) === 'with' && oracleSide(tr, { score: -30 }) === 'against' && oracleSide(tr, { score: 10 }) === 'neutral' && oracleSide(tr, null) === null)
  const log = emptyLog()
  log.entries.push({ coin: 'ETH', hours: 24, score: 35, lean: 'up', t: 10 * H, px: 1 }, { coin: 'ETH', hours: 24, score: -20, lean: 'down', t: 14 * H, px: 1 }, { coin: 'ETH', hours: 4, score: 90, t: 15 * H, px: 1 })
  t('the call in force: the latest at or before the moment, at that horizon', callAt(log, 'ETH', 24, 15 * H)?.score === -20 && callAt(log, 'ETH', 24, 12 * H)?.score === 35)
  t('none logged near then: null, not a neutral call', callAt(log, 'ETH', 24, 40 * H) === null && callAt(log, 'BTC', 24, 15 * H) === null)
  const srv = fs.readFileSync('serve-prod.js', 'utf8')
  t('the server answers it, read-only, for up to 60 trades at once', srv.includes("if (url === '/outlook-at')") && srv.includes('.slice(0, 60)') && srv.includes('callAt(log, a.coin, hours, a.t)'))
  t('and the dev server has its twin', fs.readFileSync('vite.config.js', 'utf8').includes("path === '/outlook-at'"))
}

console.log('\n-- the review --')
{
  const now = 100 * D
  const tr = (id, pnl, t0, t1, side = 1) => ({ id, pnl, t0, t1, side, fees: 0.1 })
  const trades = [tr('a', 50, now - 5 * D, now - 5 * D + 30 * 60e3), tr('b', -80, now - 3 * D, now - 3 * D + 3 * H), tr('c', 20, now - 2 * D, now - 2 * D + 10 * H), tr('old', 999, now - 40 * D, now - 39 * D)]
  const notes = { a: { tags: ['breakout'] }, b: { tags: ['revenge'] }, c: { tags: ['breakout', 'plan'] } }
  const calls = { a: { score: 50 }, b: { score: -60 }, c: null }
  const ex = { a: { greenThenRed: false }, b: { greenThenRed: true } }
  const R = review(trades, { from: now - 7 * D, to: now, notes, calls, ex })
  t('only trades closed in the period', R.n === 3 && near(R.all.pnl, -10))
  t('by tag: a trade counts under each of its tags', R.byTag.breakout.n === 2 && near(R.byTag.breakout.pnl, 70) && near(R.byTag.revenge.pnl, -80))
  t('by the Oracle: with, against, and unknown kept apart', R.byOracle.with.n === 1 && R.byOracle.against.n === 1 && R.byOracle.unknown.n === 1)
  t('by hold time', R.byHold['<1h'].n === 1 && R.byHold['1–6h'].n === 1 && R.byHold['6–24h'].n === 1)
  t('green then red, out of those that could be measured', R.greenRed === 1 && R.measured === 2)
  t('hold buckets', holdBucket(59 * 60e3) === '<1h' && holdBucket(2 * D) === '>1d')
  t('eight tags, including the honest ones', TAGS.length === 8 && TAGS.some(g => g.id === 'revenge') && TAGS.some(g => g.id === 'fomo'))
}

console.log('\n-- where tags and notes are kept --')
{
  t('per wallet', notesKey({ addr: '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01' }) === 'hliq_journal_0xabcdef0123456789abcdef0123456789abcdef01')
  t('per paper account', notesKey({ paperSlot: 'main' }) === 'hliq_journal_paper_main')
  t('the combined view\'s sentinel is refused, never made into a key', notesKey({ addr: '__all_accounts__' }) === null && notesKey({}) === null)
}

console.log('\n-- the screen --')
{
  const v = fs.readFileSync('src/journalview.js', 'utf8')
  t('it never reads the app\'s state', !/\bstate\./.test(v))
  // Was "pick one account" until "make trade journal work in all accounts".
  t('the combined view is walked per wallet, not refused', v.includes('roundTripsByAccount(ctx.fills)') && !v.includes('The journal is per account'))
  t('a trade\'s notes are saved under its own wallet, never the sentinel', v.includes("const addr = String(J.sel ?? '').split('|')[0], k = notesKey({ addr })") && v.includes("id.startsWith(addr + '|')"))
  t('reads go through the metered client', v.includes('infoClient.candleSnapshot({ coin: hip3Original(coin)'))
  t('a HIP-3 coin is asked for by its exchange name', v.includes('hip3Original(tr.coin)'))
  const m = fs.readFileSync('src/main.js', 'utf8')
  t('main.js hands it the account and the fills, loaded on demand', m.includes("window.__openJournal = (host = null) => import('./journalview.js')") && m.includes('fills: state.fills ?? []'))
  const h = fs.readFileSync('index.html', 'utf8')
  // Desktop opened it over the page until "make the infinite forest and the trade journal match the
  // size of the other tabs in desktop": the menu and the sidebar now switch to its tab; the phone's
  // More still opens it full screen.
  t('full screen from the phone\'s More', (h.match(/window\.__openJournal\(\)/g) ?? []).length === 1)
  t('a tab on desktop: the menu and the sidebar', /onclick="switchTab\('journal',this\)">Trade Journal/.test(h) && h.includes(`onclick="switchTab('journal',null);setSidebarActive(this)"`) && h.includes('id="tab-journal"'))
  t('mounted in its own pane, never the phone\'s container', m.includes("if (name === 'journal') window.__openJournal(document.getElementById('deskJournal'))"))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
