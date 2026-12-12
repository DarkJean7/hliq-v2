/**
 * The Agent Arena screen: the shared paper agents (src/agents.js) that the server runs
 * (src/agentrunner.js), read from GET /agents-data. A tab on both shells: the desktop nav and
 * sidebar, and More → Agent Arena on the phone.
 *
 * Read-only and public: nobody's account is involved, so it works before a wallet is connected.
 * Colours follow the AGENT, never its rank — the board re-sorts by return and a line must keep its
 * colour. HODL BTC is the benchmark: grey, and every other row says how far it is from it.
 */
import './agents.css'
import { pctAxis } from './agentaxis.js'
import { valueAt } from './agents.js'
import { maxRunupPct } from './runup.js'
import { agentName } from './paperboard.js'
import { rektHtml, readForm, isDevMode, devPin } from './rektview.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const usd = (x, d = 2) => (x < 0 ? '−$' : '$') + Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
const sgnPct = (x, d = 2) => (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x).toFixed(d) + '%'
const sgnUsd = (x) => (x > 0 ? '+' : '') + usd(x)
const pxFmt = (p) => !(p > 0) ? '—' : p >= 1000 ? p.toLocaleString('en-US', { maximumFractionDigits: 0 }) : p >= 1 ? p.toFixed(3) : p.toPrecision(4)
const cls = (x) => (x > 0 ? 'pos' : x < 0 ? 'neg' : '')
const dt = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const dday = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
function ago(ms, T) {
  const m = Math.round(ms / 60e3)
  if (m < 60) return T(`${m} min`, `${m} min`)
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h` : T(`${Math.round(h / 24)} days`, `${Math.round(h / 24)} días`)
}

let data = null, err = null, timer = null, open = new Set(), T = (en) => en
// "make the bot standings positions and journal be extendable and by default collapsed": which
// of a card's sections are expanded ("<id>:pos", "<id>:jr"). Kept here, not in the DOM, so the
// minute's repaint does not fold them back up.
const secOpen = new Set()
function secHtml(a, key, title, count, inner) {
  const k = `${a.id}:${key}`, on = secOpen.has(k)
  return `<button type="button" class="ag-sec${on ? ' on' : ''}" data-ag-sec="${esc(k)}" aria-expanded="${on}"><span class="ag-sec-car">${on ? '▾' : '▸'}</span>${title}<i class="ag-sec-n">${count}</i></button>${on ? inner : ''}`
}
let focus = null                     // the bot picked on the chart: its line on top, the rest faded
// Retired bots (src/agentretire.js) are out of the standings and the chart, listed only behind
// this button: "do it but has retired and have a button to see the retired bots".
let showRetired = false
const activeAgents = () => (data?.agents ?? []).filter(a => !a.retired)
// "make the bot pit chart expandable": the chart opened over the whole screen. Its layer hangs off
// document.body, not the tab, so no transformed ancestor can trap its position: fixed.
let expanded = false, fullEl = null
let rkDraft = null, rkStatus = ''   // Rekt-01's settings being edited, and what the last save said
let rkCtl = '', rkBusy = false       // what its last control said, and one at a time

/** Return % series per agent, for the chart: [[t, pct]]. */
function pctCurve(a) { return (a.curve ?? []).map(([t, v]) => [t, (v / a.start - 1) * 100]) }


function chartHtml(agents, width = 640, height = 220) {
  const W = Math.max(260, Math.round(width)), H = Math.max(220, Math.round(height)), L = 44, R = 12, Tp = 10, B = 22
  const series = agents.map(a => ({ a, c: pctCurve(a) })).filter(s => s.c.length)
  const pts = series.flatMap(s => s.c)
  if (pts.length < 2) return `<div class="ag-chart-empty">${T('The chart fills in as the bots trade — one point an hour.', 'El gráfico se llena a medida que operan — un punto por hora.')}</div>`
  const t0 = Math.min(...pts.map(p => p[0])), t1 = Math.max(...pts.map(p => p[0]))
  // A FIXED percentage scale. The top and bottom of the chart are SNAPPED out to whole
  // gridlines instead of being the data plus 8%, which is what made this restless: an edge that
  // followed the data meant every refresh rescaled the whole plot slightly, so the lines crept
  // even when nothing had happened, and the end labels came and went.
  //
  // Snapped, the gridlines are round numbers that stay put. A bot at +41% gives a top of +50%,
  // and it stays +50% while the bot runs from 41% to 49% — the line climbs the chart instead of
  // the chart sliding under the line. Pass 50% and a +60% line is ADDED above the ones already
  // there; none of the existing ones move. The step is still chosen from the range, so the
  // expanded chart (taller) gets more lines than the inline one.
  const { lo, hi, ticks } = pctAxis(pts, H)
  const x = (t) => L + (t1 > t0 ? (t - t0) / (t1 - t0) : 1) * (W - L - R)
  const y = (v) => Tp + (hi - v) / (hi - lo) * (H - Tp - B)
  const grid = ticks.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="${v === 0 ? 'ag-zero' : 'ag-grid'}"/><text x="${L - 6}" y="${(y(v) + 3.5).toFixed(1)}" class="ag-ax" text-anchor="end">${v > 0 ? '+' : ''}${+v.toFixed(2)}%</text>`).join('')
  const xl = `<text x="${L}" y="${H - 6}" class="ag-ax">${esc(dday(t0))}</text><text x="${W - R}" y="${H - 6}" class="ag-ax" text-anchor="end">${esc(dday(t1))}</text>`
  // HODL first so the bots draw over it, and the one picked last of all, on top.
  // "let me press a standing bot from the combined chart, and make it that the pressed one becomes
  // highlighted so its easier to see its performance": a legend entry or a line picks it; the
  // rest fade back. Pressing it again lets go.
  const on = focus && series.some(s => s.a.id === focus) ? focus : null
  const order = [...series].sort((p, q) => (q.a.baseline ? 1 : 0) - (p.a.baseline ? 1 : 0) || (p.a.id === on) - (q.a.id === on))
  const d = (c) => c.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join('')
  const lines = order.map(({ a, c }) => `<path class="ag-line${a.id === on ? ' on' : ''}" d="${d(c)}" fill="none" stroke="${a.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"${a.baseline ? ' stroke-dasharray="5 4"' : ''}/>`
    // A wide, invisible twin to press: a 2px line is too thin to hit with a finger.
    + `<path class="ag-hit" data-ag-focus="${esc(a.id)}" d="${d(c)}" fill="none" stroke="transparent" stroke-width="14"/>`).join('')
  const legend = series.map(({ a }) => `<button type="button" class="ag-leg${a.id === on ? ' on' : ''}" data-ag-focus="${esc(a.id)}" aria-pressed="${a.id === on}"><i style="background:${a.color}"></i>${esc(a.name)}</button>`).join('')
  const xb = `<button type="button" class="ag-expand" data-ag-expand aria-label="${esc(expanded ? T('Close the full-screen chart', 'Cerrar el gráfico a pantalla completa') : T('Expand the chart', 'Ampliar el gráfico'))}" title="${esc(expanded ? T('Close', 'Cerrar') : T('Expand', 'Ampliar'))}">${expanded ? '✕' : '⤢'}</button>`
  return `<div class="ag-chart${on ? ' has-focus' : ''}" data-t0="${t0}" data-t1="${t1}" data-l="${L}" data-r="${R}" data-w="${W}">
    <div class="ag-legend">${legend}${xb}</div>
    <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(T('Return since start, per bot', 'Rentabilidad desde el inicio, por bot'))}">${grid}${xl}${lines}<line class="ag-cross" x1="0" x2="0" y1="${Tp}" y2="${H - B}" style="display:none"/></svg>
    <div class="ag-tip" style="display:none"></div>
  </div>`
}

