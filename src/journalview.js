/**
 * Trade Journal — the screen (src/journal.js has the rules). Full screen on both shells, opened by
 * window.__openJournal from More, the sidebar and the desktop nav, like Infinite Forest.
 *
 *   Trades   every closed round trip, newest first; tap one for its write-up: the chart from before
 *            the entry to the exit, entry/exit/size/hold, how far it went for and against you, what
 *            the Oracle said when you opened, one-tap tags and a note.
 *   Review   the last 7 / 30 / 90 days split by tag, by the Oracle at entry, by hold time and by
 *            time of day, and how many trades went green and closed red.
 *
 * main.js hands it the account (address or paper slot) and its fills; it never reads `state`.
 * In All Accounts it gets every wallet's fills, each tagged with its wallet: trades are walked per
 * wallet, labelled with it, and a trade's tags and notes are saved under ITS wallet's key.
 * Tags and notes live on this device, per account (notesKey refuses anything that is not one).
 * Reads go through the metered client: a trade's candles when its card opens, and for the review
 * one hourly series per coin traded in the period. The Oracle's calls come from our own server.
 */
import './journal.css'
import { createChart, CandlestickSeries, createSeriesMarkers, LineStyle } from 'lightweight-charts'
import { infoClient, hip3Original } from './api.js'
import { fmtPrice, fmtUSD } from './format.js'
import { roundTrips, roundTripsByAccount, excursions, chartInterval, IV_MS, oracleSide, TAGS, review, notesKey } from './journal.js'
import { levOfOrders, levLabel } from './levlog.js'

const HOUR = 3600e3, DAY = 24 * HOUR
const UP = '#00e5a0', DOWN = '#ff4d6d'
let T = (en) => en
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const sgn = (x) => (x > 0 ? '+' : x < 0 ? '−' : '')
const usd = (x, d = 2) => `${sgn(x)}$${fmtUSD(Math.abs(x), d)}`
// Cents for small amounts: a $10 trade's excursions read "$0" at whole dollars.
const dp = (x) => (Math.abs(x) < 100 ? 2 : 0)
const pct = (x) => `${sgn(x)}${Math.abs(x).toFixed(2)}%`
// An amount with no sign, for sentences that already say which way ("lost $0.40", not "lost −$0").
const money = (x) => `$${fmtUSD(Math.abs(x), dp(x))}`
const cls = (x) => (x > 0 ? 'jn-pos' : x < 0 ? 'jn-neg' : '')
const tagName = (id) => { const g = TAGS.find(x => x.id === id); return g ? T(g.en, g.es) : id }
function dur(ms) {
  const m = Math.round(ms / 60e3)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}
const when = (t) => new Date(t).toLocaleString(T('en-US', 'es-ES'), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

let ov = null, chart = null
let J = null          // { key, trades, notes, calls, ex, view, sel, range, acctLabel, partial }

/**
 * ctx: { addr, paperSlot, isAll, fills, fillsFull, label, T }
 */
const _bound = new WeakSet()
export function openJournal(ctx) {
  T = ctx.T ?? T
  document.getElementById('mobMoreDrawer')?.classList.remove('open')
  document.getElementById('mobMoreBackdrop')?.classList.remove('open')
  // ctx.host: a desktop tab pane, the size of every other tab, no ×. Without one (the phone) it
  // opens full screen. Each open reads the account's fills afresh, so it is always current.
  if (ctx.host instanceof Element) {
    ov = ctx.host
    ov.classList.add('jn-ov', 'jn-in-tab')
  } else if (!ov || ov.classList.contains('jn-in-tab')) {
    ov = document.getElementById('journalOverlay')
    if (!ov) {
      ov = document.createElement('div')
      ov.id = 'journalOverlay'
      ov.className = 'jn-ov'
      document.body.appendChild(ov)
    }
  }
  if (!_bound.has(ov)) { _bound.add(ov); ov.addEventListener('click', onClick); ov.addEventListener('change', onChange) }
  ov.style.display = 'flex'
  const key = ctx.isAll ? null : notesKey({ addr: ctx.addr, paperSlot: ctx.paperSlot })
  if (!key && !ctx.isAll) {
    ov.innerHTML = head() + `<div class="jn-body jn-empty">${T('Connect a wallet or open a paper account to see its trades.', 'Conecta una wallet o abre una cuenta de papel para ver sus operaciones.')}</div>`
    return
  }
  const trades = (ctx.isAll ? roundTripsByAccount(ctx.fills) : roundTrips(ctx.fills ?? [], { acct: ctx.paperSlot ? 'paper:' + ctx.paperSlot : ctx.addr })).reverse()
  const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || '{}') || {} } catch { return {} } }
  // All Accounts: every wallet's notes read together. Trade ids start with the wallet, so they never collide.
  const notes = ctx.isAll ? Object.assign({}, ...[...new Set(trades.map(tr => tr.acct))].map(a => read(notesKey({ addr: a })))) : read(key)
  J = { key, all: !!ctx.isAll, trades, notes, calls: {}, ex: {}, view: 'trades', sel: null, range: 7, label: ctx.label ?? '', partial: !ctx.fillsFull, asked: new Set(), coinCandles: {},
    // The leverage log's scope for this account (src/levlog.js): each paper account numbers its own orders.
    levScope: ctx.paperSlot ? 'paper:' + ctx.paperSlot : 'hl' }
  render()
}

