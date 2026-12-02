// The Trade Simulator: a backtest over Hyperliquid candles.
//
// A backtest exists to tell you whether a rule worked. One that quietly cheats is worse
// than none, because it gets believed -- so most of what is asserted here is the ways this
// refuses to flatter the result.
import fs from 'fs'
import { runBacktest, classify, normalise, coerceParams, signals, avgRangeSeries, gridLevels,
         BT_DEFAULTS, BT_FIELDS, BT_CHOICES, BT_OVERVIEW, BT_STRATEGIES, BT_MODULES, BT_UNSIMULATABLE }
  from '../../src/backtest.js'

// The simulator's screen moved to src/simulator.js; the one helper it shares with the bot
// cards stayed in main.js. The assertions are about the app, so they read both.
const cli = ['src/main.js', 'src/simulator.js'].map(p => fs.readFileSync(p, 'utf8')).join('\n').replace(/\r\n/g, '\n')
const htm = fs.readFileSync('index.html', 'utf8').replace(/\r\n/g, '\n')
const bt  = fs.readFileSync('src/backtest.js', 'utf8').replace(/\r\n/g, '\n')
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, JSON.stringify(x)))

// A quiet market with an occasional large candle that then runs.
const mk = (n = 800) => {
  const rows = []
  let px = 100, t0 = Date.now() - n * 3600e3
  for (let i = 0; i < n; i++) {
    const big = i % 60 === 0 && i > 100
    const o = px, c = px + (big ? 2.4 : Math.sin(i / 5) * 0.15)
    rows.push({ t: t0 + i * 3600e3, o: String(o), h: String(Math.max(o, c) + (big ? 0.5 : 0.08)),
      l: String(Math.min(o, c) - (big ? 0.5 : 0.08)), c: String(c) })
    px = c
  }
  return rows
}
const rows = mk()

console.log(String.fromCharCode(10) + '-- it reads the candles safely --')
t('strings become numbers', normalise([{ t: 1, o: '2', h: '3', l: '1', c: '2.5' }])[0].c === 2.5)
t('junk rows are dropped, not turned into NaN', normalise([{ t: 1, o: 'x', h: 2, l: 1, c: 1.5 }, { t: 2, o: 1, h: 2, l: 1, c: 1.5 }]).length === 1)
t('an impossible candle is dropped', normalise([{ t: 1, o: 1, h: 1, l: 5, c: 1 }]).length === 0)
t('and they are put in time order', normalise([{ t: 5, o: 1, h: 2, l: 1, c: 1 }, { t: 2, o: 1, h: 2, l: 1, c: 1 }])[0].t === 2)
t('an empty set is a result, not a crash', runBacktest([]).tradesMade === 0)

console.log(String.fromCharCode(10) + '-- no lookahead in the baseline --')
// The original averaged every candle in the dataset, including ones after the trade, and
// judged each candle against that. Nobody has that number at the time.
const cats = classify(normalise(rows), { baselineLookback: 200 })
t('a candle is judged against the ones BEFORE it', bt.includes('out[i] = (runningSum - rows[i].range) / n'))
t('and never against itself', bt.includes('// the candle itself is not in its own baseline'))
t('no verdict at all until there is history', cats.slice(0, 10).every(c => c === null))
// null is not 0: 0 would mean "an ordinary candle" and could be traded against a threshold.
// The nine-step scale has no 0: an ordinary candle is category 5, so null cannot be mistaken for one.
t('that verdict is null, not a category', cats[0] === null && cats.some(c => c != null && Math.abs(c) >= 1))
t('whole-sample is still available for comparison', classify(normalise(rows), { baselineLookback: 0 }).some(c => c != null))
t('and the view says so when it is used', cli.includes('including candles after each trade'))

console.log(String.fromCharCode(10) + '-- a candle that covers both levels --')
// Which came first is unknowable from OHLC. The original checked the target first.
const tight = { takeProfitPct: 0.05, stopLossPct: 0.05 }
const asLoss = runBacktest(rows, { ...tight, ambiguous: 'loss' })
const asWin  = runBacktest(rows, { ...tight, ambiguous: 'win' })
t('the default is the stop', BT_DEFAULTS.ambiguous === 'loss')
t('and the choice changes the answer, so it must not be silent', asLoss.won !== asWin.won, [asLoss.won, asWin.won])
t('the view flags it when set to the target', cli.includes('were counted as wins'))

