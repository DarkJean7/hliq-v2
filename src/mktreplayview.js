/**
 * Market Replay — the screen. Pick a coin and a length; the day is random and stays hidden until
 * the end (src/mktreplay.js has the why and the rules). Then you trade it at speed, and the end
 * reveals which day and hours it was, with a scorecard and your trades on the chart.
 *
 * Full screen on both shells (opened by window.__openMarketReplay from More / the sidebar), like Global
 * Chat. Reads through the app's metered transport (infoClient), so a replay is paced like every
 * other request: one candle request (~6 weight) and one funding request (~20) per run.
 *
 * The chart's time axis is RELATIVE (+2h 05m) during play. Real dates on it would say which day
 * this is, which is the one thing a replay must not tell you while it runs.
 */
import './mktreplay.css'
import { createChart, CandlestickSeries, createSeriesMarkers, LineStyle, CrosshairMode } from 'lightweight-charts'
import { infoClient } from './api.js'
import { paperMaxLev } from './paper.js'
import { fmtPrice, fmtUSD } from './format.js'
import { pickWindow, toBars, barPath, createBook, scorecard, START_CASH } from './mktreplay.js'

const T = (en, es) => (window._T ? window._T(en, es) : en)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const BAR_MS = 300_000            // 5-minute candles: the finest Hyperliquid keeps ~17 days of
const LEAD_BARS = 60              // five hours drawn before the start, so there is a chart to read
const STEPS = 12                  // price steps per candle (3 legs of the path × 4)
const COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE']
const LENGTHS = [{ h: 4 }, { h: 12 }, { h: 24 }]
const SPEEDS = [{ k: '1×', ms: 3000 }, { k: '2×', ms: 1500 }, { k: '4×', ms: 750 }, { k: '8×', ms: 375 }]
const UP = '#00e5a0', DOWN = '#ff4d6d'

let ov = null, chart = null, series = null, markers = null, timer = null, lines = []
let run = null                     // the current replay
let setup = { coin: 'BTC', h: 12, speed: 1 }
try { Object.assign(setup, JSON.parse(localStorage.getItem('hliq_replay_setup') || '{}')) } catch {}

const saveSetup = () => { try { localStorage.setItem('hliq_replay_setup', JSON.stringify(setup)) } catch {} }
const sgn = (n) => (n > 0 ? '+' : n < 0 ? '−' : '')
const usd = (n, d = 2) => `${sgn(n)}$${fmtUSD(Math.abs(n), d)}`
const cls = (n) => (n > 0 ? 'rp-pos' : n < 0 ? 'rp-neg' : '')
// Relative time from the start of the trading window: "+2h 05m", "−1h 30m" in the lead-in.
function rel(ms) {
  const m = Math.round(ms / 60000), a = Math.abs(m)
  return `${m < 0 ? '−' : '+'}${Math.floor(a / 60)}h ${String(a % 60).padStart(2, '0')}m`
}

export function openReplay() {
  document.getElementById('mobMoreDrawer')?.classList.remove('open')
  document.getElementById('mobMoreBackdrop')?.classList.remove('open')
  if (!ov) {
    ov = document.createElement('div')
    ov.id = 'replayOverlay'
    ov.className = 'rp-ov'
    document.body.appendChild(ov)
    ov.addEventListener('click', onClick)
    document.addEventListener('visibilitychange', () => { if (document.hidden && run?.playing) pause() })
  }
  ov.style.display = 'flex'
  renderSetup()
}

function close() {
  stop()
  destroyChart()
  run = null
  if (ov) { ov.style.display = 'none'; ov.innerHTML = '' }
}

function header(title, right = '') {
  return `<div class="rp-head"><span class="rp-title">${title}</span><div class="rp-head-r">${right}<button class="rp-x" data-rp="close" aria-label="${T('Close', 'Cerrar')}">×</button></div></div>`
}