function close() {
  destroyChart()
  if (ov) { ov.style.display = 'none'; ov.innerHTML = '' }
  J = null
}
function saveNotes() {
  try {
    if (!J.all) return localStorage.setItem(J.key, JSON.stringify(J.notes))
    // All Accounts: only the open trade's wallet is written, with that wallet's notes alone.
    const addr = String(J.sel ?? '').split('|')[0], k = notesKey({ addr })
    if (!k) return
    localStorage.setItem(k, JSON.stringify(Object.fromEntries(Object.entries(J.notes).filter(([id]) => id.startsWith(addr + '|')))))
  } catch {}
}

function head(sub = '') {
  return `<div class="jn-head"><span class="jn-title">${T('Trade Journal', 'Diario de operaciones')}${sub ? ` <span class="jn-dim">${esc(sub)}</span>` : ''}</span><button class="jn-x" data-jn="close" aria-label="${T('Close', 'Cerrar')}">×</button></div>`
}
function tabs() {
  return `<div class="jn-tabs"><button class="jn-tab${J.view === 'trades' ? ' on' : ''}" data-jn="view" data-v="trades">${T('Trades', 'Operaciones')}</button><button class="jn-tab${J.view === 'review' ? ' on' : ''}" data-jn="view" data-v="review">${T('Review', 'Revisión')}</button></div>`
}

function render() {
  destroyChart()
  if (J.sel) return renderTrade(J.sel)
  if (J.view === 'review') return renderReview()
  renderList()
}

// ─── THE LIST ─────────────────────────────────────────────────────────────────
function renderList() {
  const ts = J.trades
  ov.innerHTML = head(J.label) + tabs() + `<div class="jn-body">
    ${J.partial ? `<div class="jn-note">${T('Older trades appear once the full history has loaded.', 'Las operaciones más antiguas aparecen cuando carga el historial completo.')}</div>` : ''}
    ${ts.length ? `<div class="jn-list">${ts.slice(0, 300).map(rowHtml).join('')}</div>`
      : `<div class="jn-empty">${T('No closed trades yet. A trade appears here when its position is back to zero.', 'Aún no hay operaciones cerradas. Una operación aparece aquí cuando su posición vuelve a cero.')}</div>`}
  </div>`
  askCalls(ts.slice(0, 60))
}
// The leverage SETTING its entry orders went in at, when this app placed them. Null otherwise.
const levOfTrade = (tr) => levOfOrders(tr.entryOids, J.levScope)
const levText = (lv) => lv.mixed ? `${lv.min}–${lv.max}× ${lv.cross ? T('cross', 'cruzado') : T('isolated', 'aislado')}` : levLabel(lv, T)

function rowHtml(tr) {
  const tags = J.notes[tr.id]?.tags ?? []
  const lv = levOfTrade(tr)
  const o = oracleSide(tr, J.calls[tr.id])
  return `<button class="jn-row" data-jn="open" data-v="${esc(tr.id)}">
    <span class="jn-rl"><b>${esc(tr.coin)}</b> <span class="jn-side ${tr.side > 0 ? 'jn-pos' : 'jn-neg'}">${tr.side > 0 ? 'LONG' : 'SHORT'}${lv ? ' ' + (lv.mixed ? lv.max : lv.lev) + '×' : ''}</span>
      <span class="jn-dim">${tr.acctLabel ? `<span class="jn-acct">${esc(tr.acctLabel)}</span> · ` : ''}${when(tr.t0)} · ${dur(tr.t1 - tr.t0)}</span>
      <span class="jn-chips">${tags.map(g => `<span class="jn-chip sm on">${esc(tagName(g))}</span>`).join('')}${o === 'with' || o === 'against' ? `<span class="jn-chip sm jn-or-${o}">🔮 ${o === 'with' ? T('with', 'a favor') : T('against', 'en contra')}</span>` : ''}</span></span>
    <span class="jn-rr ${cls(tr.pnl)}">${usd(tr.pnl)}</span>
  </button>`
}

