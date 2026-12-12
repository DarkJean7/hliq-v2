// The Trade tab's suggestion (src/tradesuggest.js) and the open interest it reads (src/oipulse.js).
// "lets also update the signals card to be more relevant. i want for it to literally give me
// suggestion. for that it may require new data".
import fs from 'fs'
import { rowsOf, addSample, change, flowOf, seriesFor, OI_KEEP_MS } from '../../src/oipulse.js'
import { suggest, actionOf, pctile, rsi, suggestHtml } from '../../src/tradesuggest.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))
const H = 3600e3

console.log('-- open interest, sampled --')
const pair = [{ universe: [{ name: 'BTC' }, { name: 'OLD', isDelisted: true }, { name: 'BAD' }] },
  [{ openInterest: '100', markPx: '50000', funding: '0.00001' }, { openInterest: '5', markPx: '1' }, { openInterest: 'x', markPx: '1' }]]
const rows = rowsOf(pair)
t('a row per live market, delisted and unparseable ones skipped', rows.length === 1 && rows[0].coin === 'BTC', rows)
let st = addSample(null, 0, [{ coin: 'BTC', oi: 100, px: 100, funding: 0 }])
st = addSample(st, 5 * 60e3, [{ coin: 'BTC', oi: 101, px: 100, funding: 0 }])
t('a second reading inside half an interval replaces the first', st.coins.BTC.length === 1 && st.coins.BTC[0][1] === 101, st.coins.BTC)
for (let h = 1; h <= 80; h++) st = addSample(st, h * H, [{ coin: 'BTC', oi: 100 + h, px: 100 + h / 10, funding: 0 }])
t('only three days are kept', st.coins.BTC[0][0] >= 80 * H - OI_KEEP_MS, st.coins.BTC[0])
const c24 = change(st.coins.BTC, 24)
t('a 24h change compares with the reading a day back', Math.abs(c24.oiPct - ((180 / 156 - 1) * 100)) < 1e-6, c24)
t('no reading that old: unknown, not zero', change(st.coins.BTC.slice(-3), 24) === null)
t('price up, OI up: new positions', flowOf({ oiPct: 3, pxPct: 2 }) === 'newLongs')
t('price up, OI down: shorts covering', flowOf({ oiPct: -3, pxPct: 2 }) === 'covering')
t('price down, OI up: new shorts', flowOf({ oiPct: 3, pxPct: -2 }) === 'newShorts')
t('price down, OI down: longs giving up', flowOf({ oiPct: -3, pxPct: -2 }) === 'capitulation')
t('small moves are quiet', flowOf({ oiPct: 0.2, pxPct: 0.1 }) === 'quiet')
t('the endpoint thins to one reading per half hour or wider, newest kept', (() => { const s = seriesFor(st, 'BTC'); return s.at(-1) === st.coins.BTC.at(-1) })())
t('a market never sampled is null, not empty', seriesFor(st, 'NOPE') === null)
const op = fs.readFileSync('src/oipulse.js', 'utf8')
t('OI is kept in the coin\'s units, so a rally alone does not read as OI up', /Base units change only when positions do/.test(op))

console.log('-- the pieces --')
t('percentile needs a day of readings', pctile([1, 2, 3], 2) === null)
t('percentile of the lowest is 0', pctile(Array.from({ length: 30 }, (_, i) => i), 0) === 0)
t('RSI of a steady climb is 100', rsi(Array.from({ length: 40 }, (_, i) => i + 1)) === 100)