// Size in tokens: 4.84M HMSTR, 1,234.5 HYPE, 0.0123 BTC. The exact figure is in the tooltip.
function szFmt(n) {
  const a = Math.abs(n)
  if (!(a > 0)) return '0'
  if (a >= 1e6) return (a / 1e6).toFixed(2) + 'M'
  if (a >= 1e4) return a.toLocaleString('en-US', { maximumFractionDigits: 0 })
  if (a >= 1) return a.toLocaleString('en-US', { maximumFractionDigits: 2 })
  return a.toPrecision(3)
}
const kv = (k, v, c = '') => `<span><small>${k}</small><b class="${c}">${v}</b></span>`

// One open position, with what the Trade screen's position row shows: size in tokens, value,
// entry, mark, liquidation and how far it is, margin, stop, take-profit, funding, when it opened.
function posHtml(a, p) {
  const trig = (a.stops ?? []).filter(s => s.coin === p.coin)
  const sl = trig.find(s => !s.tp), tp = trig.find(s => s.tp)
  const long = p.szi > 0
  const roe = p.margin > 0 ? p.upnl / p.margin * 100 : null
  // null = cannot be liquidated on price alone (HL's own null). Undefined = an older summary.
  const liq = p.liq === undefined ? '—' : p.liq == null || !(p.liq > 0) ? T('None', 'Ninguna') : `${pxFmt(p.liq)} <i class="ag-dim">${(Math.abs(p.mark - p.liq) / p.mark * 100).toFixed(1)}%</i>`
  const opened = (a.journal ?? []).find(j => j.kind === 'open' && j.coin === p.coin)
  return `<div class="ag-pos">
    <div class="ag-pos-h"><b>${esc(p.coin)}</b><span class="ag-side ${long ? 'pos' : 'neg'}">${long ? T('Long', 'Largo') : T('Short', 'Corto')}${p.lev ? ' ' + p.lev + '×' : ''}${p.cross === false ? ' ' + T('isolated', 'aislada') : p.cross ? ' ' + T('cross', 'cruzada') : ''}</span>
      <span class="ag-pos-pnl ${cls(p.upnl)}">${sgnUsd(p.upnl)}${roe != null ? ` <i>(${sgnPct(roe, 1)})</i>` : ''}</span></div>
    <div class="ag-kv">
      ${kv(T('Size', 'Tamaño'), `<span title="${Math.abs(p.szi)}">${szFmt(p.szi)} ${esc(p.coin)}</span>`)}
      ${kv(T('Value', 'Valor'), usd(Math.abs(p.value)))}
      ${kv(T('Entry', 'Entrada'), pxFmt(p.entryPx))}
      ${kv(T('Mark', 'Marca'), pxFmt(p.mark))}
      ${kv(T('Liq. price', 'Precio liq.'), liq, 'ag-liq')}
      ${kv(T('Margin', 'Margen'), Number.isFinite(p.margin) ? usd(p.margin) : '—')}
      ${kv('Stop', sl ? pxFmt(sl.px) : '—')}
      ${kv(T('Take profit', 'Toma de ganancia'), tp ? pxFmt(tp.px) : '—')}
      ${kv(T('Funding', 'Funding'), Number.isFinite(p.funding) ? sgnUsd(p.funding) : '—', cls(p.funding))}
      ${kv(T('Opened', 'Abierta'), opened ? esc(dt(opened.t)) : '—')}
    </div>
  </div>`
}