// The Oracle's 24h call at each trade's entry, from our server's log; asked once per trade.
async function askCalls(ts) {
  const need = ts.filter(tr => !J.asked.has(tr.id)).slice(0, 60)
  if (!need.length) return
  need.forEach(tr => J.asked.add(tr.id))
  const mine = J
  try {
    const q = need.map(tr => `${encodeURIComponent(hip3Original(tr.coin))}:${tr.t0}`).join(',')
    const r = await fetch(`/outlook-at?h=24&q=${q}`)
    if (!r.ok) throw new Error(r.status)
    const j = await r.json()
    need.forEach((tr, i) => { mine.calls[tr.id] = j.calls?.[i] ?? null })
  } catch { need.forEach(tr => { mine.calls[tr.id] = undefined; mine.asked.delete(tr.id) }) }   // unknown: ask again later
  if (J === mine && ov?.style.display !== 'none' && !J.sel) render()
}

// ─── ONE TRADE ────────────────────────────────────────────────────────────────
function renderTrade(id) {
  const tr = J.trades.find(x => x.id === id)
  if (!tr) { J.sel = null; return render() }
  const note = J.notes[id] ?? {}
  ov.innerHTML = head(J.label) + `<div class="jn-body">
    <button class="jn-back" data-jn="back">‹ ${T('All trades', 'Todas')}</button>
    <div class="jn-tt"><b>${esc(tr.coin)}</b> <span class="jn-side ${tr.side > 0 ? 'jn-pos' : 'jn-neg'}">${tr.side > 0 ? 'LONG' : 'SHORT'}</span> <span class="jn-big ${cls(tr.pnl)}">${usd(tr.pnl)}</span></div>
    <div class="jn-dim">${tr.acctLabel ? `<span class="jn-acct">${esc(tr.acctLabel)}</span> · ` : ''}${when(tr.t0)} → ${when(tr.t1)} · ${T('held', 'duración')} ${dur(tr.t1 - tr.t0)}</div>
    <div class="jn-chart" id="jnChart"><div class="jn-dim jn-loading">${T('Loading the chart…', 'Cargando el gráfico…')}</div></div>
    <div class="jn-cols">
      <div class="jn-card" id="jnNums">${numsHtml(tr)}</div>
      <div class="jn-card">
        <div class="jn-lbl">${T('The Oracle when you opened', 'El Oráculo al abrir')}</div>
        <div class="jn-oracle" id="jnOracle">${oracleHtml(tr)}</div>
        <div class="jn-lbl">${T('Tags', 'Etiquetas')}</div>
        <div class="jn-chips">${TAGS.map(g => `<button class="jn-chip${(note.tags ?? []).includes(g.id) ? ' on' : ''}" data-jn="tag" data-v="${g.id}">${esc(T(g.en, g.es))}</button>`).join('')}</div>
        <div class="jn-lbl">${T('Note', 'Nota')}</div>
        <textarea id="jnNote" class="jn-in" rows="3" maxlength="600" placeholder="${T('Why you took it, what you would do differently…', 'Por qué la tomaste, qué harías distinto…')}">${esc(note.note ?? '')}</textarea>
        <div class="jn-dim jn-small">${T('Saved on this device.', 'Guardado en este dispositivo.')}</div>
      </div>
    </div>
  </div>`
  if (J.calls[id] === undefined) askCalls([tr]).then(() => { const el = J?.sel === id && ov.querySelector('#jnOracle'); if (el) el.innerHTML = oracleHtml(tr) })
  loadTradeChart(tr)
}
const kv = (k, v, c = '') => `<div class="jn-kv"><span>${k}</span><span class="${c}">${v}</span></div>`
function numsHtml(tr) {
  const x = J.ex[tr.id]
  const pend = x === undefined ? '…' : T('no candles', 'sin velas')
  return `
    ${kv(T('Entry → exit', 'Entrada → salida'), `${fmtPrice(tr.entryPx)} → ${tr.exitPx ? fmtPrice(tr.exitPx) : '—'}`)}
    ${kv(T('Largest size', 'Tamaño máximo'), `$${fmtUSD(tr.maxNotional, 0)}`)}
    ${(() => { const lv = levOfTrade(tr); return kv(T('Leverage (setting)', 'Apalancamiento (ajuste)'), lv ? levText(lv) : `<span class="jn-dim">${T('not recorded', 'no registrado')}</span>`) })()}
    ${kv(T('Orders · fills', 'Órdenes · ejecuciones'), `${tr.orders} · ${tr.fills}`)}
    ${kv(T('Closed PnL · fees', 'PnL cerrado · comisiones'), `${usd(tr.gross)} · $${fmtUSD(tr.fees)}`)}
    ${kv(T('Worst against you', 'Peor en contra'), x ? `${pct(x.mae)} · ${usd(x.maeUsd, dp(x.maeUsd))}` : pend, x ? 'jn-neg' : '')}
    ${kv(T('Best in your favour', 'Mejor a favor'), x ? `${pct(x.mfe)} · ${usd(x.mfeUsd, dp(x.mfeUsd))}` : pend, x ? 'jn-pos' : '')}
    ${kv(T('Gave back from the best', 'Devuelto desde el mejor'), x ? `$${fmtUSD(x.gaveBack, dp(x.gaveBack))}` : pend)}
    ${x?.greenThenRed ? `<div class="jn-flag">${T('It was in profit, and closed at a loss.', 'Estuvo en ganancia y cerró en pérdida.')}</div>` : ''}`
}
function oracleHtml(tr) {
  const call = J.calls[tr.id], o = oracleSide(tr, call)
  if (call === undefined) return T('Asking…', 'Consultando…')
  if (call === null) return T('Not logged then: the log keeps about the last week of calls.', 'No registrado entonces: el registro guarda la última semana aprox.')
  return `<b>${call.score > 0 ? '+' : ''}${call.score}</b> ${T('24h call', 'lectura 24 h')} · ${o === 'with' ? `<span class="jn-pos">${T('with your trade', 'a favor de tu operación')}</span>` : o === 'against' ? `<span class="jn-neg">${T('against your trade', 'en contra de tu operación')}</span>` : T('no clear lean', 'sin inclinación clara')}`
}