// ─── SETUP ────────────────────────────────────────────────────────────────────
function renderSetup(err = '') {
  stop(); destroyChart(); run = null
  const custom = !COINS.includes(setup.coin)
  ov.innerHTML = header(T('Market Replay', 'Repetición de mercado')) + `
    <div class="rp-body rp-setup">
      <p class="rp-lead">${T('Trade a stretch of the real market from the past, at speed, with a practice $1,000. The day is picked at random and kept hidden until the end, so what you remember about the last few days cannot help you.',
        'Opera un tramo real del mercado pasado, acelerado, con $1,000 de práctica. El día se elige al azar y se oculta hasta el final, para que lo que recuerdes de los últimos días no te ayude.')}</p>
      <div class="rp-lbl">${T('Coin', 'Moneda')}</div>
      <div class="rp-chips">${COINS.map(c => `<button class="rp-chip${setup.coin === c ? ' on' : ''}" data-rp="coin" data-v="${c}">${c}</button>`).join('')}
        <input id="rpCoin" class="rp-in rp-coin-in" placeholder="${T('Other…', 'Otra…')}" value="${custom ? esc(setup.coin) : ''}" autocapitalize="characters" autocomplete="off"></div>
      <div class="rp-lbl">${T('Length', 'Duración')}</div>
      <div class="rp-chips">${LENGTHS.map(l => `<button class="rp-chip${setup.h === l.h ? ' on' : ''}" data-rp="len" data-v="${l.h}">${l.h}h</button>`).join('')}</div>
      <ul class="rp-rules">
        <li>${T('A random start, any hour, from the last ~2 weeks. Never the last 2 days.', 'Un inicio al azar, a cualquier hora, de las últimas ~2 semanas. Nunca los últimos 2 días.')}</li>
        <li>${T('5-minute candles, with 5 hours of chart before the start to read.', 'Velas de 5 minutos, con 5 horas de gráfico antes del inicio para leer.')}</li>
        <li>${T('Real fees and funding. Stops are counted before targets when a candle touches both: the replay never flatters you.', 'Comisiones y funding reales. Si una vela toca stop y objetivo, cuenta el stop: la repetición nunca te favorece.')}</li>
        <li>${T('Nothing here touches your real or paper accounts.', 'Nada aquí toca tus cuentas reales ni de papel.')}</li>
      </ul>
      ${err ? `<div class="rp-err">${esc(err)}</div>` : ''}
      <button class="rp-go" data-rp="start">${T('Start a random day', 'Empezar un día al azar')} 🎲</button>
    </div>`
}

// ─── LOAD ─────────────────────────────────────────────────────────────────────
async function start() {
  const typed = String(ov.querySelector('#rpCoin')?.value ?? '').trim().toUpperCase()
  if (typed) setup.coin = typed
  saveSetup()
  const coin = setup.coin, lenMs = setup.h * 3600_000
  ov.innerHTML = header(T('Market Replay', 'Repetición de mercado')) + `<div class="rp-body rp-center"><div class="rp-spin"></div><div>${T('Picking a random day…', 'Eligiendo un día al azar…')}</div></div>`
  // A coin listed recently has less history than the window allows: try a few draws, and keep
  // the first that comes back (nearly) whole.
  let bars = null, win = null
  for (let i = 0; i < 4 && !bars; i++) {
    win = pickWindow({ lenMs })
    if (!win) break
    let rows
    try { rows = await infoClient.candleSnapshot({ coin, interval: '5m', startTime: win.start - LEAD_BARS * BAR_MS, endTime: win.end - 1 }) }
    catch (e) { return renderSetup(T(`Could not load ${coin} candles: ${e.message}`, `No se pudieron cargar las velas de ${coin}: ${e.message}`)) }
    const b = toBars(rows)
    const inWin = b.filter(x => x.t >= win.start)
    if (inWin.length >= (lenMs / BAR_MS) * 0.9) bars = b
  }
  if (!ov || ov.style.display === 'none') return
  if (!bars) return renderSetup(T(`${coin} has no 5-minute history that far back on Hyperliquid. Pick another coin.`, `${coin} no tiene historial de 5 minutos tan atrás en Hyperliquid. Elige otra moneda.`))
  // Funding is real money in a held position. Unknown is shown as unknown, not as zero.
  let funding = null
  try {
    const f = await infoClient.fundingHistory({ coin, startTime: win.start, endTime: win.end })
    funding = (f ?? []).map(r => ({ time: +r.time, rate: +r.fundingRate })).filter(r => Number.isFinite(r.rate))
  } catch { funding = null }
  const maxLev = Math.max(1, Math.min(50, paperMaxLev(coin)))
  const lead = bars.filter(x => x.t < win.start)
  const play = bars.filter(x => x.t >= win.start)
  const book = createBook({ cash: START_CASH, maxLev, funding: funding ?? [] })
  book.px = play[0].o
  book.t = play[0].t
  run = { coin, win, lead, play, book, i: 0, step: 0, path: null, live: null, playing: false, done: false, funding, lenMs, toast: null }
  renderPlay()
}