function cardHtml(a, hodl, rank) {
  const vs = hodl && !a.baseline ? a.ret - hodl.ret : null
  const isOpen = open.has(a.id)
  const wr = a.trades ? Math.round(a.wins / a.trades * 100) : null
  const ps = a.positions ?? []
  const upnl = ps.reduce((x, p) => x + (p.upnl || 0), 0)
  const expo = ps.reduce((x, p) => x + Math.abs(p.value || 0), 0)
  const margin = ps.every(p => Number.isFinite(p.margin)) ? ps.reduce((x, p) => x + p.margin, 0) : null
  const pos = ps.map(p => posHtml(a, p)).join('')
  const KIND = { open: T('Opened', 'Abrió'), close: T('Closed', 'Cerró'), stop: T('Stopped', 'Stop'), trim: T('Took profit', 'Tomó ganancia'), skip: T('Skipped', 'Omitió'), error: T('Error', 'Error'), note: T('You', 'Tú') }
  // "add amount of tokens opened/closed and its $ value". An open has always recorded its size; a
  // close or a stop only since then — for an older one, the size is the open it ended, which is
  // the next "open" of that coin and side further down (newest first). Only Oracle 3.0 resizes, and its
  // "trim" lines have always recorded their size.
  const J = a.journal ?? []
  const sizeOf = (j, i) => {
    if (Number.isFinite(j.sz)) return j.sz
    if (j.kind !== 'close' && j.kind !== 'stop') return null
    const o = J.slice(i + 1).find(x => x.kind === 'open' && x.coin === j.coin && x.side === j.side)
    return Number.isFinite(o?.sz) ? o.sz : null
  }
  const jr = J.map((j, i) => { const sz = j.coin ? sizeOf(j, i) : null; return `<tr class="ag-j-${j.kind}"><td>${esc(dt(j.t))}</td><td>${KIND[j.kind] ?? esc(j.kind)}</td><td>${j.coin ? `<b>${esc(j.coin)}</b>` : ''}${j.side ? ` <span class="${j.side === 'long' ? 'pos' : 'neg'}">${j.side === 'long' ? T('long', 'largo') : T('short', 'corto')}</span>` : ''}</td><td>${j.px ? pxFmt(j.px) : ''}</td><td title="${sz == null ? '' : esc(String(sz))}">${sz == null ? '' : esc(szFmt(sz))}</td><td>${sz != null && j.px ? usd(sz * j.px) : ''}</td><td class="${cls(j.pnl)}">${Number.isFinite(j.pnl) ? sgnUsd(j.pnl) : ''}</td><td class="ag-why">${esc(j.why ?? '')}</td></tr>` }).join('')
  const now = data?.at ?? Date.now()
  return `<div class="ag-card${isOpen ? ' open' : ''}${a.baseline ? ' base' : ''}" data-ag="${esc(a.id)}">
    <button class="ag-head" data-ag-open="${esc(a.id)}" aria-expanded="${isOpen}">
      <span class="ag-rank">${rank}</span>
      <span class="ag-name"><i style="background:${a.color}"></i>${esc(a.name)}${a.baseline ? `<em>${T('benchmark', 'referencia')}</em>` : ''}${a.personal ? `<em class="ag-yours">${T('yours · learning', 'tuyo · aprendiendo')}</em>` : ''}${a.hidden ? `<em>${T('not in the Bot Pit', 'fuera del Bot Pit')}</em>` : ''}${a.retired ? `<em class="ag-retired-tag">${T('retired', 'retirado')} ${esc(dday(a.retired.t))}</em>` : ''}${a.review ? `<em class="ag-review-tag" title="${esc(T(a.review.what?.[0] ?? '', a.review.what?.[1] ?? a.review.what?.[0] ?? ''))}">${T('review', 'revisión')} ${esc(dday(a.review.at))}</em>` : ''}</span>
      <span class="ag-ret ${cls(a.ret)}">${sgnPct(a.ret)}</span>
      <span class="ag-chev">${isOpen ? '▴' : '▾'}</span>
    </button>
    ${(() => {
      // "add like a button that when pressed it highlights the chosen bot performance (this
      // feature exist already but not the button for more easy access)". The picking was only on
      // the chart itself — a legend pill or the 2px line — which means scrolling back up to the
      // chart and hitting the right one. Same state, same handler: it is a [data-ag-focus] like
      // the legend, so nothing new had to be taught to the click handler.
      //
      // A SIBLING of .ag-head, not inside it: .ag-head is itself a <button>, and a button inside
      // a button is invalid and does not reliably receive the click.
      const lit = focus === a.id
      return `<div class="ag-actions"><button type="button" class="ag-pick${lit ? ' on' : ''}" data-ag-focus="${esc(a.id)}" data-ag-pick aria-pressed="${lit}">`
        + `<i style="background:${a.color}"></i>${lit ? T('Highlighted', 'Destacado') : T('Highlight on chart', 'Destacar en el gráfico')}</button></div>`
    })()}
    ${a.retired ? `<p class="ag-retired-why">${esc(T(a.retired.why?.[0] ?? '', a.retired.why?.[1] ?? a.retired.why?.[0] ?? ''))}</p>` : ''}
    ${a.review ? `<p class="ag-review-why">${esc(T(`On ${dday(a.review.at)} it is retired if it is ${a.review.what?.[0] ?? ''}.`, `El ${dday(a.review.at)} se retira si está ${a.review.what?.[1] ?? a.review.what?.[0] ?? ''}.`))}</p>` : ''}
    <div class="ag-stats">
      ${kv(T('Equity', 'Capital'), usd(a.equity))}
      ${kv(T('Unrealized PnL', 'PnL no realizado'), sgnUsd(upnl), cls(upnl))}
      ${kv(T('Realized PnL', 'PnL realizado'), Number.isFinite(a.realized) ? sgnUsd(a.realized) : '—', cls(a.realized))}
      ${/* Funding is its own line because it is not trading: a short in a crowded market is paid
            to hold, and for the Oracle that carry was a third of everything it made. A bot whose
            return is mostly this column is a carry trade wearing a direction call. */ ''}
      ${kv(T('Funding', 'Financiamiento'), Number.isFinite(a.funding) ? sgnUsd(a.funding) : '—', cls(a.funding))}
      ${kv(T('vs HODL BTC', 'vs HODL BTC'), vs == null ? '—' : sgnPct(vs), cls(vs))}
      ${kv(T('Max drawdown', 'Caída máx.'), a.maxDD > 0 ? '−' + a.maxDD.toFixed(1) + '%' : '0%')}
      ${(() => { const up = Number.isFinite(a.maxUp) ? a.maxUp : maxRunupPct(a.curve); return kv(T('Max upside', 'Subida máx.'), up == null ? '—' : up > 0 ? '+' + up.toFixed(1) + '%' : '0%', up > 0 ? 'pos' : '') })()}
      ${kv(T('Trades', 'Operaciones'), `${a.trades}${wr != null ? ` · ${wr}% ${T('won', 'ganadas')}` : ''}`)}
      ${kv(T('Exposure', 'Exposición'), `${usd(expo, 0)}${a.equity > 0 && expo > 0 ? ` <i class="ag-dim">${(expo / a.equity).toFixed(2)}×</i>` : ''}`)}
      ${kv(T('Margin used', 'Margen usado'), margin == null ? '—' : usd(margin))}
      ${kv(T('Free cash', 'Disponible'), Number.isFinite(a.cash) ? usd(a.cash) : '—')}
      ${kv(T('Leverage', 'Apalancamiento'), Number.isFinite(a.lev) ? a.lev + '×' : '—')}
      ${kv(T('Open', 'Abiertas'), `${ps.length}/${a.max}`)}
      ${(() => { const s = Number.isFinite(a.since) ? a.since : a.curve?.[0]?.[0]; return kv(T('Running since', 'Activo desde'), Number.isFinite(s) ? esc(dday(s)) : '—') })()}
    </div>
    ${isOpen ?`<div class="ag-body">
      <p class="ag-blurb">${esc(T(a.blurb?.[0] ?? '', a.blurb?.[1] ?? a.blurb?.[0] ?? ''))}</p>
      <p class="ag-when">${a.last ? T(`Last look ${ago(now - a.last, T)} ago`, `Última revisión hace ${ago(now - a.last, T)}`) : ''}${a.next ? ` · ${T('next', 'próxima')} ${a.next <= now ? T('within a minute', 'en un minuto') : T(`in ${ago(a.next - now, T)}`, `en ${ago(a.next - now, T)}`)}` : ''} · ${a.lev}× · ${T(`up to ${a.max} positions`, `hasta ${a.max} posiciones`)}</p>
      ${followHtml(a)}
      ${a.personal ? rektHtml(a, { T, dev: isDevMode(), draft: rkDraft, status: rkStatus, ctlStatus: rkCtl, width: chartWidth() - 24 }) : ''}
      ${secHtml(a, 'pos', T('Positions', 'Posiciones'), ps.length, pos ? `<div class="ag-poss">${pos}</div>` : `<p class="ag-none">${T('Flat — nothing qualifies right now.', 'Sin posiciones — nada califica ahora mismo.')}</p>`)}
      ${secHtml(a, 'jr', T('Journal', 'Diario'), J.length, jr ? `<div class="ag-tbl-wrap" data-dragscroll><table class="ag-tbl ag-journal"><thead><tr><th>${T('When', 'Cuándo')}</th><th>${T('Action', 'Acción')}</th><th>${T('Market', 'Mercado')}</th><th>${T('Price', 'Precio')}</th><th>${T('Size', 'Tamaño')}</th><th>${T('Value', 'Valor')}</th><th>PnL</th><th>${T('Why', 'Por qué')}</th></tr></thead><tbody>${jr}</tbody></table></div>` : `<p class="ag-none">${T('No trades yet.', 'Aún sin operaciones.')}</p>`)}
    </div>` : ''}
  </div>`
}

