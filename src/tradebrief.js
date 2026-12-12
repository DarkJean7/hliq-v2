/**
 * The Analysis tab's read of the selected market, as a card on the Trade tab.
 *
 * Asked: "use some of the most relevant data in the analysis tab and display that data in the trade
 * tab on the selected asset ... a summary of the analysis under the user position summary (if a
 * position is open)". The reading, the checks, the nearest levels, the plans — and, holding a
 * position, what those levels mean for it. Same numbers as the Analysis tab, out of the same cache
 * (src/analysis.js); nothing here works out a level of its own.
 *
 * ── the budget ──
 * A market never read before costs about 125 weight of a 1,200-a-minute budget the exchange's own
 * tab shares ("i just got rate limited in hyperliquid.xyz"). So: nothing loads until a market has
 * been on screen for LOAD_AFTER_MS, which makes browsing past coins free; moving on abandons the
 * load; a read lasts five minutes; and nothing is fetched off screen or while rate limited.
 *
 *   initTradeBrief({ T, limited, price(coin), position(coin), prv(text), open(coin) })
 *   setTradeBriefCoin(coin)     the market on screen; called whenever the chart loads
 *
 * position(coin) → { side: 'long'|'short', liq, hedged } | null. Takes what it needs from main.js
 * through that object, so it cannot reach into state — the shape src/agentkeys.js uses.
 *
 * ── and the Signals tab's, under it ──
 * "lets add also signals summary under the trade tab analysis". How the market has moved and what
 * the indicators read now. signals(coin) → { state, perf, perfLong: [[label, pct|null]], inds: [{ label,
 * head, tone }] }, worked out in main.js by the Signals tab's own functions, because that is where they
 * live. Hourly and daily candles answer all of it, about 77 weight, read under the same rules as above.
 *
 * ── and what /markets knows about it, under that ──
 * "i would like to have the data available like volume(time frames), open interest(time frames),
 * revenue(time frame), fees(time frame), worth". src/trademkt.js draws it; market(coin) hands it
 * the context and the candles main.js already holds, so the card costs the exchange nothing.
 *
 * ── and your own trades in it, under that ──
 * "below the new markets data, lets add the recent trades made in the selected asset. show 3, as
 * unexpanded and 10 when expanded" -- the account's own (src/tradefills.js). fills(coin) → this
 * account's fills in the market, or null while they have not loaded; undefined leaves the card out.
 *
 * ── order, and a suggestion ──
 * "lets rearrange and move signals above analysis tab(in trade tab). lets also update the signals
 * card to be more relevant. i want for it to literally give me suggestion". Signals comes first,
 * and opens with src/tradesuggest.js: a verdict, what to do, and why. suggestInputs(coin) →
 * { closes, funding } from main.js; open interest and the Oracle's calls come from /coin-pulse
 * (our server, not the exchange's budget). origName(coin) is the name the server knows it by.
 */
import { analysisFor, analysisState, ensureAnalysis, setAnalysisDeps, setupHead, fmtPx, normCoin } from './analysis.js'
import { loadMarketMeta, marketMeta, marketFacts, marketCardHtml } from './trademkt.js'
import { recentTrades, myTradesCardHtml } from './tradefills.js'
import { suggest, suggestHtml, pulseFor } from './tradesuggest.js'
import { change, flowOf } from './oipulse.js'

const LOAD_AFTER_MS = 1500
const TICK_MS = 5000
/** How often the levels are re-read against the live price. A rebuild walks years of candles. */
const REPAINT_MS = 30_000
const HOSTS = ['mobTradeBrief', 'deskTradeBrief']

let ctx = { T: (en) => en, limited: () => false, price: () => null, position: () => null, prv: (x) => x, open: null,
  signals: () => null, loadSignals: () => {}, openSignals: null, market: () => null, openMarkets: null,
  fills: () => undefined, combined: () => false, openTrades: null,
  suggestInputs: () => null, origName: (c) => c }