// ─── PLAY ─────────────────────────────────────────────────────────────────────
const timeOf = (t) => Math.floor((t - run.win.start) / 1000) + LEAD_BARS * 300 + 300
const toCandle = (b) => ({ time: timeOf(b.t), open: b.o, high: b.h, low: b.l, close: b.c })

function renderPlay() {
  const r = run
  const lev = [1, 2, 3, 5, 10, 20, 25, 40, 50].filter(x => x <= r.book.maxLev)
  ov.innerHTML = header(`${esc(r.coin)} · ${T('Replay', 'Repetición')}`, `<span class="rp-clock" id="rpClock"></span>`) + `
    <div class="rp-body rp-play">
      <div class="rp-stats" id="rpStats"></div>
      <div class="rp-chart" id="rpChart"></div>
      <div class="rp-ctl">
        <button class="rp-btn rp-pp" data-rp="pp" id="rpPP">▶</button>
        <div class="rp-speeds">${SPEEDS.map((s, i) => `<button class="rp-chip sm${setup.speed === i ? ' on' : ''}" data-rp="speed" data-v="${i}">${s.k}</button>`).join('')}</div>
        <button class="rp-btn" data-rp="finish" title="${T('Play the rest instantly', 'Reproducir el resto al instante')}">${T('Finish', 'Terminar')} ⏭</button>
      </div>
      <div class="rp-bar"><div id="rpProg"></div></div>
      <div class="rp-cols">
        <div class="rp-card" id="rpPos"></div>
        <div class="rp-card rp-ticket">
          <div class="rp-lbl">${T('Leverage', 'Apalancamiento')} <span class="rp-dim">(${T('max', 'máx')} ${r.book.maxLev}×)</span></div>
          <div class="rp-chips">${lev.map(x => `<button class="rp-chip sm${r.book.lev === x ? ' on' : ''}" data-rp="lev" data-v="${x}">${x}×</button>`).join('')}</div>
          <div class="rp-row2">
            <label><span class="rp-lbl">${T('Size, $ notional', 'Tamaño, $ nocional')}</span><input id="rpSize" class="rp-in" inputmode="decimal" value="500"></label>
            <label><span class="rp-lbl">${T('Limit price (empty = market)', 'Precio límite (vacío = mercado)')}</span><input id="rpLimit" class="rp-in" inputmode="decimal" placeholder="${T('market', 'mercado')}"></label>
          </div>
          <div class="rp-chips">${[25, 50, 100].map(p => `<button class="rp-chip sm" data-rp="pct" data-v="${p}">${p}%</button>`).join('')}<span class="rp-dim" id="rpBp"></span></div>
          <div class="rp-row2">
            <button class="rp-long" data-rp="buy">${T('Long', 'Long')}</button>
            <button class="rp-short" data-rp="sell">${T('Short', 'Short')}</button>
          </div>
          <div id="rpOrders"></div>
        </div>
      </div>
      <div class="rp-toast" id="rpToast" hidden></div>
    </div>`
  mountChart()
  series.setData(r.lead.map(toCandle))
  chart.timeScale().fitContent()
  paint()
}

function mountChart() {
  destroyChart()
  const host = ov.querySelector('#rpChart')
  chart = createChart(host, {
    autoSize: true,
    layout: { background: { color: 'transparent' }, textColor: '#8b93a7', fontSize: 11, attributionLogo: false },
    grid: { vertLines: { color: 'rgba(255,255,255,0.04)' }, horzLines: { color: 'rgba(255,255,255,0.05)' } },
    crosshair: { mode: CrosshairMode.Normal },
    rightPriceScale: { borderVisible: false },
    timeScale: { borderVisible: false, rightOffset: 6, tickMarkFormatter: (t) => rel((t - LEAD_BARS * 300 - 300) * 1000) },
    localization: { timeFormatter: (t) => rel((t - LEAD_BARS * 300 - 300) * 1000), priceFormatter: (p) => fmtPrice(p) },
  })
  series = chart.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN })
  markers = createSeriesMarkers(series, [])
}
function destroyChart() {
  try { chart?.remove() } catch {}
  chart = null; series = null; markers = null; lines = []
}