/**
 * "lets add ... a Follow button": copy this bot's trades onto your own account. Not a new bot — the
 * copy-trade bot (strategies/copytrade.js) already follows a Bot Pit bot by its board name, and its
 * sheet runs it on paper when the active account is paper, or with real money and the agent key
 * when it is not. The benchmark never trades after its first buy, and a bot kept out of the Pit is
 * not on the board to be followed.
 */
function followHtml(a) {
  if (a.baseline || a.hidden || a.retired) return ''
  return `<div class="ag-follow"><button type="button" data-ag-follow="${esc(a.id)}">⇄ ${T('Follow this bot', 'Seguir este bot')}</button>
    <span>${T('Copy its next trades onto your paper or real account.', 'Copia sus próximas operaciones en tu cuenta de papel o real.')}</span></div>`
}

function bodyHtml() {
  if (err && !data) return `<div class="ag-msg">${T('Could not load the arena', 'No se pudo cargar la arena')}: ${esc(err)}</div>`
  if (!data) return `<div class="ag-msg">${T('Loading…', 'Cargando…')}</div>`
  if (!Array.isArray(data.agents)) return `<div class="ag-msg">${T('The bots are starting up — their first look is within a minute or two. Check back shortly.', 'Los bots están arrancando — su primera revisión es en uno o dos minutos. Vuelve en breve.')}</div>`
  const agents = activeAgents()
  const retired = data.agents.filter(a => a.retired).sort((p, q) => q.ret - p.ret)
  const hodl = agents.find(a => a.baseline)
  const ranked = [...agents].sort((p, q) => q.ret - p.ret)
  return `<p class="ag-intro">${T(`${agents.length} paper bots, $1,000 each, trading live Hyperliquid prices since ${esc(dday(data.started))}. Same fees, slippage and funding as your paper account. Paper money — not advice.`, `${agents.length} bots de papel, $1.000 cada uno, operando precios reales de Hyperliquid desde ${esc(dday(data.started))}. Mismas comisiones, deslizamiento y funding que tu cuenta de papel. Dinero ficticio — no es asesoría.`)}</p>
    <h3 class="ag-h">${T('Return since start', 'Rentabilidad desde el inicio')}</h3>
    ${chartHtml(agents, chartWidth())}
    <div class="ag-board-h"><h3 class="ag-h">${T('Standings', 'Clasificación')}</h3><span class="ag-upd">${T('updated', 'actualizado')} ${esc(dt(data.at))}</span></div>
    <div class="ag-cards">${ranked.map((a, i) => cardHtml(a, hodl, i + 1)).join('')}</div>
    ${retired.length ? `<button type="button" class="ag-retired-btn" data-ag-retired aria-expanded="${showRetired}">${showRetired
      ? T('Hide retired bots', 'Ocultar bots retirados')
      : T(`Show retired bots (${retired.length})`, `Ver bots retirados (${retired.length})`)}</button>
    ${showRetired ? `<div class="ag-cards ag-retired-list">${retired.map(a => cardHtml(a, hodl, '–')).join('')}</div>` : ''}` : ''}`
}