console.log('-- the suggestion --')
// A steady rise with ordinary hourly noise (about 2% a day), so a normal day is not "extended".
let lv = 0
const climb = Array.from({ length: 400 }, (_, i) => 100 * Math.exp(lv += 0.001 + 0.006 * Math.sin(i * 2.1)))
const fall = climb.map((_, i) => climb[climb.length - 1 - i])
const fund = (now) => ({ now, hist: Array.from({ length: 300 }, (_, i) => (i % 10) * 1e-5) })
const setup = { active: 'long', long: { entry: 99, stop: 97, t1: 106, rr: 3.5 }, short: { entry: 110, stop: 113, t1: 101, rr: 3 } }
const up = suggest({ closes: climb, price: climb.at(-1), funding: fund(0), oi: { d24: { oiPct: 4, pxPct: 3 }, flow24: 'newLongs' }, oracle: { h24: { score: 70 } }, setup })
t('trend, demand, a short crowd, the Oracle and support all agree: lean long', up.verdict === 'long', up)
t('with high confidence', up.confidence === 'high', up.confidence)
t('at support, the action is to open now at the long plan', up.action.kind === 'now' && up.action.plan === setup.long, up.action)
const dn = suggest({ closes: fall, price: fall.at(-1), funding: fund(9e-5), oi: { d24: { oiPct: 4, pxPct: -3 }, flow24: 'newShorts' }, oracle: { h24: { score: -70 } }, setup: { ...setup, active: 'short' } })
t('the mirror image leans short', dn.verdict === 'short', dn)
const none = suggest({ closes: climb, price: climb.at(-1) })
t('missing inputs are listed as unknown, not scored', none.factors.filter(f => !f.known).map(f => f.id).sort().join() === 'crowd,levels,oi,oracle', none.factors)
t('with fewer than four inputs, it is less sure', none.confidence !== 'high')
t('too few candles: no suggestion at all', suggest({ closes: [1, 2, 3] }) === null)
t('funding loading, failed, and spot say different things',
  new Set([undefined, null, 'none'].map(f => suggest({ closes: climb, funding: f }).factors.find(x => x.id === 'crowd').text)).size === 3)

console.log('-- what to do --')
t('holding the same side: hold', actionOf('long', setup, { side: 'long' }).kind === 'hold')
t('signals against the position: say so', actionOf('short', setup, { side: 'long' }).kind === 'against')
t('mixed while holding: keep it, do not add', actionOf('wait', setup, { side: 'long' }).kind === 'holdNoAdd')
t('a hedge is not a side to advise on', actionOf('long', setup, { side: 'long', hedged: true }).kind === 'now')
t('not at the level: wait for the pullback', actionOf('long', { ...setup, active: null }, null).kind === 'pullback')
// Was: stretched → always "pullback". That told a user "not here" with price on the entry
// (76.515 vs 76.518); at the level a stretched move now reads "now, but smaller".
t('stretched at the level: open smaller, not "wait"', actionOf('long', setup, null, true).kind === 'atStretched')
t('stretched away from the level: wait for the pullback', actionOf('long', { ...setup, active: null }, null, true, setup.long.entry * 1.05).kind === 'pullback')
t('price on the entry with no active zone: "now", never "not here"', actionOf('short', { ...setup, active: null }, null, false, setup.short.entry * 0.9999).kind === 'now')
t('price on the entry, stretched: "now, but smaller"', actionOf('short', { ...setup, active: null }, null, true, setup.short.entry).kind === 'atStretched')
t('the stretched text says go smaller and gives the levels', /go smaller: entry/.test(suggestHtml({ verdict: 'short', score: -40, confidence: 'medium', factors: [], risks: [], action: { kind: 'atStretched', side: 'short', plan: setup.short } }, { T: (e) => e, fmtPx: (x) => String(x), esc: (x) => x })))
t('no plan on that side: says there is no level for a stop', actionOf('long', {}, null).kind === 'noLevel')
const html = suggestHtml(up, { T: (en) => en, fmtPx: (x) => String(x), esc: (s) => String(s) })
t('the card names the plan\'s numbers', html.includes('entry 99, stop 97, target 106 (R:R 3.5)'), html.slice(0, 300))
t('and says it is not financial advice', /Not financial advice/.test(html))

console.log('-- the bar carries a scale, so it cannot be read as confidence --')
const bar = (score, confidence) => suggestHtml({ verdict: score > 0 ? 'long' : 'short', score, confidence,
  factors: [], risks: [], inds: [], action: { kind: 'wait' } }, { T: (en) => en, fmtPx: (x) => String(x), esc: (s) => String(s) })