// The price lines: entry, liquidation, stop, target, resting limits.
function drawLines() {
  if (!series) return
  for (const l of lines) { try { series.removePriceLine(l) } catch {} }
  lines = []
  const b = run.book
  const add = (price, color, title, style = LineStyle.Dashed) => lines.push(series.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title }))
  if (b.sz) {
    add(b.entry, '#8b93a7', T('entry', 'entrada'), LineStyle.Solid)
    const lp = b.liqPx(); if (lp) add(lp, '#f59e0b', T('liq', 'liq'))
    if (b.sl) add(b.sl, DOWN, 'SL')
    if (b.tp) add(b.tp, UP, 'TP')
  }
  for (const o of b.orders) add(o.px, o.side > 0 ? UP : DOWN, `${o.side > 0 ? T('buy', 'compra') : T('sell', 'venta')} $${fmtUSD(o.usd, 0)}`, LineStyle.Dotted)
}

function drawMarkers() {
  if (!markers) return
  markers.setMarkers(run.book.fills.map(f => ({
    time: timeOf(Math.floor(f.t / BAR_MS) * BAR_MS), position: f.side > 0 ? 'belowBar' : 'aboveBar',
    color: f.kind === 'liquidation' ? '#f59e0b' : f.side > 0 ? UP : DOWN, shape: f.side > 0 ? 'arrowUp' : 'arrowDown',
    text: f.kind === 'liquidation' ? 'LIQ' : f.kind === 'stop' ? 'SL' : f.kind === 'target' ? 'TP' : '',
  })).sort((a, c) => a.time - c.time))
}

function paint() {
  const r = run, b = r.book
  const eq = b.equity(), pnl = eq - b.start
  const el = (id) => ov.querySelector('#' + id)
  if (!el('rpStats')) return
  const elapsed = Math.min(r.lenMs, r.i * BAR_MS + (r.step / STEPS) * BAR_MS)
  el('rpClock').textContent = `${rel(elapsed).slice(1)} / ${setup.h}h`
  el('rpProg').style.width = (elapsed / r.lenMs * 100).toFixed(2) + '%'
  el('rpPP').textContent = r.playing ? '⏸' : '▶'
  el('rpStats').innerHTML = `
    <div><span class="rp-dim">${T('Price', 'Precio')}</span><b>${fmtPrice(b.px)}</b></div>
    <div><span class="rp-dim">${T('Equity', 'Patrimonio')}</span><b>$${fmtUSD(eq)}</b></div>
    <div><span class="rp-dim">PnL</span><b class="${cls(pnl)}">${usd(pnl)} <small>(${sgn(pnl)}${Math.abs(pnl / b.start * 100).toFixed(1)}%)</small></b></div>`
  const lp = b.liqPx()
  el('rpPos').innerHTML = b.sz ? `
    <div class="rp-lbl">${T('Position', 'Posición')}</div>
    <div class="rp-posline"><b class="${b.sz > 0 ? 'rp-pos' : 'rp-neg'}">${b.sz > 0 ? 'LONG' : 'SHORT'} ${b.lev}×</b> <span>$${fmtUSD(b.notional(), 0)}</span> <b class="${cls(b.upnl())}">${usd(b.upnl())}</b></div>
    <div class="rp-kv"><span>${T('Entry', 'Entrada')}</span><span>${fmtPrice(b.entry)}</span></div>
    <div class="rp-kv"><span>${T('Liquidation', 'Liquidación')}</span><span style="color:#f59e0b">${lp ? fmtPrice(lp) : '—'}</span></div>
    <div class="rp-row2">
      <label><span class="rp-lbl">${T('Take profit', 'Tomar ganancia')}</span><input id="rpTp" class="rp-in" inputmode="decimal" value="${b.tp ?? ''}" placeholder="—"></label>
      <label><span class="rp-lbl">${T('Stop loss', 'Stop loss')}</span><input id="rpSl" class="rp-in" inputmode="decimal" value="${b.sl ?? ''}" placeholder="—"></label>
    </div>
    <div class="rp-row2"><button class="rp-btn" data-rp="tpsl">${T('Set TP / SL', 'Fijar TP / SL')}</button><button class="rp-btn rp-closebtn" data-rp="closepos">${T('Close position', 'Cerrar posición')}</button></div>`
    : `<div class="rp-lbl">${T('Position', 'Posición')}</div><div class="rp-dim rp-flat">${b.liquidated ? T('Liquidated. The account is empty.', 'Liquidado. La cuenta está vacía.') : T('Flat. Press ▶ and open a trade whenever you like.', 'Sin posición. Pulsa ▶ y abre una operación cuando quieras.')}</div>`
  const bpEl = el('rpBp')
  if (bpEl) bpEl.textContent = `${T('buying power', 'poder de compra')} $${fmtUSD(Math.max(0, eq * b.lev - b.notional()), 0)}`
  el('rpOrders').innerHTML = b.orders.length ? `<div class="rp-lbl">${T('Resting orders', 'Órdenes abiertas')}</div>` + b.orders.map(o =>
    `<div class="rp-kv"><span class="${o.side > 0 ? 'rp-pos' : 'rp-neg'}">${o.side > 0 ? T('Buy', 'Compra') : T('Sell', 'Venta')} $${fmtUSD(o.usd, 0)} @ ${fmtPrice(o.px)}</span><button class="rp-mini" data-rp="cancel" data-v="${o.oid}">×</button></div>`).join('') : ''
  drawLines()
  drawMarkers()
}