// The chart's inner width: the scroller less its padding, the chart's border and padding.
function chartWidth() {
  const sc = root?.querySelector('.ag-scroll')
  if (!sc?.clientWidth) return 640
  const cs = getComputedStyle(sc)
  return sc.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 22
}

// The arena's root in whichever tab it is mounted: the desktop pane or the phone's content area.
let root = null
const showing = () => !!root && root.isConnected && root.offsetParent !== null

function paint() {
  if (!root?.isConnected) return
  const body = root.querySelector('.ag-scroll')
  // Not while someone is typing in Rekt-01's settings: a repaint would take the field from under them.
  if (document.activeElement?.closest?.('[data-rk-form]') && body.contains(document.activeElement)) return
  body.innerHTML = bodyHtml()
  paintFull()
}

// The expanded chart: as wide and as tall as the window, less its padding and the legend.
function paintFull() {
  if (!expanded || !data?.agents || !showing()) { closeFull(); return }
  if (!fullEl) {
    fullEl = document.createElement('div')
    fullEl.className = 'ag-full'
    fullEl.setAttribute('role', 'dialog')
    fullEl.setAttribute('aria-modal', 'true')
    document.body.appendChild(fullEl)
    wire(fullEl)
  }
  const pad = 28
  fullEl.innerHTML = chartHtml(activeAgents(), innerWidth - pad - 22, 220)
  // Measure the legend as it wrapped at this width, then give the plot the rest of the height.
  const leg = fullEl.querySelector('.ag-legend')?.offsetHeight ?? 40
  fullEl.innerHTML = chartHtml(activeAgents(), innerWidth - pad - 22, innerHeight - pad - leg - 30)
}
function closeFull() {
  expanded = false
  fullEl?.remove(); fullEl = null
}

