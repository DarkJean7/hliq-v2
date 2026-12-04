// The Bot Pit chart's percentage scale: "Make the chart always have fixed % showing and
// updated(added) when needed."
//
// It used to size itself to the data plus 8%, so the top and bottom of the chart followed
// whatever the best and worst bot had just done. Every refresh rescaled the plot a little: the
// lines crept while nothing was happening, and the end labels came and went. Snapping the edges
// out to whole gridlines fixes both — a gridline, once drawn, keeps its value AND its position
// until the data leaves the band, and then another is added beyond the ones already there.
//
// The interesting property is about successive calls, which is why pctAxis is its own exported
// function: a single call cannot show that a label stayed put.
import fs from 'fs'
import { pctAxis } from '../../src/agentaxis.js'

const src = fs.readFileSync('src/agentsview.js', 'utf8').replace(/\r\n/g, '\n')
const css = fs.readFileSync('src/agents.css', 'utf8').replace(/\r\n/g, '\n')
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))
// A curve that ends at `top` percent.
const upTo = (top) => Array.from({ length: 40 }, (_, i) => [i * 3600e3, top * (i / 39)])

console.log('\n-- the scale is round numbers, and zero is one of them --')
{
  const a = pctAxis(upTo(41))
  t('every gridline is a whole multiple of the step',
    a.ticks.every(v => Math.abs(v / a.step - Math.round(v / a.step)) < 1e-6), a.ticks)
  t('zero is on the scale, so a loss is read against a line', a.ticks.includes(0), a.ticks)
  t('the edges ARE gridlines, not the data plus a margin', a.ticks[0] === a.lo && a.ticks.at(-1) === a.hi, a)
  t('and the data fits inside them', a.hi >= 41 && a.lo <= 0, a)
}

console.log('\n-- a line that is drawn stays where it is --')
{
  // The bot climbs 41% → 44% → 49%: all inside the same band, so nothing may move.
  const at41 = pctAxis(upTo(41)), at44 = pctAxis(upTo(44)), at49 = pctAxis(upTo(49))
  t('the gridlines do not change as the bot runs inside the band',
    JSON.stringify(at41.ticks) === JSON.stringify(at49.ticks), [at41.ticks, at49.ticks])
  t('and neither does the top of the chart, so the line climbs instead of the chart sliding',
    at41.hi === at44.hi && at44.hi === at49.hi, [at41.hi, at44.hi, at49.hi])
}

console.log('\n-- past the top, one is ADDED and the rest are left alone --')
{
  // 49% → 62%: 60 was the top line, so crossing it adds 80 and touches nothing else. (49 → 52
  // deliberately is NOT this case — both sit under the same 60, so the right answer there is
  // that the scale does not move at all, which the band test above covers.)
  const before = pctAxis(upTo(49)), after = pctAxis(upTo(62))
  t('the new scale reaches further', after.hi > before.hi, [before.hi, after.hi])
  t('every line that existed is still there, at the same value',
    before.ticks.every(v => after.ticks.includes(v)), [before.ticks, after.ticks])
  t('and what changed is an addition', after.ticks.length === before.ticks.length + 1, [before.ticks, after.ticks])
}

console.log('\n-- the one time the numbers do change, and why that is the right trade --')
{
  // Adding a line per band forever ends in a chart of fifty gridlines, so the step has to
  // coarsen eventually: 20s become 50s somewhere past +80%. That renumbers the scale once —
  // the honest limit of "fixed", and the alternative is an unreadable chart.
  const fine = pctAxis(upTo(80)), coarse = pctAxis(upTo(140))
  t('a far bigger range uses a bigger step', coarse.step > fine.step, [fine.step, coarse.step])
  t('and keeps the number of lines sane rather than growing without end',
    coarse.ticks.length <= 8 && fine.ticks.length <= 8, [fine.ticks.length, coarse.ticks.length])
  t('zero survives the renumbering', coarse.ticks.includes(0), coarse.ticks)
  t('the step only ever coarsens as the range grows, never flips about', (() => {
    let last = 0
    for (const top of [5, 10, 20, 40, 80, 160, 320, 640]) {
      const s = pctAxis(upTo(top)).step
      if (s < last) return false
      last = s
    }
    return true
  })())
}

console.log('\n-- a losing bot gets the same treatment below zero --')
{
  const a = pctAxis([[0, 0], [1, -23]])
  t('the bottom is a round gridline under the worst point', a.lo <= -23 && a.ticks.includes(a.lo), a)
  t('zero is still drawn', a.ticks.includes(0), a.ticks)
  const b = pctAxis([[0, 0], [1, -23], [2, 18]])
  t('a chart with both sides spans both', b.lo <= -23 && b.hi >= 18 && b.ticks.includes(0), b)
}

console.log('\n-- it cannot produce a broken chart --')
{
  const flat = pctAxis([[0, 0], [1, 0]])
  t('a brand-new, perfectly flat set of bots still has height', flat.hi > flat.lo, flat)
  t('and still draws its zero', flat.ticks.includes(0), flat.ticks)
  t('no duplicate lines, ever', (() => {
    for (const top of [0.3, 1, 7, 41, 123, 999]) {
      const k = pctAxis(upTo(top)).ticks
      if (new Set(k).size !== k.length) return false
    }
    return true
  })())
  t('a tall chart gets more lines than a short one',
    pctAxis(upTo(41), 640).ticks.length > pctAxis(upTo(41), 220).ticks.length,
    [pctAxis(upTo(41), 640).ticks.length, pctAxis(upTo(41), 220).ticks.length])
  t('a long curve does not blow the argument limit', (() => {
    try { return pctAxis(Array.from({ length: 200000 }, (_, i) => [i, i % 50])).hi >= 49 } catch { return false }
  })())
}

console.log('\n-- the highlight button on each standings card --')
t('it is a focus control, the same one the chart legend uses', src.includes('data-ag-focus="${esc(a.id)}" data-ag-pick'))
t('it is a SIBLING of .ag-head, which is itself a button', (() => {
  // Comments stripped first: the note next to this code explains the rule by quoting "<button>",
  // and a check that reads the prose rather than the markup fails on its own explanation.
  const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  const i = code.indexOf('class="ag-actions"')
  const head = code.lastIndexOf('</button>', i)
  return i > 0 && head > 0 && !code.slice(head, i).includes('<button')
})())
t('it says which state it is in, for a screen reader too', src.includes('aria-pressed="${lit}"'))
t('it is bilingual', src.includes("T('Highlighted', 'Destacado')") && src.includes("T('Highlight on chart', 'Destacar en el gráfico')"))
t('pressing one brings the chart into view, since the card is below it',
  src.includes("f.hasAttribute('data-ag-pick')") && src.includes("querySelector('.ag-chart')?.scrollIntoView"))
t('but only when switching one ON', /if \(focus && f\.hasAttribute\('data-ag-pick'\)\)/.test(src))
t('and the card lines up with the stats under it', css.includes('.ag-actions { display: flex; padding: 2px 12px 0 36px; }'))
t('including on a phone, where the rank gutter is dropped',
  /@media \(max-width: 520px\)[\s\S]*?\.ag-actions \{ padding-left: 12px; \}/.test(css))

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