function toast(msg) {
  const t = ov.querySelector('#rpToast')
  if (!t) return
  t.textContent = msg
  t.hidden = false
  clearTimeout(run.toast)
  run.toast = setTimeout(() => { t.hidden = true }, 2600)
}
function drainMsgs() {
  const b = run.book
  for (const m of b.msgs.splice(0)) {
    if (m.kind === 'liq') toast(T(`Liquidated at ${fmtPrice(m.px)}`, `Liquidado en ${fmtPrice(m.px)}`))
    else if (m.kind === 'sl') toast(T(`Stop loss hit at ${fmtPrice(m.px)}`, `Stop loss ejecutado en ${fmtPrice(m.px)}`))
    else if (m.kind === 'tp') toast(T(`Take profit hit at ${fmtPrice(m.px)}`, `Toma de ganancia en ${fmtPrice(m.px)}`))
    else if (m.kind === 'limit') toast(T(`Limit filled at ${fmtPrice(m.px)}`, `Límite ejecutado en ${fmtPrice(m.px)}`))
    else if (m.kind === 'limit-refused') toast(T('Limit reached, but not enough margin: cancelled', 'Límite alcanzado sin margen suficiente: cancelado'))
  }
}

// One price step. Returns false when the window is over.
function advance(draw = true) {
  const r = run
  if (r.i >= r.play.length) return false
  const bar = r.play[r.i]
  if (r.step === 0) {
    // The adverse extreme first for what is open now (src/mktreplay.js, "HOW A CANDLE IS WALKED").
    const p = barPath(bar, Math.sign(r.book.sz))
    r.path = []
    for (let leg = 0; leg < 3; leg++) for (let k = 1; k <= STEPS / 3; k++) r.path.push(p[leg] + (p[leg + 1] - p[leg]) * k / (STEPS / 3))
    r.live = { o: bar.o, h: bar.o, l: bar.o, c: bar.o, t: bar.t }
    r.book.tick(bar.o, bar.t)
  }
  const px = r.path[r.step]
  r.book.tick(px, bar.t + (r.step + 1) / STEPS * BAR_MS - 1)
  r.live.h = Math.max(r.live.h, px); r.live.l = Math.min(r.live.l, px); r.live.c = px
  r.step++
  if (r.step >= STEPS) {
    r.book.mark(bar.t)
    if (draw) series?.update(toCandle(bar))
    r.step = 0; r.i++
  } else if (draw) series?.update(toCandle(r.live))
  return r.i < r.play.length
}

function tick() {
  if (!run?.playing) return
  const more = advance(true)
  if (run.book.msgs.length) drainMsgs()
  paint()
  if (!more || run.book.liquidated) end()
}
function play() {
  if (!run || run.done) return
  run.playing = true
  clearInterval(timer)
  timer = setInterval(tick, SPEEDS[setup.speed].ms / STEPS)
  paint()
}
function pause() { if (run) run.playing = false; clearInterval(timer); timer = null; if (run && !run.done) paint() }
function stop() { clearInterval(timer); timer = null; if (run) run.playing = false }

