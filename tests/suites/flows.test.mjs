// Research → Whale Flows: the maths (src/flowcalc.js), the curated on-chain list (src/btcknown.js),
// the server round (serve-prod /whale-flows) and the wiring. "do 3 and 2, put it in research".
import fs from 'node:fs'
import { snapOf, addSnap, hlFlows, byCoin, btcTxDelta, btcFlows, HOUR, KEEP_MS, DENSE_MS } from '../../src/flowcalc.js'
import { BTC_KNOWN } from '../../src/btcknown.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x).slice(0, 300)))
const now = 1_800_000_000_000

console.log('-- Hyperliquid: positions → net flow --')
const cs = { assetPositions: [{ position: { coin: 'BTC', szi: '-2', positionValue: '100000' } }, { position: { coin: 'ETH', szi: '0', positionValue: '0' } }, { position: { coin: 'HYPE', szi: '1000', positionValue: '40000' } }] }
const s = snapOf(cs)
t('a snapshot: signed size and price per coin, flat ones left out', JSON.stringify(s) === JSON.stringify({ BTC: [-2, 50000], HYPE: [1000, 40] }), s)
const snaps = [[now - 30 * HOUR, { BTC: [-2, 48000] }], [now - 24 * HOUR - 5 * 60e3, { BTC: [-2, 49000], HYPE: [500, 38] }], [now - HOUR, { BTC: [-3, 50000] }], [now, { BTC: [-5, 50000], ETH: [10, 2000] }]]
const f = hlFlows(snaps, now)['24h']
t('the baseline is the last snapshot by the window\'s start, not the first inside it', f.from === now - 24 * HOUR - 5 * 60e3 && !f.partial, f)
t('shorter is net sold, at the current price', f.coins.find(c => c.coin === 'BTC').usd === -150000)
t('a position closed out counts at its last price; a new one counts in full', f.coins.find(c => c.coin === 'HYPE').usd === -500 * 38 && f.coins.find(c => c.coin === 'ETH').usd === 20000)
t('largest first, and the net is the sum', f.coins[0].coin === 'BTC' && f.net === -150000 - 19000 + 20000)
const young = hlFlows([[now - 3 * HOUR, { BTC: [1, 50000] }], [now, { BTC: [2, 50000] }]], now)
t('not watched long enough: partial, from the first snapshot', young['24h'].partial && young['24h'].from === now - 3 * HOUR && young['7d'].partial)
t('one snapshot: null, not "no change"', hlFlows([[now, { BTC: [1, 1] }]], now) === null && hlFlows(null, now) === null)
const bc = byCoin([{ flows: { '24h': f, '7d': null } }, { flows: { '24h': { coins: [{ coin: 'BTC', dSz: 1, usd: 50000 }] } } }])
t('by coin: summed across accounts, with how many bought and sold', bc['24h'][0].coin === 'BTC' && bc['24h'][0].usd === -100000 && bc['24h'][0].buyers === 1 && bc['24h'][0].sellers === 1, bc)

console.log('-- snapshots are thinned --')
let list = []
for (let h = 0; h < 10 * 24 * 4; h++) { const tt = now - 10 * 24 * HOUR + h * 15 * 60e3; list = addSnap(list, tt, { BTC: [h, 1] }, tt) }
const ref = list.at(-1)[0]   // the last round's clock, which is what it thinned against
const dense = list.filter(x => ref - x[0] <= DENSE_MS).length, old = list.filter(x => ref - x[0] > DENSE_MS)
t('every snapshot of the last 48 h, hourly before, nothing past 8 days', dense >= 48 * 4 && old.every((x, i, a) => !i || x[0] - a[i - 1][0] >= HOUR - 1) && list.every(x => ref - x[0] <= KEEP_MS), { dense, old: old.length, n: list.length })

