// Drag to reorder the watch cards (src/watchorder.js). "make the watch cards be able to change order".
import fs from 'fs'
import { applyOrder, reslot } from '../../src/watchorder.js'

let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))

console.log('-- the order the screen shows --')
t('a card moved is saved where it was dropped', applyOrder(['BTC', 'ETH', 'SOL'], ['SOL', 'BTC', 'ETH']).join() === 'SOL,BTC,ETH')
t('one added elsewhere meanwhile keeps its place at the end', applyOrder(['BTC', 'ETH', 'HYPE'], ['ETH', 'BTC']).join() === 'ETH,BTC,HYPE')
t('one removed meanwhile is not brought back', applyOrder(['BTC'], ['ETH', 'BTC']).join() === 'BTC')
t('a key twice counts once', applyOrder(['A', 'B'], ['B', 'B', 'A']).join() === 'B,A')
t('no keys leaves the list alone', applyOrder(['A', 'B'], null).join() === 'A,B')

console.log('-- wiring --')
const main = fs.readFileSync('src/main.js', 'utf8')
t('the home strip reorders sideways', /enableReorder\(el, \{ item: '\.mob-watch-cell', axis: 'x'/.test(main))
t('the Watch tab reorders, by grip or by holding anywhere but the ✕', /item: '\.mob-watch-row', axis: 'y', handle: '\.wo-grip', ignore: 'button'/.test(main))
t('the desktop table reorders', /item: 'tr\[data-wk\]'/.test(main))
t('coins and markets are separate groups, saved to their own list',
  /if \(g === 't'\) saveTvWatch\(applyOrder\(loadTvWatch\(\), keys\)\)\s+else saveWatchlist\(applyOrder\(loadWatchlist\(\), keys\)\)/.test(main))
// The strip is one mixed list now; each card still says which list it came from.
t('every strip card says which list it belongs to', main.includes("_mobWatchCell(k, tvs.has(k) ? 't' : 'c')"))
const wo = fs.readFileSync('src/watchorder.js', 'utf8')
t('touchmove can stop the scroll (non-passive)', /'touchmove'[\s\S]{0,600}\{ passive: false \}/.test(wo))
t('a lifted card does not also open its market', /addEventListener\('click', swallow, \{ capture: true, once: true \}\)/.test(wo))

console.log('-- one order for coins and outside markets on the strips --')
// "make the top watch draggable so the user can change the sort. let me scroll them also. make
// that the added ones via not hyperliquid also to have the same priority"
t('a section reordered alone keeps the slots it had among the others', reslot(['BTC', 'DXY', 'ETH', 'VIX', 'SOL'], ['SOL', 'BTC', 'ETH']).join() === 'SOL,DXY,BTC,VIX,ETH')
t('and one the mixed order did not know yet goes on the end', reslot(['BTC', 'DXY'], ['ETH', 'BTC']).join() === 'ETH,DXY,BTC')
t('the strips read one mixed list, saved on its own, new ones at the end', main.includes("return applyOrder([...loadWatchlist(), ...loadTvWatch()], saved)") && main.includes("var WATCH_ORDER_KEY = 'hliq_watch_order'"))
t('both strips are one group: a market may sit between two coins', main.includes("item: '.watch-ticker-item', axis: 'x', key: n => n.dataset.wk, group: () => 'all', mouseHold: true") && main.includes("item: '.mob-watch-cell', axis: 'x', key: n => n.dataset.wk, group: () => 'all'"))
t('a strip drop saves the mixed order and each list follows', /if \(g === 'all'\) \{[\s\S]{0,300}_watchSaveMixed\(keys\)[\s\S]{0,80}saveWatchlist\(applyOrder\(loadWatchlist\(\), keys\)\)[\s\S]{0,40}saveTvWatch\(applyOrder\(loadTvWatch\(\), keys\)\)/.test(main))
t('desktop ticker: the wheel and a plain drag scroll it', main.includes('enableMouseScroll(track)'))
t('and a tick does not rebuild it under a carried card', main.includes("if (track.classList.contains('wo-active')) return"))
t('mouseHold: moving before the hold is a scroll, not a pick-up', wo.includes('if (o.mouseHold) cand = null'))
t('the scroll stands down while a card is carried', fs.readFileSync('src/dragx.js', 'utf8').includes("if (el.classList.contains('wo-active')) { down = null;"))

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