function finish() {
  stop()
  while (run.i < run.play.length && !run.book.liquidated) advance(false)
  series?.setData([...run.lead, ...run.play.slice(0, run.i)].map(toCandle))
  end()
}

function num(id) { const v = parseFloat(String(ov.querySelector('#' + id)?.value ?? '').replace(/[$,\s]/g, '')); return Number.isFinite(v) ? v : null }

function order(side) {
  const b = run.book
  const size = num('rpSize'), lim = num('rpLimit')
  if (!(size > 0)) return toast(T('Enter a size in dollars', 'Escribe un tamaño en dólares'))
  const r = lim ? b.limit(side, lim, size) : b.market(side, size)
  if (r.error === 'leverage') return toast(T(`Too big for ${b.lev}×: up to $${fmtUSD(r.max, 0)} more`, `Demasiado para ${b.lev}×: hasta $${fmtUSD(r.max, 0)} más`))
  if (r.error === 'liquidated') return toast(T('The account was liquidated', 'La cuenta fue liquidada'))
  if (r.error) return toast(T('Check the size and price', 'Revisa el tamaño y el precio'))
  if (r.order) toast(T(`Limit resting at ${fmtPrice(r.order.px)}`, `Límite en ${fmtPrice(r.order.px)}`))
  else toast(T(`${side > 0 ? 'Bought' : 'Sold'} $${fmtUSD(r.fill.sz * r.fill.px, 0)} at ${fmtPrice(r.fill.px)}`, `${side > 0 ? 'Compra' : 'Venta'} de $${fmtUSD(r.fill.sz * r.fill.px, 0)} en ${fmtPrice(r.fill.px)}`))
  const li = ov.querySelector('#rpLimit'); if (li) li.value = ''
  paint()
}

function onClick(e) {
  const btn = e.target.closest('[data-rp]')
  if (!btn) return
  const a = btn.dataset.rp, v = btn.dataset.v
  if (a === 'close') return close()
  if (a === 'coin') { setup.coin = v; saveSetup(); return renderSetup() }
  if (a === 'len') { setup.h = +v; saveSetup(); return renderSetup() }
  if (a === 'start') return start()
  if (a === 'again') return start()
  if (a === 'setup') return renderSetup()
  if (!run) return
  if (a === 'pp') return run.playing ? pause() : play()
  if (a === 'speed') {
    setup.speed = +v; saveSetup()
    ov.querySelectorAll('[data-rp="speed"]').forEach(x => x.classList.toggle('on', x.dataset.v === v))
    if (run.playing) play()
    return
  }
  if (a === 'finish') return finish()
  if (run.done) return
  const b = run.book
  if (a === 'lev') {
    if (b.sz) return toast(T('Change leverage while flat', 'Cambia el apalancamiento sin posición'))
    b.setLev(+v)
    ov.querySelectorAll('[data-rp="lev"]').forEach(x => x.classList.toggle('on', +x.dataset.v === b.lev))
    return paint()
  }
  if (a === 'pct') {
    const room = Math.max(0, b.equity() * b.lev - b.notional())
    const i = ov.querySelector('#rpSize'); if (i) i.value = Math.floor(room * (+v) / 100 * 0.995)
    return
  }
  if (a === 'buy') return order(1)
  if (a === 'sell') return order(-1)
  if (a === 'closepos') { const r = b.close(); if (r.fill) toast(T(`Closed: ${usd(r.fill.pnl)}`, `Cerrada: ${usd(r.fill.pnl)}`)); return paint() }
  if (a === 'cancel') { b.cancel(+v); return paint() }
  if (a === 'tpsl') {
    const r = b.setTpSl({ tp: num('rpTp'), sl: num('rpSl') })
    if (r.error === 'tp') return toast(T('Take profit must be beyond the price, in your favour', 'La toma de ganancia debe estar a tu favor'))
    if (r.error === 'sl') return toast(T('Stop loss must be on the losing side of the price', 'El stop loss debe estar del lado perdedor'))
    toast(T('TP / SL set', 'TP / SL fijados'))
    return paint()
  }
}