console.log('-- on-chain BTC --')
const A = 'bc1qtest'
const tx = (time, vin, vout) => ({ status: { confirmed: true, block_time: time / 1000 }, vin: vin.map(([a, v]) => ({ prevout: { scriptpubkey_address: a, value: v } })), vout: vout.map(([a, v]) => ({ scriptpubkey_address: a, value: v })) })
t('a transaction\'s effect: received less spent, its change coming back counted', btcTxDelta(tx(now, [[A, 10e8]], [['x', 7e8], [A, 2.9e8]]), A) === -7.1e8)
const txs = [tx(now - HOUR, [], [[A, 5e8]]), tx(now - 2 * HOUR, [[A, 3e8]], [['x', 3e8]]), tx(now - 3 * 24 * HOUR, [], [[A, 1e8]]), { status: { confirmed: false }, vin: [], vout: [[A, 9e8]] }]
const bf = btcFlows(txs, A, now, true)
t('24h: in, out and net in BTC, unconfirmed ignored', bf['24h'].in === 5 && bf['24h'].out === 3 && bf['24h'].net === 2 && bf['24h'].txs === 2, bf)
t('7d includes the older one', bf['7d'].net === 3 && !bf['7d'].partial)
t('a walk that stopped short: a window past its oldest transaction is partial', btcFlows(txs, A, now, false)['7d'].partial && !btcFlows(txs, A, now, false)['24h'].partial)

console.log('-- the curated list --')
t('every on-chain entry is a full address with a named source and a note', BTC_KNOWN.length > 0 && BTC_KNOWN.every(k => /^(bc1[a-z0-9]{39,59}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(k.addr) && !k.addr.includes('…') && k.src && /^https:\/\//.test(k.url) && k.note))
t('no hot wallets and no ETFs (truncated or rotating)', BTC_KNOWN.every(k => !/hot|ETF/i.test(k.tag)))

console.log('-- the server --')
const sp = fs.readFileSync(new URL('../../serve-prod.js', import.meta.url), 'utf8')
t('/whale-flows: 503 with nulls until the first round, not empty rows', sp.includes("if (url === '/whale-flows')") && sp.includes(`'{"hl":null,"btc":null}'`))
t('on a timer, not on demand: a 24h flow needs a snapshot from 24h ago', /setInterval\(\(\) => \{ flowsRefresh\(\) \}/.test(sp))
t('one worker fetches (lock), and the in-flight guard resets', sp.includes('FLOWS_LOCK') && sp.includes('})().finally(() => { flowsInflight = null;'))
t('Hyperliquid half: one clearinghouseState per account, paced, stops at a 429', sp.includes("popInfo({ type: 'clearinghouseState', user: addr })") && sp.includes('await flowsSleep(POP_GAP)') && /if \(e\.rateLimited\) \{ for \(const k of KNOWN\.slice\(i\)\)/.test(sp))
t('on-chain half: mempool.space, paged, partial when it stops short', sp.includes("fetch('https://mempool.space/api' + path") && sp.includes('FLOWS_BTC_PAGES') && sp.includes('btcFlows(txs, k.addr, Date.now(), complete)'))
t('a failed read keeps the last figure, marked stale', sp.includes('rows[k.addr] = { ...rows[k.addr], stale: true }') && sp.includes('stale: failed.has(k.addr)'))

console.log('-- the view and its wiring --')
const v = fs.readFileSync(new URL('../../src/flowsview.js', import.meta.url), 'utf8')
const m = fs.readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8')
const h = fs.readFileSync(new URL('../../index.html', import.meta.url), 'utf8')
t('the page says net flow, not sales, before any figure', v.indexOf("'Net flow, not sales.'") > 0 && v.indexOf("'Net flow, not sales.'") < v.indexOf('hlHtml() + btcHtml()'))
t('Research on desktop: menu item and its pane', h.includes(`switchTab('flows',this)">Whale Flows</button>`) && h.includes('<div id="deskFlows"></div>') && m.includes("if (name === 'flows') window.__openFlows(document.getElementById('deskFlows'))"))
t('Research on the phone: in the More drawer', /window\.__openFlows\(\)"><svg[^]*?Whale Flows<\/button>/.test(h))
t('lazy-loaded, handed what it needs and never state', m.includes("window.__openFlows = (host = null) => import('./flowsview.js')") && !/\bstate\./.test(v))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