async function candles(coin, interval, startTime, endTime) {
  const rows = await infoClient.candleSnapshot({ coin: hip3Original(coin), interval, startTime, endTime })
  return (rows ?? []).map(r => ({ t: +r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, ms: IV_MS[interval] }))
}

async function loadTradeChart(tr) {
  const iv = chartInterval(tr)
  const ms = IV_MS[iv]
  const pad = Math.max(12 * ms, (tr.t1 - tr.t0) * 0.4)
  let cs
  try { cs = await candles(tr.coin, iv, tr.t0 - pad, tr.t1 + pad) }
  catch { cs = null }
  if (J?.sel !== tr.id) return
  // The chart's own candles are finer than the review's hourly ones: they win.
  J.ex[tr.id] = cs?.length ? excursions(tr, cs) : (J.ex[tr.id] ?? null)
  const nums = ov.querySelector('#jnNums'); if (nums) nums.innerHTML = numsHtml(tr)
  const host = ov.querySelector('#jnChart')
  if (!host) return
  if (!cs?.length) { host.innerHTML = `<div class="jn-dim jn-loading">${T('No candles for this trade.', 'No hay velas para esta operación.')}</div>`; return }
  host.innerHTML = ''
  destroyChart()
  const off = -new Date().getTimezoneOffset() * 60
  chart = createChart(host, {
    autoSize: true,
    layout: { background: { color: 'transparent' }, textColor: '#8b93a7', fontSize: 11, attributionLogo: false },
    grid: { vertLines: { color: 'rgba(255,255,255,0.04)' }, horzLines: { color: 'rgba(255,255,255,0.05)' } },
    rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, timeVisible: true },
    localization: { priceFormatter: (p) => fmtPrice(p) },
  })
  const s = chart.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN })
  const tt = (t) => Math.floor(t / 1000) + off       // the viewer's clock on the axis
  s.setData(cs.map(k => ({ time: tt(k.t), open: k.o, high: k.h, low: k.l, close: k.c })))
  const at = (t) => tt(Math.floor(t / ms) * ms)
  createSeriesMarkers(s, [
    { time: at(tr.t0), position: tr.side > 0 ? 'belowBar' : 'aboveBar', color: tr.side > 0 ? UP : DOWN, shape: tr.side > 0 ? 'arrowUp' : 'arrowDown', text: T('in', 'entrada') },
    { time: at(tr.t1), position: tr.side > 0 ? 'aboveBar' : 'belowBar', color: '#f59e0b', shape: tr.side > 0 ? 'arrowDown' : 'arrowUp', text: T('out', 'salida') },
  ].sort((a, b) => a.time - b.time))
  s.createPriceLine({ price: tr.entryPx, color: '#8b93a7', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: T('entry', 'entrada') })
  if (tr.exitPx) s.createPriceLine({ price: tr.exitPx, color: '#f59e0b', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: T('exit', 'salida') })
  chart.timeScale().fitContent()
}
function destroyChart() { try { chart?.remove() } catch {} chart = null }