// ─── END: the reveal ──────────────────────────────────────────────────────────
function end() {
  stop()
  const r = run
  if (r.done) return
  r.done = true
  // A position still open at the end is marked at the last price, not closed: the scorecard
  // counts it as it stands, and says so.
  const sc = scorecard(r.book, r.play.slice(0, Math.max(1, r.i)))
  const lastT = r.play[Math.max(0, r.i - 1)].t + BAR_MS
  const d0 = new Date(r.win.start), d1 = new Date(lastT)
  const lang = T('en-US', 'es-ES')
  const day = d0.toLocaleDateString(lang, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
  const hm = (d) => d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
  const sameDay = d0.toDateString() === d1.toDateString()
  const endDay = sameDay ? '' : ` (${d1.toLocaleDateString(lang, { weekday: 'short', month: 'short', day: 'numeric' })})`
  const utc = (d) => d.toISOString().slice(11, 16)
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  const winRate = sc.closes ? Math.round(sc.wins / sc.closes * 100) + '%' : '—'
  const beat = sc.pnl - sc.hold
  const kv = (k, v, c = '') => `<div class="rp-kv"><span>${k}</span><span class="${c}">${v}</span></div>`
  ov.innerHTML = header(`${esc(r.coin)} · ${T('Replay over', 'Repetición terminada')}`) + `
    <div class="rp-body rp-end">
      <div class="rp-reveal">
        <div class="rp-dim">${T('You just traded', 'Acabas de operar')}</div>
        <div class="rp-day">${esc(day.charAt(0).toUpperCase() + day.slice(1))}</div>
        <div class="rp-hours">${hm(d0)} → ${hm(d1)}${endDay} <span class="rp-dim">${esc(tz)}</span></div>
        <div class="rp-dim">${utc(d0)} → ${utc(d1)} UTC · ${esc(r.coin)} ${fmtPrice(sc.move.from)} → ${fmtPrice(sc.move.to)} (${sgn(sc.holdPct)}${Math.abs(sc.holdPct).toFixed(2)}%)</div>
      </div>
      <div class="rp-score">
        <div class="rp-big ${cls(sc.pnl)}">${usd(sc.pnl)} <small>${sgn(sc.pnlPct)}${Math.abs(sc.pnlPct).toFixed(1)}%</small></div>
        <div class="rp-dim">${sc.liquidated ? T('Liquidated.', 'Liquidado.') : beat >= 0 ? T(`Beat holding ${esc(r.coin)} by $${fmtUSD(beat)}`, `Superaste mantener ${esc(r.coin)} por $${fmtUSD(beat)}`) : T(`Holding ${esc(r.coin)} would have done $${fmtUSD(-beat)} better`, `Mantener ${esc(r.coin)} habría rendido $${fmtUSD(-beat)} más`)}</div>
      </div>
      <div class="rp-chart rp-chart-end" id="rpChart"></div>
      <div class="rp-card">
        ${kv(T('Holding the coin, $1,000', 'Mantener la moneda, $1,000'), usd(sc.hold), cls(sc.hold))}
        ${kv(T('Max drawdown', 'Caída máxima'), sc.maxDd.toFixed(1) + '%')}
        ${kv(T('Worst moment', 'Peor momento'), `$${fmtUSD(sc.worst.eq)} ${sc.worst.t ? `<span class="rp-dim">${rel(sc.worst.t - r.win.start)}</span>` : ''}`)}
        ${kv(T('Trades', 'Operaciones'), sc.trades)}
        ${kv(T('Winning exits', 'Salidas ganadoras'), `${sc.wins} / ${sc.closes} · ${winRate}`)}
        ${kv(T('Fees paid', 'Comisiones'), '$' + fmtUSD(sc.fees))}
        ${kv(T('Funding', 'Funding'), r.funding == null ? T('unavailable', 'no disponible') : usd(-sc.funding), r.funding == null ? '' : cls(-sc.funding))}
        ${r.book.sz ? `<div class="rp-dim rp-note">${T('Your position was still open at the end; it is counted at the last price.', 'Tu posición seguía abierta al final; se cuenta al último precio.')}</div>` : ''}
      </div>
      <div class="rp-row2">
        <button class="rp-go" data-rp="again">${T('Another random day', 'Otro día al azar')} 🎲</button>
        <button class="rp-btn" data-rp="setup">${T('Change coin', 'Cambiar moneda')}</button>
      </div>
    </div>`
  mountChart()
  series.setData([...r.lead, ...r.play.slice(0, r.i)].map(toCandle))
  drawMarkers()
  chart.timeScale().fitContent()
}

window.__openMarketReplay = openReplay