let lastLoad = 0
async function load() {
  lastLoad = Date.now()
  try {
    // Dev mode also sees Rekt-01 when it is out of the arena; the server checks the PIN.
    const r = await fetch('/agents-data', { cache: 'no-store', headers: isDevMode() ? { 'x-lb-pin': devPin() } : {} })
    const j = await r.json().catch(() => null)
    if (!j) throw new Error('HTTP ' + r.status)
    data = j; err = null
  } catch (e) { err = e.message }
  paint()
}

function onMove(e) {
  const ch = e.target.closest?.('.ag-chart')
  if (!ch || !data?.agents) return
  const svg = ch.querySelector('svg'), tip = ch.querySelector('.ag-tip'), cross = ch.querySelector('.ag-cross')
  const rc = svg.getBoundingClientRect()
  const W = +ch.dataset.w, L = +ch.dataset.l, R = +ch.dataset.r, t0 = +ch.dataset.t0, t1 = +ch.dataset.t1
  const sx = (e.clientX - rc.left) / rc.width * W
  if (sx < L || sx > W - R) { tip.style.display = 'none'; cross.style.display = 'none'; return }
  const t = t0 + (sx - L) / (W - L - R) * (t1 - t0)
  const rows = activeAgents().map(a => ({ a, v: valueAt(pctCurve(a), t) })).filter(r => r.v != null).sort((p, q) => q.v - p.v)
  if (!rows.length) return
  cross.setAttribute('x1', sx); cross.setAttribute('x2', sx); cross.style.display = ''
  tip.innerHTML = `<div class="ag-tip-t">${esc(dt(t))}</div>` + rows.map(r => `<div${r.a.id === focus ? ' class="on"' : ''}><i style="background:${r.a.color}"></i>${esc(r.a.name)}<b>${sgnPct(r.v)}</b></div>`).join('')
  tip.style.display = 'block'
  const px = e.clientX - ch.getBoundingClientRect().left
  tip.style.left = Math.max(0, Math.min(ch.clientWidth - tip.offsetWidth, px + (px > ch.clientWidth / 2 ? -tip.offsetWidth - 12 : 12))) + 'px'
}
function onLeave(e) {
  const ch = e.target.closest?.('.ag-chart')
  if (!ch) return
  ch.querySelector('.ag-tip').style.display = 'none'; ch.querySelector('.ag-cross').style.display = 'none'
}