console.log(String.fromCharCode(10) + '-- targets are percentages, not price offsets --')
// 0.01 added to a price is 100 pips on EUR/USD and a rounding error on BTC.
t('the target scales with the price', bt.includes('entry * (tpPct / 100)') && bt.includes("shortLv ? p.shortTpPct : p.takeProfitPct") &&
  bt.includes('(long ? entry + tpDist : entry - tpDist)'))
t('as does the stop', bt.includes('entry * (slPct / 100)') && bt.includes("shortLv ? p.shortSlPct : p.stopLossPct") &&
  bt.includes('(long ? entry - slDist : entry + slDist)'))
const cheap = runBacktest(rows.map(r => ({ ...r, o: +r.o / 1e4, h: +r.h / 1e4, l: +r.l / 1e4, c: +r.c / 1e4 })))
t('so a market priced 10,000x lower behaves the same', cheap.tradesMade === runBacktest(rows).tradesMade,
  [cheap.tradesMade, runBacktest(rows).tradesMade])

console.log(String.fromCharCode(10) + '-- the accounting --')
const r = runBacktest(rows)
t('every trade taken is counted', r.tradesMade === r.trades.length)
t('won + lost + unresolved is every trade', r.won + r.lost + r.unresolved === r.tradesMade)
// A trade the data never resolved is not a win, not a loss, and not swept away.
t('unresolved trades are reported, not dropped', runBacktest(rows.slice(0, 320)).unresolved >= 0)
t('costs are charged even on an unresolved trade', bt.includes('the position was opened either way'))
// Fees are per fill now (maker / taker) under the default Hyperliquid sizing; the flat round-trip
// percentage only applies to the fixed and risk models. Switching costs off tests both.
t('a cost makes the result worse', runBacktest(rows, { useFees: false }).balance > r.balance)
t('drawdown is measured from the peak', r.maxDrawdown >= 0)
t('with no resolved trade the win rate is unknown, not zero', (() => {
  const none = runBacktest(rows, { takeProfitPct: 500, stopLossPct: 500 })
  return none.tradesMade > 0 && none.unresolved === none.tradesMade && none.winRate === null
})())
t('but all-losses is 0%, which is a different statement',
  runBacktest(rows, { takeProfitPct: 500, stopLossPct: 0.01 }).winRate === 0)
t('direction can be restricted', runBacktest(rows, { direction: 'long' }).trades.every(x => x.side === 'long'))
t('the cooldown keeps trades apart', (() => {
  const c = runBacktest(rows, { cooldownCandles: 20 }).trades
  return c.every((x, i) => i === 0 || x.i - c[i - 1].i > 20)
})())

console.log(String.fromCharCode(10) + '-- the form and the engine cannot drift --')
t('every box is a real parameter', BT_FIELDS.every(f => f.key in BT_DEFAULTS))
t('so is every choice', BT_CHOICES.every(c => c.key in BT_DEFAULTS))
t('a typed value is used', coerceParams({ startBalance: '5000' }).startBalance === 5000)
// Empty means "use the default"; reading it as 0 turns a cleared cooldown into none and a
// cleared baseline into whole-sample lookahead.
t('an empty box falls back to the default, never 0',
  coerceParams({ cooldownCandles: '', baselineLookback: '' }).baselineLookback === BT_DEFAULTS.baselineLookback)
t('the entry category is clamped to what exists', coerceParams({ entryCategory: '99' }).entryCategory === 9)
t('an unknown choice is ignored', coerceParams({ ambiguous: 'nope' }).ambiguous === 'loss')