// ─── THE REVIEW ───────────────────────────────────────────────────────────────
function renderReview() {
  const to = Date.now(), from = to - J.range * DAY
  const inRange = J.trades.filter(tr => tr.t1 >= from)
  const R = review(J.trades, { from, to, notes: J.notes, calls: J.calls, ex: J.ex })
  const wr = (t) => (t.n ? Math.round(t.wins / t.n * 100) + '%' : '—')
  const rows = (obj, order, name) => {
    const ks = (order ?? Object.keys(obj).sort((a, b) => obj[b].pnl - obj[a].pnl)).filter(k => obj[k])
    if (!ks.length) return `<div class="jn-dim jn-small">${T('Nothing yet.', 'Nada aún.')}</div>`
    return `<div class="jn-tbl"><div class="jn-tr jn-th"><span></span><span>${T('trades', 'ops')}</span><span>${T('won', 'ganó')}</span><span>PnL</span></div>${ks.map(k => `
      <div class="jn-tr"><span>${esc(name(k))}</span><span>${obj[k].n}</span><span>${wr(obj[k])}</span><span class="${cls(obj[k].pnl)}">${usd(obj[k].pnl, dp(obj[k].pnl))}</span></div>`).join('')}</div>`
  }
  // The one-line takeaway: the best and worst tag, when there are tags to compare.
  const tagKs = Object.keys(R.byTag)
  const best = tagKs.sort((a, b) => R.byTag[b].pnl - R.byTag[a].pnl)[0], worst = tagKs.at(-1)
  const insight = tagKs.length >= 2 && R.byTag[best].pnl > 0 && R.byTag[worst].pnl < 0
    ? T(`Your ${tagName(best)} trades made ${money(R.byTag[best].pnl)}; your ${tagName(worst)} trades lost ${money(R.byTag[worst].pnl)}.`, `Tus operaciones ${tagName(best)} ganaron ${money(R.byTag[best].pnl)}; las ${tagName(worst)} perdieron ${money(R.byTag[worst].pnl)}.`)
    : R.untagged ? T(`Tag your trades to see which kinds make money: ${R.untagged} of ${R.n} are untagged.`, `Etiqueta tus operaciones para ver cuáles ganan: ${R.untagged} de ${R.n} sin etiqueta.`) : ''
  const oName = (k) => ({ with: T('With the Oracle', 'A favor del Oráculo'), against: T('Against the Oracle', 'En contra del Oráculo'), neutral: T('Oracle had no lean', 'Oráculo sin inclinación'), unknown: T('Not logged then', 'No registrado') })[k] ?? k
  const hName = (k) => ({ '<1h': T('Under 1 hour', 'Menos de 1 hora'), '1–6h': T('1 to 6 hours', '1 a 6 horas'), '6–24h': T('6 to 24 hours', '6 a 24 horas'), '>1d': T('Over a day', 'Más de un día') })[k] ?? k
  ov.innerHTML = head(J.label) + tabs() + `<div class="jn-body">
    <div class="jn-chips">${[7, 30, 90].map(d => `<button class="jn-chip${J.range === d ? ' on' : ''}" data-jn="range" data-v="${d}">${d}d</button>`).join('')}</div>
    ${R.n ? `
    <div class="jn-sum">
      <div><span class="jn-dim">${T('Trades', 'Operaciones')}</span><b>${R.n}</b></div>
      <div><span class="jn-dim">${T('Won', 'Ganadas')}</span><b>${wr(R.all)}</b></div>
      <div><span class="jn-dim">PnL</span><b class="${cls(R.all.pnl)}">${usd(R.all.pnl, dp(R.all.pnl))}</b></div>
      <div><span class="jn-dim">${T('Fees', 'Comisiones')}</span><b>${money(R.fees)}</b></div>
    </div>
    ${insight ? `<div class="jn-insight">${esc(insight)}</div>` : ''}
    <div class="jn-cols">
      <div class="jn-card"><div class="jn-lbl">${T('By tag', 'Por etiqueta')}</div>${rows(R.byTag, null, tagName)}</div>
      <div class="jn-card"><div class="jn-lbl">${T('The Oracle when you opened', 'El Oráculo al abrir')}</div>${rows(R.byOracle, ['with', 'against', 'neutral', 'unknown'], oName)}</div>
      <div class="jn-card"><div class="jn-lbl">${T('By time held', 'Por duración')}</div>${rows(R.byHold, ['<1h', '1–6h', '6–24h', '>1d'], hName)}</div>
      <div class="jn-card"><div class="jn-lbl">${T('By time of day you opened', 'Por hora de apertura')}</div>${rows(R.byHour, ['00–06', '06–12', '12–18', '18–24'], k => k)}</div>
    </div>
    <div class="jn-card jn-gr">${R.measured
      ? T(`<b>${R.greenRed}</b> of ${R.measured} trades were in profit at some point and closed at a loss.`, `<b>${R.greenRed}</b> de ${R.measured} operaciones estuvieron en ganancia y cerraron en pérdida.`)
      : T('Measuring how far each trade went for and against you…', 'Midiendo cuánto fue cada operación a favor y en contra…')}
      ${R.measured && R.measured < R.n ? `<span class="jn-dim"> ${T(`(${R.n - R.measured} could not be measured)`, `(${R.n - R.measured} sin medir)`)}</span>` : ''}</div>`
    : `<div class="jn-empty">${T(`No trades closed in the last ${J.range} days.`, `No hay operaciones cerradas en los últimos ${J.range} días.`)}</div>`}
  </div>`
  askCalls(inRange)
  measureRange(inRange)
}

