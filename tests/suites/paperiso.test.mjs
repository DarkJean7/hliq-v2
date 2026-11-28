// Isolated margin in the paper engine.
//
// "add isolated margin to the paper engine": every paper position opened cross whatever was
// picked, and some HIP-3 markets allow nothing BUT isolated. The mode now rides on the leverage
// call (HL's updateLeverage carries isCross), is kept with the account between server calls, and
// an isolated position keeps its profit to itself and cannot be saved by — or drag down — the
// cross account. Driven through the real paper host.
import fs from 'fs'
import os from 'os'
import { join } from 'path'
import { createPaperHost } from '../../src/paperhost.js'

let pass = 0, fail = 0
const t = (n, got, want = true) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++; console.log(ok ? '  PASS' : '  FAIL', n, ok ? '' : `→ ${JSON.stringify(got)} (wanted ${JSON.stringify(want)})`) }
const r2 = (x) => Math.round(x * 100) / 100

const dir = fs.mkdtempSync(join(os.tmpdir(), 'paperiso-'))
const host = createPaperHost({ dir })
const secret = 'a'.repeat(64)
const assets = { ISO: { index: 0, szDecimals: 3, maxLeverage: 10 }, CRS: { index: 1, szDecimals: 3, maxLeverage: 10 } }
const market = (iso, crs) => ({ marks: { ISO: String(iso), CRS: String(crs) }, assets, funding: {} })
const buy = (P, coin, sz, px) => P.paperOrder({ orders: [{ a: 0, b: true, p: px * 1.1, s: sz, r: false, t: { limit: { tif: 'Ioc' } } }] }, coin)?.response?.data?.statuses?.[0]
const pos = (P, coin) => P.paperPerpState().assetPositions.map(a => a.position).find(p => p.coin === coin)

try {
  // The mode is set in one call and the order placed in the next, as the server sees them.
  host.withStore(secret, 'iso', market(100, 100), (P) => { P.paperSetLeverage('ISO', 5, false); P.paperSetLeverage('CRS', 5, true) })
  host.withStore(secret, 'iso', market(100, 100), (P) => { buy(P, 'ISO', 2, 100); buy(P, 'CRS', 2, 100) })
  const s1 = host.withStore(secret, 'iso', market(100, 100), (P) => ({ iso: pos(P, 'ISO')?.leverage?.type, crs: pos(P, 'CRS')?.leverage?.type, free: P.paperWithdrawable() }))
  t('isCross:false opens isolated, and it is remembered between calls', [s1.iso, s1.crs], ['isolated', 'cross'])

  // ISO doubles. Its profit is its own: free margin does not grow by it (CRS flat).
  const s2 = host.withStore(secret, 'iso', market(200, 100), (P) => ({ free: P.paperWithdrawable(), eq: P.paperEquity() }))
  t('an isolated position\'s profit does not free margin for anything else', r2(s2.free), r2(s1.free))
  t('…but it is in the account\'s value', s2.eq > s1.free + 150)

  // A cross position winning DOES free margin, as before.
  const s3 = host.withStore(secret, 'iso', market(100, 150), (P) => P.paperWithdrawable())
  t('a cross position\'s profit frees margin, as before', s3 > s1.free + 50)

  // Back to cross: the next position opens cross again.
  host.withStore(secret, 'iso2', market(100, 100), (P) => { P.paperSetLeverage('ISO', 3, false); P.paperSetLeverage('ISO', 3, true); buy(P, 'ISO', 1, 100) })
  t('setting cross again opens cross', host.withStore(secret, 'iso2', market(100, 100), (P) => pos(P, 'ISO')?.leverage?.type), 'cross')
  t('the default, with no mode given, is cross', host.withStore(secret, 'iso3', market(100, 100), (P) => { P.paperSetLeverage('CRS', 2); buy(P, 'CRS', 1, 100); return pos(P, 'CRS')?.leverage?.type }), 'cross')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}

// The paths that set it.
const src = (f) => fs.readFileSync(f, 'utf8')
t('the app\'s paper orders pass the picked mode', src('src/trading.js').includes('paperSetLeverage(coin, leverage, !isIsolated)'))
t('the server\'s paper exchange takes isCross from updateLeverage', src('src/paperexchange.js').includes('P.paperSetLeverage(coin, a.leverage, a.isCross !== false)'))
t('the mode is kept with the account on the server', src('src/paperhost.js').includes('rec.piso = {') && src('src/paperhost.js').includes('P.setPaperPendingIso?.(rec.piso?.[slot] ?? {})'))
t('Bot Pit bots open isolated where a market forbids cross', src('src/agentrunner.js').includes('P.paperSetLeverage(w.coin, lev, !asset.isolatedOnly)') && src('src/paperhost.js').includes("u.marginMode === 'noCross'"))
t('cross liquidation counts only what backs the cross positions', /if \(paperCrossEquity\(\) < maint\)/.test(src('src/paper.js')))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