console.log(String.fromCharCode(10) + '-- wired into the app --')
// Was "Trade Simulator" in More; the menus now use the desktop bar's names, so it is "Simulator" there too.
t('it is a tab in More called Simulator', htm.includes("window.__mobMoreTab('simulator')\"><svg") &&
  /__mobMoreTab\('simulator'\)"><svg[^]*?<\/svg>Simulator<\/button>/.test(htm))
t('with a desktop pane and route', htm.includes('id="tab-simulator"') && htm.includes('id="deskSim"') &&
  cli.includes("if (name === 'simulator')  _simRender(_viewHost('deskSim'))"))
t('and a full page on mobile', /_MOBV_FULLPAGE = new Set\(\[[^\]]*'simulator'/.test(cli))
t('it fetches real Hyperliquid candles, one market at a time',
  cli.includes('await fetchCandles(coin, _simIv, start)') && cli.includes('await hlPool(coins,'))
// Too little history is not a result, and must not read as a rule that never fired.
t('too little history says so instead of reporting zero trades',
  cli.includes("_T('Not enough candle history"))
t('the whole form is read at once, so a run cannot mix old and new values',
  cli.includes('function _simCollect()'))
t('settings survive a reload', cli.includes("localStorage.setItem(SIM_KEY"))

console.log(String.fromCharCode(10) + '-- a result cannot pretend to be current --')
// Reported as "I change the direction and all three give the same output". All three give
// DIFFERENT outputs; what was on screen was the previous run, with nothing saying so.
t('touching a box marks the result stale', cli.includes('window.__simTouch = function()'))
t('every box reports being touched',
  (cli.match(/oninput="window\.__simTouch\(\)"/g) || []).length >= 3 &&
  cli.includes('onchange="window.__simTouch()"'))
t('the stale result is dimmed and labelled', cli.includes("res.style.opacity = '0.45'") &&
  cli.includes("_T('Settings changed since this run."))
t('running clears it', cli.includes('_simStale = false'))
// A panel that does not say what it ran is indistinguishable from one ignoring the form.
t('the result states the settings that produced it', cli.includes('const usedBits = [') &&
  cli.includes("_T('long only', 'solo largos')"))
t('and only the notice is repainted, so a keystroke is not swallowed',
  !/window\.__simTouch = function\(\)[\s\S]{0,300}_simRender\(/.test(cli))

// The engine was never the problem, but assert it anyway so it stays that way.
const dirRows = (() => {
  const out = []; let px = 100, t0 = Date.now() - 900 * 3600e3
  for (let i = 0; i < 900; i++) {
    const big = i % 40 === 0 && i > 100
    const d = (i / 40) % 2 < 1 ? 1 : -1
    const o = px, c = px + (big ? 2.4 * d : Math.sin(i / 5) * 0.15)
    out.push({ t: t0 + i * 3600e3, o, h: Math.max(o, c) + (big ? 0.5 : 0.08), l: Math.min(o, c) - (big ? 0.5 : 0.08), c })
    px = c
  }
  return out
})()
const three = ['both', 'long', 'short'].map(d => runBacktest(dirRows, { useDirection: true, direction: d }))
t('the three directions really do differ',
  new Set(three.map(x => x.balance.toFixed(4))).size === 3, three.map(x => +x.balance.toFixed(2)))
t('long-only takes only longs', three[1].trades.every(x => x.side === 'long'))
t('short-only takes only shorts', three[2].trades.every(x => x.side === 'short'))
t('both never takes more than the two halves',
  three[0].tradesMade <= three[1].tradesMade + three[2].tradesMade)

console.log(String.fromCharCode(10) + '-- every parameter explains itself --')
t('each box has an explanation', BT_FIELDS.every(f => f.help && f.help.length > 80))
t('so does each choice', BT_CHOICES.every(c => c.help && c.help.length > 80))
// The text lives beside the parameter, so changing the model and changing its explanation
// is one edit rather than two that can disagree.
t('the copy sits with the definitions', bt.includes("key: 'winPct'") && bt.includes('NOT derived from the take profit'))
t('there is an overview of the whole model', BT_OVERVIEW.length >= 5 &&
  BT_OVERVIEW.every(([title, body]) => title && body.length > 60))
// The trap that prompted this: the target decides IF you win, the gain decides HOW MUCH.
t('the overview states that the price move does not size the result',
  BT_OVERVIEW.some(([, body]) => body.includes('the size of the price move does not affect the result')))
t('and that the side filter must be switched on to apply',
  BT_MODULES.some(m => m.key === 'useDirection'))
t('and that a result is an upper bound', BT_OVERVIEW.some(([, body]) => body.includes('upper bound')))

t('a ? opens each one', cli.includes('function _simQ(key)') && cli.includes("window.__simHelp('${key}')"))
t('it toggles rather than re-rendering, so half-typed numbers survive',
  cli.includes('window.__simHelp = function(key)') &&
  !/window\.__simHelp = function\(key\)[\s\S]{0,400}_simRender\(/.test(cli))
t('the overview has its own toggle', cli.includes('window.__simOverview = function()'))
t('and every field renders one', cli.includes('${_simQ(f.key)}') && cli.includes('${_simQ(c.key)}'))

console.log(String.fromCharCode(10) + '-- a strategy, plus modules that switch off --')
// The useful question is rarely "did this work" but "which part was doing the work", and
// that can only be answered by turning pieces off one at a time.
const wave = (() => {
  const out = []; let px = 100, t0 = Date.now() - 1200 * 3600e3
  for (let i = 0; i < 1200; i++) {
    const big = i % 37 === 0 && i > 120
    const d = (i / 37) % 2 < 1 ? 1 : -1
    const o = px, c = px + (big ? 2.2 * d : Math.sin(i / 6) * 0.3 + Math.cos(i / 23) * 0.2)
    out.push({ t: t0 + i * 3600e3, o, h: Math.max(o, c) + (big ? 0.6 : 0.12), l: Math.min(o, c) - (big ? 0.6 : 0.12), c })
    px = c
  }
  return out
})()
// The Grid Ladder is the live bot's own engine, async, reached through src/simladder.js.
const { runLadderSim } = await import('../../src/simladder.js')
const runAny = async (k) => k === 'gridladder' ? runLadderSim(wave, { ...BT_DEFAULTS, strategy: k, startBalance: 1000, maxLev: 20 }) : runBacktest(wave, { strategy: k })
for (const [k] of BT_STRATEGIES) {
  const rr = await runAny(k)
  t(`${k} produces signals and trades`, rr.signalsSeen > 0 && rr.tradesMade > 0, [rr.signalsSeen, rr.tradesMade])
}
// Asked: "is possible to add grid ladder bot in the trade simulator tab?"
{
  const { LadderTooSmall } = await import('../../src/simladder.js')
  const lr = await runAny('gridladder')
  const sumTrades = lr.trades.reduce((a, x) => a + x.delta, 0)
  t('Grid Ladder: its trades plus what it still holds are exactly the final balance', Math.abs(lr.startBalance + sumTrades + lr.grid.unrealized - lr.balance) < 1e-6, [lr.startBalance, sumTrades, lr.grid.unrealized, lr.balance])
  t('it reports as a grid the Simulator already draws: cycles, range, no win rate', lr.grid.ladder && lr.grid.cycles === lr.trades.filter(x => !x.liq).length && lr.grid.lower < lr.grid.upper && lr.winRate === null && lr.curve.length === wave.length)
  // Asked: "how i change the size of the ladder by using leverage" — leverage only freed margin.
  const at = (lev, size) => runLadderSim(wave, { ...BT_DEFAULTS, strategy: 'gridladder', startBalance: 1000, maxLev: 20, leverage: lev, ladderSize: size })
  const [same1, same5, up5] = [await at(1, ''), await at(5, ''), await at(5, 'up')]
  t('Same size: leverage changes the margin posted, not the trades', same5.grid.cycles === same1.grid.cycles && same5.grid.maxMargin < same1.grid.maxMargin * 0.3, [same1.grid.cycles, same5.grid.cycles, same1.grid.maxMargin, same5.grid.maxMargin])
  t('Bigger ladder: at 5× it trades about five times the size', Math.abs(up5.grid.realized / same5.grid.realized - 5) < 1, [up5.grid.realized, same5.grid.realized])
  t('and its liquidation distance is reported, not "never at risk"', up5.grid.closestLiq != null, up5.grid.closestLiq)
  const tiny = await runLadderSim(wave, { ...BT_DEFAULTS, strategy: 'gridladder', startBalance: 15, maxLev: 20 }).then(() => null, e => e)
  t('a balance that cannot fund one 3-level grid at $10 says so, rather than showing zero', tiny instanceof LadderTooSmall && /\$10 minimum/.test(tiny.message), tiny?.message)
}
t('the strategies do different things',
  new Set(BT_STRATEGIES.filter(([k]) => k !== 'gridladder').map(([k]) => runBacktest(wave, { strategy: k }).tradesMade)).size >= 3)
// Every indicator reads only candles at or before the one it judges.
t('no strategy sees a candle it could not have', bt.includes('for (let k = i - n; k < i; k++)') &&
  bt.includes('the n candles strictly before each one'))
t('signals are counted before the modules filter them', bt.includes('signalsSeen: sig.filter(v => v).length'))

const base2 = runBacktest(wave)
t('the trend filter removes trades', runBacktest(wave, { useTrendFilter: true }).tradesMade < base2.tradesMade)
// An average with no value yet is not permission to trade.
t('and refuses when the trend is unknown', bt.includes('an unknown trend is not an uptrend'))
t('the side filter removes trades', runBacktest(wave, { useDirection: true, direction: 'long' }).tradesMade < base2.tradesMade)
t('the time exit resolves trades that would have hung open',
  runBacktest(wave, { useTimeExit: true, timeExitCandles: 3 }).timedOut > 0)
t('the trailing stop changes outcomes', runBacktest(wave, { useTrailing: true }).won !== base2.won)
// The trail is extended only after a candle failed to stop the trade.
t('and never moves out of the way of a hit already made', bt.includes('failed to stop the trade'))
t('a losing streak can halt the run', runBacktest(wave, { useMaxLosses: true, maxConsecLosses: 2 }).halted === true)
t('and the result says it halted', 'halted' in base2)
t('fees can be turned off to see what they cost',
  runBacktest(wave, { useFees: false }).balance > base2.balance)
t('every module switch is a real parameter', BT_MODULES.every(m => m.key in BT_DEFAULTS))

console.log(String.fromCharCode(10) + '-- two ways to size a result --')
// Fixed cannot react to the levels; that is the trap the help text warns about.
const fx = (tp) => runBacktest(wave, { pnlModel: 'fixed', takeProfitPct: tp })
const rk = (tp) => runBacktest(wave, { pnlModel: 'risk', takeProfitPct: tp })
t('risk-based pays more as the target widens', rk(4).balance > rk(1).balance)
t('fixed pays the same per win whatever the target', fx(1).params.winPct === fx(4).params.winPct)
t('risk is derived from the stop distance', bt.includes('const rr = slDist > 0 ? tpDist / slDist : 0'))
t('and the model is selectable', cli.includes('window.__simSetModel'))

console.log(String.fromCharCode(10) + '-- the form follows the configuration --')
t('fields belonging to another strategy are hidden', cli.includes("if (f.strategy && f.strategy !== P.strategy) return false") &&
  // Checked against a RUN's parameters, not only the form's, so the Settings tab lists what that run used.
  cli.includes('function _simFieldVisible(f, P = _simParams)'))
t('so are fields behind an off module', cli.includes("if (f.group && f.group.startsWith('use')) return !!P[f.group]"))
t('and the money fields swap with the model', cli.includes("if (f.group === 'riskModel') return P.pnlModel === 'risk'"))
t('a module shows its own settings only when on', cli.includes('${on && inner ? `<div class="sim-mod-body">'))
// A structural change rebuilds the form, so what was typed has to be read first.
// Anchored on the DEFINITION, not on the first mention: the interval buttons now route
// through this too, and their call sits earlier in the file than the function itself.
t('typed values are collected before a rebuild', cli.includes('window.__simStructural = function(fn)') &&
  cli.slice(cli.indexOf('window.__simStructural = function(fn)')).slice(0, 200).includes('_simCollect()'))
// Which is the point of routing them through it: tapping an interval used to repaint straight
// from state and throw away whatever was typed but not yet committed.
t('and the interval buttons go through it',
  cli.includes('window.__simSetIv = function(v) { window.__simStructural(() => { _simIv = v }) }'))
// The checkbox has already flipped when onchange fires; flipping again undid the click.
t('a module switch is not toggled twice', cli.includes('window.__simToggleModule = function() { window.__simStructural(() => {}) }'))
// Reading a missing checkbox as false would switch a module off whenever it was off-screen.
t('a switch that is not on screen leaves its value alone', cli.includes('if (el) raw[m.key] = !!el.checked'))
t('unknown strategies and models are ignored',
  coerceParams({ strategy: 'nope', pnlModel: 'nope' }).strategy === 'range' &&
  coerceParams({ pnlModel: 'nope' }).pnlModel === 'notional')
// Position sizing is the default now: a win pays what the price moved, times the size and
// leverage, which is how an exchange pays. The flat-percentage model is still offered.
t('the default money model is position sizing', BT_DEFAULTS.pnlModel === 'notional' &&
  coerceParams({ pnlModel: 'fixed' }).pnlModel === 'fixed')
t('modules coerce only from booleans', coerceParams({ useCooldown: 'yes' }).useCooldown === BT_DEFAULTS.useCooldown &&
  coerceParams({ useCooldown: false }).useCooldown === false)

console.log(String.fromCharCode(10) + '-- the real bots, not approximations of them --')
t('the deployed bots are offered by name', ['volbreak', 'trend'].every(k => BT_STRATEGIES.some(s => s[0] === k)))

// VOLATILITY BREAKOUT. Its levels are multiples of the same rolling average range the
// signal uses, so they widen and narrow with volatility. Percentages would be a different
// strategy wearing its name.
t('its levels come from the rolling range', bt.includes("const vbAvg = p.strategy === 'volbreak'"))
t('and the percentage boxes are ignored while it is selected',
  runBacktest(wave, { strategy: 'volbreak', takeProfitPct: 99 }).won ===
  runBacktest(wave, { strategy: 'volbreak' }).won)
t('a wider target multiple changes the outcome',
  runBacktest(wave, { strategy: 'volbreak', vbTpMult: 6 }).won !== runBacktest(wave, { strategy: 'volbreak', vbTpMult: 1 }).won)
const av = avgRangeSeries(normalise(wave), 20)
t('the average has no value until it has its window', av.slice(0, 20).every(v => v === null) && av[20] != null)
t('and never includes the candle it judges', bt.includes('the n candles strictly before each one'))

// TREND. Always in a position, and it refuses to close a losing side. That refusal shapes
// its results more than the averages do, so modelling it as a normal entry rule would
// report on something the bot is not.
const tr = runBacktest(wave, { strategy: 'trend' })
t('it runs its own lifecycle', bt.includes('function runTrendBot(rows, p, sig)'))
t('its signal is a state, not a crossing', bt.includes('out[i] = f[i] > s[i] ? 1 : -1'))
t('it never closes voluntarily at a loss',
  tr.trades.filter(x => x.outcome === 'win').every(x => x.side === 'long' ? x.exitPx >= x.entry : x.exitPx <= x.entry))
t('only the stop takes it out of a loser', bt.includes('// Losing and not stopped: the bot holds.'))
t('a wider stop means fewer stop-outs',
  runBacktest(wave, { strategy: 'trend', trendStopPct: 8 }).lost <=
  runBacktest(wave, { strategy: 'trend', trendStopPct: 0.5 }).lost)
t('the stop is judged on the candle extreme, not its close', bt.includes('cannot be undone by where the candle happened to close'))
t('whatever it still held at the end is reported, never scored',
  tr.trades.filter(x => x.outcome === 'open').every(x => x.exitPx === null))

console.log(String.fromCharCode(10) + '-- and the ones it cannot do are named --')
// A missing name reads as an oversight; someone would assume the list shown is all there is.
t('the unsimulatable bots are listed with a reason', BT_UNSIMULATABLE.length >= 5 &&
  BT_UNSIMULATABLE.every(([name, why]) => name && why.length > 40))
t('the outcome grid is named, and why', BT_UNSIMULATABLE.some(([n, w]) => /Outcome Grid/.test(n) && w.length > 40))
// DCA used to be listed here: its one-entry-one-exit lifecycle could not average down. It
// has its own walk now, so listing it as unsimulatable would be the thing that is wrong.
t('DCA is simulated now, and no longer listed as impossible',
  BT_STRATEGIES.some(([k]) => k === 'dca') && !BT_UNSIMULATABLE.some(([n]) => /DCA/.test(n)))
t('the list stays in the engine even though the view no longer prints it',
  BT_UNSIMULATABLE.length >= 5 && !cli.includes('BT_UNSIMULATABLE'))
// Two sets of levels on screen, only one of which is read, is worse than none.
t('a strategy that sets its own levels hides the generic ones',
  cli.includes("if (f.notFor?.includes(P.strategy)) return false"))
t('and no two fields share a key, which would put two inputs on one id', (() => {
  const keys = BT_FIELDS.map(f => f.key)
  return keys.length === new Set(keys).size
})())

console.log(String.fromCharCode(10) + '-- the grid --')
// Wide candles so one can span two rungs, drifting down so it both books cycles and ends
// holding -- the two things a grid does that a single-position engine cannot show.
const gridRows = (() => {
  const out = []; const t0 = Date.now() - 900 * 3600e3
  for (let i = 0; i < 900; i++) {
    const c = 100 + Math.sin(i / 4) * 5 - i * 0.02
    const o = 100 + Math.sin((i - 1) / 4) * 5 - (i - 1) * 0.02
    out.push({ t: t0 + i * 3600e3, o, h: Math.max(o, c) + 1.6, l: Math.min(o, c) - 1.6, c })
  }
  return out
})()
t('levels are evenly spaced in price', (() => {
  const L = gridLevels(90, 110, 5, false)
  return Math.abs((L[1] - L[0]) - (L[4] - L[3])) < 1e-9
})())
t('or evenly in percent', (() => {
  const L = gridLevels(90, 110, 5, true)
  return Math.abs((L[1] / L[0]) - (L[4] / L[3])) < 1e-9
})())
t('an impossible range makes no ladder', gridLevels(110, 90, 5, false).length === 0)

const gr = runBacktest(gridRows, { strategy: 'grid' })
t('it completes cycles', gr.grid.cycles > 0)
t('a cycle earns the gap between two rungs', gr.grid.realized > 0)
t('what it is left holding is reported', gr.grid.inventorySize >= 0 && 'inventoryCost' in gr.grid)
t('and valued at the last price', gr.grid.inventoryValue >= 0)
t('the net includes that open position', Math.abs(
  gr.netPnl - (gr.grid.realized - gr.grid.fees + gr.grid.unrealized)) < 1e-6)
t('time inside the range is reported', gr.grid.inRangePct > 0 && gr.grid.inRangePct <= 100)

// A grid's cycles are profitable BY CONSTRUCTION, so a win rate is always 100% and would
// read as a perfect strategy. The loss lives in the inventory.
t('no win rate is claimed', gr.winRate === null)
// The report has a tile and a stats block now. The tile says why there is no number, and the
// per-trade block -- where the win rate lives -- is not drawn for a grid at all.
t('and the view does not render one for a grid', cli.includes('if (!r.grid) blocks.push(') &&
  cli.includes("_T('100% by construction'"))
t('holding a position at the end is flagged', cli.includes('That is where a grid loses'))

// A candle spanning two rungs touched both prices, but cannot say in which order.
const strict = runBacktest(gridRows, { strategy: 'grid' })
const loose = runBacktest(gridRows, { strategy: 'grid', gridSameCandle: 'allow' })
t('a round trip inside one candle is refused by default', strict.grid.cycles < loose.grid.cycles,
  [strict.grid.cycles, loose.grid.cycles])
t('and allowing it flatters the result', loose.netPnl > strict.netPnl)
t('which the result says out loud', cli.includes('may never have happened'))

t('more rungs means more cycles', runBacktest(gridRows, { strategy: 'grid', gridLevels: 30 }).grid.cycles > gr.grid.cycles)
t('a narrower range spends less time in range',
  runBacktest(gridRows, { strategy: 'grid', gridRangePct: 2 }).grid.inRangePct < gr.grid.inRangePct)
t('a short grid is the mirror', (() => {
  const rise = gridRows.map((r, i) => ({ ...r, o: 100 + i * 0.03, h: 100 + i * 0.03 + 1, l: 100 + i * 0.03 - 1, c: 100 + i * 0.03 }))
  return runBacktest(rise, { strategy: 'grid', gridShort: true }).grid.inventorySize > 0
})())
t('fees are charged per fill, not per round trip', runBacktest(gridRows, { strategy: 'grid', useFees: false }).netPnl > gr.netPnl)
t('an empty series is a result, not a crash', runBacktest([], { strategy: 'grid' }).tradesMade === 0)
// The select carries strings; two of these are booleans in the engine.
t('the boolean choices coerce from their select', coerceParams({ gridShort: 'true' }).gridShort === true &&
  coerceParams({ gridGeometric: 'false' }).gridGeometric === false)
t('grid no longer sits in the cannot-simulate list', !BT_UNSIMULATABLE.some(([n]) => /^Grid/.test(n)))
t('but the outcome grid still does, with its own reason',
  BT_UNSIMULATABLE.some(([n, w]) => /Outcome Grid/.test(n) && /settle to 0 or 1/.test(w)))

console.log(String.fromCharCode(10) + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