/**
 * Excursions for the review: one hourly series per coin over the period, not one per trade.
 * Hourly is coarse: a trade inside one candle is measured on that whole candle's range.
 */
async function measureRange(ts) {
  const todo = ts.filter(tr => !(tr.id in J.ex))
  if (!todo.length) return
  const mine = J
  const byCoin = {}
  for (const tr of todo) (byCoin[tr.coin] ??= []).push(tr)
  for (const [coin, list] of Object.entries(byCoin).slice(0, 15)) {
    const from = Math.min(...list.map(x => x.t0)) - HOUR, to = Math.max(...list.map(x => x.t1)) + HOUR
    let cs = null
    try { cs = await candles(coin, '1h', from, to) } catch {}
    for (const tr of list) if (!(tr.id in mine.ex)) mine.ex[tr.id] = cs?.length ? excursions(tr, cs) : null
  }
  if (J === mine && J.view === 'review' && !J.sel) renderReview()
}

// ─── EVENTS ───────────────────────────────────────────────────────────────────
function onClick(e) {
  const b = e.target.closest('[data-jn]')
  if (!b) return
  const a = b.dataset.jn, v = b.dataset.v
  if (a === 'close') return close()
  if (!J) return
  if (a === 'view') { J.view = v; J.sel = null; return render() }
  if (a === 'open') { J.sel = v; return render() }
  if (a === 'back') { saveNote(); J.sel = null; return render() }
  if (a === 'range') { J.range = +v; return render() }
  if (a === 'tag' && J.sel) {
    const n = (J.notes[J.sel] ??= {})
    const tags = new Set(n.tags ?? [])
    tags.has(v) ? tags.delete(v) : tags.add(v)
    n.tags = [...tags]
    saveNotes()
    b.classList.toggle('on', tags.has(v))
  }
}
function saveNote() {
  const el = ov?.querySelector('#jnNote')
  if (!el || !J?.sel) return
  const n = (J.notes[J.sel] ??= {})
  const v = el.value.trim()
  if (v === (n.note ?? '')) return
  n.note = v
  saveNotes()
}
function onChange(e) { if (e.target.id === 'jnNote') saveNote() }