let coin = null, ac = null, loadT = null, timer = null, paintedAt = 0, paintedState = null, paintedSig = ''
// My trades: folded to three until asked for ten. Kept across markets -- a preference, not a market's.
let tradesOpen = false, paintedFills = '', paintedSug = ''
// The plans as last drawn, so the button can hand back the one it belongs to rather than
// re-deriving it from an attribute. Replaced on every paint: a stale plan is a stale price.
let execPlans = { long: null, short: null, sug: null }

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const T = (en, es) => ctx.T(en, es)
const pct = (x) => (x > 0 ? '+' : '') + (x * 100).toFixed(1) + '%'
// Outcomes have sides, not support and resistance: there is no read to give.
const readable = (c) => !!c && !/^[#+]/.test(String(c))

/** The host on screen, if either is. A hidden one has offsetParent null, which is what gates the fetch. */
function host() {
  for (const id of HOSTS) { const el = document.getElementById(id); if (el && el.offsetParent !== null) return el }
  return null
}

const CHECK = { sma50: () => T('50-day avg', 'Media 50d'), cross: () => T('Trend', 'Tendencia'), rsi: (b) => 'RSI ' + b.x.toFixed(0), book: () => T('Book', 'Libro') }

/** What the levels mean for a position held. Plain facts, never what to do about them. */
export function positionLines(pos, r, T_ = T) {
  if (!pos || pos.hedged || !r?.setup) return []
  const long = pos.side === 'long', out = []
  const lean = r.setup.bias?.lean
  if (lean && lean !== 'flat') {
    const withIt = (lean === 'up') === long
    out.push({ tone: withIt ? 'up' : 'dn', text: withIt
      ? T_(`The checks lean ${lean} — with your ${pos.side}.`, `Los indicadores se inclinan ${lean === 'up' ? 'al alza' : 'a la baja'}: a favor de tu ${long ? 'largo' : 'corto'}.`)
      : T_(`The checks lean ${lean} — against your ${pos.side}.`, `Los indicadores se inclinan ${lean === 'up' ? 'al alza' : 'a la baja'}: en contra de tu ${long ? 'largo' : 'corto'}.`) })
  }
  // The level between price and the liquidation, on the side a loss travels.
  const key = (r.zones ?? []).filter(z => z.key)
  const guard = long
    ? key.filter(z => z.kind === 'support').sort((a, b) => b.px - a.px)[0]
    : key.filter(z => z.kind === 'resistance').sort((a, b) => a.px - b.px)[0]
  if (guard && pos.liq > 0) {
    const name = long ? T_('support', 'soporte') : T_('resistance', 'resistencia')
    const before = long ? pos.liq < guard.px : pos.liq > guard.px
    out.push(before
      ? { tone: 'up', text: T_(`Your liquidation is past the nearest ${name} (${fmtPx(guard.px)}): price meets the level first.`, `Tu liquidación está más allá del ${name} más cercano (${fmtPx(guard.px)}): el precio llega antes al nivel.`) }
      : { tone: 'dn', text: T_(`Your liquidation comes before the nearest ${name} (${fmtPx(guard.px)}): no key level stands in front of it.`, `Tu liquidación llega antes que el ${name} más cercano (${fmtPx(guard.px)}): ningún nivel clave la protege.`) })
  }
  return out
}

function cardHtml(c, r, pos) {
  const s = r.setup
  const [title, tone] = setupHead(s)
  const conf = s.confidence ? `<span class="tb-conf c-${s.confidence}">${{ high: T('high confidence', 'confianza alta'), medium: T('medium confidence', 'confianza media'), low: T('low confidence', 'confianza baja') }[s.confidence]}</span>` : ''
  const leanTxt = { up: T('Checks lean up', 'Indicadores al alza'), down: T('Checks lean down', 'Indicadores a la baja'), flat: T('No clear lean', 'Sin inclinación clara') }[s.bias.lean]
  const chips = s.bias.items.map(b => `<span class="tb-chk ${b.v > 0 ? 'up' : b.v < 0 ? 'dn' : ''}"><i>${b.v > 0 ? '▲' : b.v < 0 ? '▼' : '•'}</i>${esc(CHECK[b.id]?.(b) ?? b.id)}</span>`).join('')

  const key = (r.zones ?? []).filter(z => z.key)
  const sup = key.filter(z => z.kind === 'support').sort((a, b) => b.px - a.px)[0]
  const res = key.filter(z => z.kind === 'resistance').sort((a, b) => a.px - b.px)[0]
  const level = (label, z, cls) => `<div class="tb-lvl"><span>${label}</span><b class="${cls}">${z ? fmtPx(z.px) : '—'}</b>${z ? `<small>${pct(z.dist)} · ${T('strength', 'fuerza')} ${z.score}</small>` : `<small>${T('none near', 'ninguno cerca')}</small>`}</div>`

  const plan = (pl, side) => {
    if (!pl) return ''
    const isLong = side === 'long'
    execPlans[side] = { plan: pl, side, kind: 'pullback', coin: c, source: 'analysis' }
    const btn = ctx.exec && pl.entry > 0 && pl.stop > 0
      ? `<button type="button" class="tb-exec" data-tb-exec="${side}">${T('Place', 'Colocar')}</button>` : ''
    return `<div class="tb-plan">
      <b class="${isLong ? 'up' : 'dn'}">${isLong ? T('Long plan', 'Plan largo') : T('Short plan', 'Plan corto')}${s.active === side ? ` <em>${T('price is here', 'el precio está aquí')}</em>` : ''}</b>
      <span><i>${T('Entry', 'Entrada')}</i>${fmtPx(pl.entry)}</span>
      <span><i>Stop</i>${fmtPx(pl.stop)}</span>
      <span><i>${T('Target', 'Objetivo')}</i>${pl.t1 == null ? '—' : fmtPx(pl.t1)}</span>
      <span><i>R:R</i>${pl.rr == null ? '—' : pl.rr.toFixed(1)}</span>
      ${btn}
    </div>`
  }
  // Holding one side, that side's plan is the one that says anything about the position.
  const plans = pos && !pos.hedged ? plan(s[pos.side], pos.side) : plan(s.long, 'long') + plan(s.short, 'short')
  const lines = positionLines(pos, r).map(l => `<div class="tb-pos ${l.tone}">${esc(ctx.prv(l.text))}</div>`).join('')

  return `<div class="tb-card">
    <div class="tb-top"><span>${T('Analysis', 'Análisis')}</span>
      ${ctx.open ? `<button type="button" data-tb-open>${T('Full analysis', 'Análisis completo')} →</button>` : ''}</div>
    <div class="tb-h ${tone}">${esc(title)} ${conf}</div>
    ${s.bias.items.length ? `<div class="tb-chks"><b class="${s.bias.lean === 'up' ? 'up' : s.bias.lean === 'down' ? 'dn' : ''}">${leanTxt}</b>${chips}</div>` : ''}
    ${lines}
    <div class="tb-lvls">${level(T('Support', 'Soporte'), sup, 'up')}${level(T('Resistance', 'Resistencia'), res, 'dn')}</div>
    ${plans}
    <div class="tb-note">${T('Reads levels. It is not advice, and levels fail.', 'Lee niveles. No es consejo, y los niveles fallan.')}</div>
  </div>`
}

const quiet = (msg) => `<div class="tb-card"><div class="tb-top"><span>${T('Analysis', 'Análisis')}</span></div><div class="tb-msg">${msg}</div></div>`

function analysisHtml() {
  const st = analysisState(coin)
  paintedState = st
  const r = st === 'ok' ? analysisFor(coin, ctx.price(coin)) : null
  if (r?.setup) return cardHtml(coin, r, ctx.position(coin))
  // Not read yet, and could not be read, are different things and say so.
  if (st === 'none') return ''
  return quiet(st === 'net' ? T('Analysis did not load. It will try again shortly.', 'El análisis no cargó. Se reintentará pronto.')
    : st === 'ok' ? T('Not enough history here to read levels from.', 'No hay historial suficiente para leer niveles.')
    : T('Reading the levels…', 'Leyendo los niveles…'))
}

/** The suggestion for the market on screen, or null while it cannot be worked out yet. */
function suggestion() {
  if (!readable(coin)) return null
  let inp = null
  try { inp = ctx.suggestInputs(coin) } catch {}
  if (!inp?.closes) return null
  const name = ctx.origName(coin)
  const pl = pulseFor(name)
  const series = pl?.oi ?? null
  const d24 = series ? change(series, 24) : null, d4 = series ? change(series, 4) : null
  const r = analysisState(coin) === 'ok' ? analysisFor(coin, ctx.price(coin)) : null
  const p = ctx.position(coin)
  try {
    return suggest({
      closes: inp.closes, price: ctx.price(coin), funding: inp.funding,
      oi: series ? { d24, d4, flow24: flowOf(d24), flow4: flowOf(d4), since: series[0]?.[0] ?? null } : null,
      oracle: pl?.oracle ?? null, setup: r?.setup ?? null,
      pos: p ? { side: p.side, hedged: p.hedged } : null,
    }, T)
  } catch { return null }
}
/** What would change the suggestion on screen. */
const sugSig = (g) => g ? [g.verdict, g.score, g.confidence, g.action.kind, g.risks.length, ...g.factors.map(x => x.known ? x.score : 'u')].join(',') : ''

function signalsHtml(sig, sg) {
  if (!sig) return ''
  const head = `<div class="tb-top"><span>${T('Signals', 'Señales')}</span>
    ${ctx.openSignals ? `<button type="button" data-tb-signals>${T('Full signals', 'Señales completas')} →</button>` : ''}</div>`
  if (sig.state !== 'ok') {
    return `<div class="tb-card">${head}<div class="tb-msg">${sig.state === 'error'
      ? T('Signals did not load. They will try again shortly.', 'Las señales no cargaron. Se reintentará pronto.')
      : T('Reading the candles…', 'Leyendo las velas…')}</div></div>`
  }
  // A window with no figure shows a dash: not known, never a 0.00% it did not measure.
  const cells = (row) => (row ?? []).map(([label, v]) => `<div class="tb-perf-c"><span>${esc(label)}</span><b class="${v == null ? '' : v >= 0 ? 'up' : 'dn'}">${v == null ? '—' : (v >= 0 ? '+' : '') + v.toFixed(2) + '%'}</b></div>`).join('')
  const inds = sig.inds.map(i => `<div class="tb-ind"><span>${esc(i.label)}</span><b class="${i.tone === 'pos' ? 'up' : i.tone === 'neg' ? 'dn' : i.tone === 'warn' ? 'warn' : ''}">${esc(i.head)}</b></div>`).join('')
  return `<div class="tb-card">${head}
    ${(() => {
      // Stash the signals plan for the button, the same way each Analysis plan does above.
      const a = sg?.action
      execPlans.sug = a?.plan && (a.side === 'long' || a.side === 'short')
        ? { plan: a.plan, side: a.side, kind: a.kind, coin, source: 'signals' } : null
      return ''
    })()}${suggestHtml(sg, { T, fmtPx, esc, exec: !!ctx.exec })}
    <div class="tb-perf">${cells(sig.perf)}${cells(sig.perfLong)}</div>
    ${inds ? `<div class="tb-inds">${inds}</div><div class="tb-note">${T('Indicators over the last 30 days of hourly candles. They describe, they do not predict.', 'Indicadores sobre los últimos 30 días de velas horarias. Describen, no predicen.')}</div>` : ''}
  </div>`
}

const sigOf = () => { try { return readable(coin) ? ctx.signals(coin) : null } catch { return null } }

/**
 * What /markets knows about this market. Drawn from what main.js already holds, so a market with
 * no context yet simply has no card rather than a request of its own.
 */
function marketHtml() {
  if (!readable(coin)) return ''
  let m = null
  try { m = ctx.market(coin) } catch { return '' }
  if (!m) return ''
  try {
    const facts = marketFacts({ coin, hlCat: m.hlCat, ctx: m.ctx, h1: m.h1, d1: m.d1, meta: marketMeta() })
    return marketCardHtml(facts, { T, prv: ctx.prv, full: ctx.openMarkets })
  } catch { return '' }
}

/** This account's fills in the market: an array, null while loading, undefined when not wired. */
const fillsOf = () => { try { return readable(coin) ? ctx.fills(coin) : undefined } catch { return undefined } }
/** What would change the card: how many fills, and the newest. */
const fillsSig = (f) => f === undefined ? '' : f === null ? 'null' : f.length + ':' + f.reduce((m, x) => Math.max(m, Number(x.time) || 0), 0)

function tradesHtml(f) {
  if (f === undefined) return ''
  return myTradesCardHtml(recentTrades(f), { T, prv: ctx.prv, fmtPx, coin, expanded: tradesOpen,
    combined: !!ctx.combined(), all: !!ctx.openTrades })
}

function paint() {
  const el = host()
  if (!el) return
  paintedAt = Date.now()
  if (!readable(coin)) { el.innerHTML = ''; paintedSig = ''; paintedFills = ''; return }
  const sig = sigOf(), f = fillsOf(), sg = suggestion()
  paintedSig = JSON.stringify(sig)
  paintedFills = fillsSig(f)
  paintedSug = sugSig(sg)
  // The "Why" list stays open across a repaint if it was open.
  const why = !!el.querySelector('.ts-why[open]')
  // Signals first: "move signals above analysis".
  el.innerHTML = signalsHtml(sig, sg) + analysisHtml() + marketHtml() + tradesHtml(f)
  if (why) el.querySelector('.ts-why')?.setAttribute('open', '')
}

async function load() {
  if (!readable(coin) || !host()) return
  if (!ac || ac.signal.aborted) ac = new AbortController()
  const mine = coin, sig = ac.signal
  if (!ctx.limited()) { try { ctx.loadSignals(mine) } catch {} }
  // Our own server, cached, and already fetched for the Allocation view: it does not go through
  // the exchange's budget, so the rate-limit gate above does not apply to it.
  loadMarketMeta().then(() => { if (mine === coin && !sig.aborted) paint() }).catch(() => {})
  const p = ensureAnalysis(mine, sig)
  paint()
  await p
  if (mine === coin && !sig.aborted) paint()
}

function tick() {
  if (!host() || document.hidden) {
    // Off screen: nobody is reading, so nothing stays in flight either.
    if (ac) { try { ac.abort() } catch {} ; ac = null }
    return
  }
  load()
  // Signals arrive on the Signals tab's own queue, so a change in what they say is what repaints.
  // A new fill of yours repaints too: the card is about what you just did.
  if (analysisState(coin) !== paintedState || JSON.stringify(sigOf()) !== paintedSig || fillsSig(fillsOf()) !== paintedFills || sugSig(suggestion()) !== paintedSug || Date.now() - paintedAt >= REPAINT_MS) paint()
}

export function initTradeBrief(opts) {
  ctx = { ...ctx, ...opts }
  setAnalysisDeps({ T: ctx.T, limited: ctx.limited })
  const desk = document.getElementById('deskTradeBrief')
  if (desk) wire(desk)
}

function wire(el) {
  if (el.__tb) return
  el.__tb = true
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-tb-open]')) ctx.open?.(coin)
    else if (e.target.closest('[data-tb-signals]')) ctx.openSignals?.(coin)
    else if (e.target.closest('[data-tb-markets]')) ctx.openMarkets?.(coin)
    else if (e.target.closest('[data-tb-fills-more]')) { tradesOpen = !tradesOpen; paint() }
    else if (e.target.closest('[data-tb-trades]')) ctx.openTrades?.(coin)
    else {
      const x = e.target.closest('[data-tb-exec]')
      // The plan object itself, not numbers re-read from the DOM: what is placed has to be what
      // was drawn, and a price formatted for display has already lost digits.
      if (x) { const req = execPlans[x.dataset.tbExec]; if (req) ctx.exec?.({ ...req, coin: req.coin ?? coin }) }
    }
  })
}

export function setTradeBriefCoin(next) {
  next = readable(next) ? normCoin(next) : next
  if (next !== coin) {
    if (ac) { try { ac.abort() } catch {} ; ac = null }
    coin = next
  }
  // The phone's host is rebuilt with its screen, so it gets its listener here rather than once.
  const el = document.getElementById('mobTradeBrief')
  if (el) wire(el)
  paint()
  clearTimeout(loadT)
  loadT = setTimeout(load, LOAD_AFTER_MS)
  if (!timer) timer = setInterval(tick, TICK_MS)
}