/**
 * Mount the arena in a tab: `host` is the desktop pane (#deskAgents) or the phone's content area,
 * `header` the app's own full-page header, so it looks and closes like every other tab.
 *
 * It was a fixed overlay over the whole app — "not take the whole window and behave like all
 * tabs". The phone shell re-renders its content area on every tick; a host that already holds the
 * arena is left alone, so the scroll position and the open cards survive it.
 */
export function renderAgentArena(host, { t, header = '', enter = false } = {}) {
  if (typeof t === 'function') T = t
  if (!host) return
  const mounted = host.querySelector(':scope > .ag-root')
  if (!mounted) {
    host.innerHTML = `${header}<div class="ag-root" id="agentArena"><div class="ag-scroll"></div></div>`
    root = host.querySelector('.ag-root')
    wire(root)
    paint()
    load()
  } else {
    root = mounted
    // Back on the desktop tab (its pane keeps the arena while hidden): fresh numbers, and dev mode
    // may have changed. The phone's ticks re-render without `enter`, and only reload when stale.
    if (enter || Date.now() - lastLoad > 60_000) { paint(); load() }
  }
  clearInterval(timer)
  // Stops itself once the tab is left, rather than relying on every way out to stop it.
  timer = setInterval(() => { if (!showing()) { clearInterval(timer); timer = null; closeFull(); return } if (document.visibilityState === 'visible') load() }, 60_000)
}