const dot = (h) => parseFloat(h.match(/class="ts-bar"[\s\S]*?left:([\d.]+)%/)?.[1])
t('the score is printed beside the chip, signed', /<span class="ts-score [^"]*">\+42<\/span>/.test(bar(42, 'medium')), bar(42, 'medium').slice(0, 300))
t('a negative one too, without a plus', /<span class="ts-score [^"]*">-42<\/span>/.test(bar(-42, 'medium')))
t('the bar has a zero mark, so a dot past the middle is not "nearly full"', /<div class="ts-bar"[^>]*><i class="ts-mid"><\/i>/.test(bar(42, 'medium')))
// This is the reported case: +42 is 71% along, and the chip says medium. Both are correct, and
// with the number and the zero tick on screen they can no longer be confused for each other.
t('+42 sits at 71% of the bar and still reads medium', dot(bar(42, 'medium')) === 71 && /c-medium/.test(bar(42, 'medium')), dot(bar(42, 'medium')))
t('zero sits on the mark', dot(bar(0, 'low')) === 50, dot(bar(0, 'low')))
t('and the extremes reach the ends', dot(bar(100, 'high')) === 100 && dot(bar(-100, 'high')) === 0)

console.log('-- wiring --')
const tb = fs.readFileSync('src/tradebrief.js', 'utf8')
t('Signals is drawn above Analysis', tb.includes('el.innerHTML = signalsHtml(sig, sg) + analysisHtml()'))
t('the suggestion opens the Signals card', /suggestHtml\(sg, \{[^}]*\}\)\}\s*<div class="tb-perf">/.test(tb))
t('and is told whether a plan can be placed', /suggestHtml\(sg, \{[^}]*exec: !!ctx\.exec[^}]*\}\)/.test(tb))
const main = fs.readFileSync('src/main.js', 'utf8')
t('funding history goes through the metered client and waits out a rate limit', /if \(stale && !hit\?\.busy && !_hlLimited\(\)\) \{[\s\S]{0,200}infoClient\.fundingHistory/.test(main))
const srv = fs.readFileSync('serve-prod.js', 'utf8')
t('the server samples OI on a timer, one worker at a time', /function oipRefresh\(\)[\s\S]{0,800}OIP_LOCK/.test(srv) && /setInterval\(\(\) => \{ oipRefresh\(\) \}/.test(srv))
t('and serves it with the Oracle\'s calls at /coin-pulse', /url === '\/coin-pulse'/.test(srv))
// Oil's 24h call was seven hours old, and callAt()'s five-hour window said there was none.
t('the Oracle\'s newest call counts for twelve hours, not one cadence slot', /url === '\/coin-pulse'[\s\S]{0,1600}now - e\.t <= 12 \* 3600e3/.test(srv))
const now0 = Date.now()
const aged = suggest({ closes: climb, oracle: { h24: { score: 16, t: now0 - 7 * 3600e3 } }, now: now0 })
t('an older call says how old', /Oracle 24h call: \+16 \(up, 7h ago\)/.test(aged.factors.find(x => x.id === 'oracle').text), aged.factors)
const early = suggest({ closes: climb, oi: { d24: null, d4: null, since: now0 - 35 * 60e3 }, now: now0 })
t('open interest not ready says when it will be', /recording since 35 min ago\. The first read is ready in about 4h/.test(early.factors.find(x => x.id === 'oi').text), early.factors)
const never = suggest({ closes: climb, oi: null, now: now0 })
t('and a market never recorded says that instead', /not recorded for this market yet/.test(never.factors.find(x => x.id === 'oi').text))

console.log('-- the position cards on the phone\'s Trade screen --')
// "in mobile "trade" tab its missing the position card of the chosen asset"
t('built by their own function', /function _mobTdPosHtml\(coin, display, mark\)/.test(main))
t('and redrawn by the live refresh when they change', /const html = _mobTdPosHtml\(coin, display, mark\)\s+if \(posEl\.__html !== html\)/.test(main))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