let resizeWired = false
function wire(ov) {
    ov.addEventListener('click', (e) => {
      const b = e.target.closest('[data-ag-open]')
      if (b) { const id = b.dataset.agOpen; open.has(id) ? open.delete(id) : open.add(id); paint() }
      if (e.target.closest('[data-ag-expand]')) { expanded = !expanded; expanded ? paintFull() : closeFull(); return }
      if (e.target.closest('[data-ag-retired]')) { showRetired = !showRetired; paint(); return }
      const sc = e.target.closest('[data-ag-sec]')
      if (sc) { const k = sc.dataset.agSec; secOpen.has(k) ? secOpen.delete(k) : secOpen.add(k); paint(); return }
      const f = e.target.closest('[data-ag-focus]')
      if (f) {
        const id = f.dataset.agFocus
        focus = focus === id ? null : id
        paint()
        // Pressed from a standings card, the chart is usually scrolled off the top: highlighting
        // a line nobody can see is not the feature that was asked for. Only when switching one
        // ON, and only from a card — the legend and the lines are already at the chart. 'nearest'
        // so a chart that is on screen already does not jump.
        if (focus && f.hasAttribute('data-ag-pick')) ov.querySelector('.ag-chart')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }
      if (e.target.closest('[data-rk-save]')) saveRekt(e.target.closest('[data-rk-form]'))
      const fl = e.target.closest('[data-ag-follow]')
      if (fl) follow(fl.dataset.agFollow)
      const c = e.target.closest('[data-rk-ctl]')
      if (c) controlRekt(c.dataset.rkCtl)
    })
    ov.addEventListener('input', (e) => { const f = e.target.closest('[data-rk-form]'); if (f) { rkDraft = readForm(f); rkStatus = T('Not saved yet', 'Aún sin guardar'); const s = f.querySelector('.rk-status'); if (s) s.textContent = rkStatus } })
    ov.addEventListener('pointermove', onMove)
    ov.addEventListener('pointerleave', onLeave, true)
    if (!resizeWired) {
      resizeWired = true
      let rz = null
      addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (showing()) paint() }, 150) })
      addEventListener('keydown', (e) => { if (e.key === 'Escape' && expanded) { closeFull(); paint() } })
    }
}

/** Hand the bot to the copy-trade sheet (src/main.js), by the name its board row carries. */
function follow(id) {
  const a = data?.agents?.find(x => x.id === id)
  if (!a) return
  const name = agentName(a.name)
  window.__lbCopyTrade?.('', name, { paper: name, botPit: { lev: a.lev, capital: a.start ?? 1000 } })
}

async function saveRekt(form) {
  if (!form || !isDevMode()) return
  const config = readForm(form)
  rkStatus = T('Saving…', 'Guardando…'); form.querySelector('.rk-status').textContent = rkStatus
  try {
    const r = await fetch('/agents-config', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-lb-pin': devPin() }, body: JSON.stringify({ config }) })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status)
    rkDraft = null
    rkStatus = T('Saved — it uses them from its next run (within the hour).', 'Guardado — los usa desde su próxima revisión (en menos de una hora).')
    const a = data?.agents?.find(x => x.personal)
    if (a) { a.config = j.config; a.hidden = !j.config.arena }
  } catch (e) { rkStatus = T('Not saved: ', 'No guardado: ') + e.message }
  document.activeElement?.blur?.()
  paint()
}

const CONFIRM = {
  stop: ['Stop Rekt-01? It closes every position now at the market and opens nothing until you start it again.', '¿Detener Rekt-01? Cierra todas sus posiciones ahora a mercado y no abre nada hasta que lo inicies.'],
  restart: ['Restart Rekt-01? It closes every position now and decides afresh. Its money, record and what it learned stay.', '¿Reiniciar Rekt-01? Cierra todas sus posiciones ahora y decide de nuevo. Su dinero, historial y lo aprendido se mantienen.'],
  reset: ["Clear Rekt-01's trades? Its positions, record and chart are wiped and it starts again with $1,000. What it has learned is kept.", '¿Borrar las operaciones de Rekt-01? Se borran sus posiciones, historial y gráfico y empieza de nuevo con $1.000. Lo aprendido se mantiene.'],
  clear: ["Clear Rekt-01's track? Its positions, record, chart and everything it learned are wiped, and it starts again with $1,000. This cannot be undone.", '¿Borrar el historial de Rekt-01? Se borran sus posiciones, historial, gráfico y todo lo aprendido, y empieza de nuevo con $1,000. No se puede deshacer.'],
}
async function controlRekt(action) {
  if (!isDevMode() || rkBusy) return
  if (CONFIRM[action] && !confirm(T(...CONFIRM[action]))) return
  rkBusy = true
  rkCtl = T('Working…', 'Procesando…'); paint()
  try {
    const r = await fetch('/agents-control', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-lb-pin': devPin() }, body: JSON.stringify({ action }) })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status)
    const a = data?.agents?.find(x => x.personal)
    if (a) a.config = j.config
    rkCtl = T('Done.', 'Hecho.')
    await load()
    // The worker was mid-run: the board is a minute behind the control.
    const fresh = data?.agents?.find(x => x.personal)
    if (fresh && fresh.config?.status !== j.config.status) { fresh.config = j.config; rkCtl = T('Queued — applied within a minute.', 'En cola — se aplica en menos de un minuto.') }
  } catch (e) { rkCtl = T('Failed: ', 'Falló: ') + e.message }
  rkBusy = false
  paint()
}

