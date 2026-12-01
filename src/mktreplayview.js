/**
 * Infinite Forest (was "Market Replay": "market replay sounds kinda weird, can we change the name?")
 * — the screen. Pick a coin and a length; the day is random and stays hidden until
 * the end (src/mktreplay.js has the why and the rules). Then you trade it at speed, by hand or
 * with bots (src/mktreplaybots.js, and the Bot Pit's own via src/mktreplayarena.js), and the end reveals which day and hours it was, with a
 * scorecard, the run's history and your trades on the chart.
 *
 * Full screen on both shells (opened by window.__openMarketReplay from More / the sidebar), like
 * Global Chat. Reads through the app's metered transport (infoClient): per run one candle request,
 * one funding request, and the market list once per session for each coin's maximum leverage.
 *
 * The chart's time axis is RELATIVE (+2h 05m) during play. Real dates on it would say which day
 * this is, which is the one thing a replay must not tell you while it runs.
 *
 * Nothing is kept after a run: its history lives in the run and goes with it.
 */
import './mktreplay.css'
import { createChart, CandlestickSeries, createSeriesMarkers, LineStyle, CrosshairMode } from 'lightweight-charts'
import { infoClient } from './api.js'
import { fmtPrice, fmtUSD } from './format.js'
import { pickWindow, toBars, barPath, createBook, scorecard, START_CASH, BAR_MS, POOL_DAYS, maxLevIn, levChoices } from './mktreplay.js'
import { BOTS, readParams, heldBy } from './mktreplaybots.js'
import { ARENA, arenaById, arenaTag, needsOracle, makeArenaBot, load as loadArena, loadOracle } from './mktreplayarena.js'

const T = (en, es) => (window._T ? window._T(en, es) : en)
const L = (pair) => T(pair[0], pair[1])
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const LEAD_BARS = 24              // six hours of 15-minute candles drawn before the start
const STEPS = 12                  // price steps per candle (3 legs of the path × 4)
const COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE']
const LENGTHS = [{ h: 4 }, { h: 12 }, { h: 24 }]
const SPEEDS = [{ k: '1×', ms: 3000 }, { k: '2×', ms: 1500 }, { k: '4×', ms: 750 }, { k: '8×', ms: 375 }]
const UP = '#00e5a0', DOWN = '#ff4d6d'
// Chart time: seconds, offset so the lead-in is positive. The labels undo the offset.
const OFFSET = LEAD_BARS * BAR_MS / 1000 + BAR_MS / 1000

let ov = null, chart = null, series = null, markers = null, timer = null, lines = []
let run = null                     // the current replay
let setup = { coin: 'BTC', h: 12, speed: 1, bot: 'grid' }
try { Object.assign(setup, JSON.parse(localStorage.getItem('hliq_replay_setup') || '{}')) } catch {}
let _meta = null                   // Hyperliquid's market list, once per session

const saveSetup = () => { try { localStorage.setItem('hliq_replay_setup', JSON.stringify(setup)) } catch {} }
const sgn = (n) => (n > 0 ? '+' : n < 0 ? '−' : '')
const usd = (n, d = 2) => `${sgn(n)}$${fmtUSD(Math.abs(n), d)}`
const cls = (n) => (n > 0 ? 'rp-pos' : n < 0 ? 'rp-neg' : '')
// Relative time from the start of the trading window: "+2h 05m", "−1h 30m" in the lead-in.
function rel(ms) {
  const m = Math.round(ms / 60000), a = Math.abs(m)
  return `${m < 0 ? '−' : '+'}${Math.floor(a / 60)}h ${String(a % 60).padStart(2, '0')}m`
}
const relT = (t) => rel((t - OFFSET) * 1000)

/**
 * The coin's maximum leverage, from Hyperliquid's market list (read once per session). See
 * maxLevIn in src/mktreplay.js for why. Throws when the list cannot be read.
 */
async function maxLevOf(coin) {
  _meta ??= await infoClient.meta()
  return maxLevIn(_meta, coin)
}

/**
 * opts.host: a desktop tab pane to draw into ("make the infinite forest and the trade journal match
 * the size of the other tabs in desktop"). Without one (the phone), it opens full screen over the
 * page. In a pane there is no × (the tab bar is how you leave), and coming back to the tab finds
 * the run where it was, paused: switchTab calls __forestPause on the way out.
 */
let _bound = new WeakSet(), _visBound = false
export function openReplay(opts = {}) {
  document.getElementById('mobMoreDrawer')?.classList.remove('open')
  document.getElementById('mobMoreBackdrop')?.classList.remove('open')
  // The pane itself, or { host }: either way an Element, else full screen.
  const host = opts instanceof Element ? opts : opts?.host instanceof Element ? opts.host : null
  if (host) {
    const again = ov === host && host.childElementCount > 0
    ov = host
    ov.classList.add('rp-ov', 'rp-in-tab')
    if (!_bound.has(ov)) { _bound.add(ov); ov.addEventListener('click', onClick); ov.addEventListener('change', onChange) }
    if (again) { if (run && !run.done && series) chart?.timeScale().fitContent(); return }
  } else {
    if (!ov || ov.classList.contains('rp-in-tab')) {
      ov = document.getElementById('replayOverlay')
      if (!ov) {
        ov = document.createElement('div')
        ov.id = 'replayOverlay'
        ov.className = 'rp-ov'
        document.body.appendChild(ov)
      }
      if (!_bound.has(ov)) { _bound.add(ov); ov.addEventListener('click', onClick); ov.addEventListener('change', onChange) }
    }
  }
  if (!_visBound) { _visBound = true; document.addEventListener('visibilitychange', () => { if (document.hidden && run?.playing) pause() }) }
  ov.style.display = 'flex'
  renderSetup()
}
window.__forestPause = () => { if (run?.playing) pause() }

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
  ov.innerHTML = header(T('Infinite Forest', 'Bosque Infinito')) + `
    <div class="rp-body rp-setup">
      <p class="rp-lead">${T('Trade a stretch of the real market from the past, at speed, with a practice $1,000, by hand or with bots. The day is picked at random and kept hidden until the end, so what you remember about recent days cannot help you.',
        'Opera un tramo real del mercado pasado, acelerado, con $1,000 de práctica, a mano o con bots. El día se elige al azar y se oculta hasta el final, para que lo que recuerdes de los últimos días no te ayude.')}</p>
      <div class="rp-lbl">${T('Coin', 'Moneda')}</div>
      <div class="rp-chips">${COINS.map(c => `<button class="rp-chip${setup.coin === c ? ' on' : ''}" data-rp="coin" data-v="${c}">${c}</button>`).join('')}
        <input id="rpCoin" class="rp-in rp-coin-in" placeholder="${T('Other…', 'Otra…')}" value="${custom ? esc(setup.coin) : ''}" autocapitalize="characters" autocomplete="off"></div>
      <div class="rp-lbl">${T('Length', 'Duración')}</div>
      <div class="rp-chips">${LENGTHS.map(l => `<button class="rp-chip${setup.h === l.h ? ' on' : ''}" data-rp="len" data-v="${l.h}">${l.h}h</button>`).join('')}</div>
      <ul class="rp-rules">
        <li>${T(`A random start, any hour, from the last ~${POOL_DAYS} days. Never the last 2 days.`, `Un inicio al azar, a cualquier hora, de los últimos ~${POOL_DAYS} días. Nunca los últimos 2 días.`)}</li>
        <li>${T('15-minute candles, with 6 hours of chart before the start to read.', 'Velas de 15 minutos, con 6 horas de gráfico antes del inicio para leer.')}</li>
        <li>${T('Leverage up to what Hyperliquid allows on that coin. Real fees and funding. Stops count before targets when a candle touches both: the replay never flatters you.', 'Apalancamiento hasta lo que Hyperliquid permite en esa moneda. Comisiones y funding reales. Si una vela toca stop y objetivo, cuenta el stop: la repetición nunca te favorece.')}</li>
        <li>${T('Bots beside your own trades: the Bot Pit\'s (Oracle, Momentum, Bear…) on their own rules, and strategies you set: Grid, DCA, EMA cross, RSI dips, Breakout, Trailing stop.', 'Bots junto a tus operaciones: los del Bot Pit (Oracle, Momentum, Bear…) con sus propias reglas, y estrategias que ajustas: Grid, DCA, cruce EMA, caídas RSI, Ruptura, Stop dinámico.')}</li>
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
  ov.innerHTML = header(T('Infinite Forest', 'Bosque Infinito')) + `<div class="rp-body rp-center"><div class="rp-spin"></div><div>${T('Picking a random day…', 'Eligiendo un día al azar…')}</div></div>`
  let maxLev
  try { maxLev = await maxLevOf(coin) }
  catch (e) { return renderSetup(T(`Could not read Hyperliquid's market list: ${e.message}`, `No se pudo leer la lista de mercados de Hyperliquid: ${e.message}`)) }
  if (!maxLev) return renderSetup(T(`${coin} is not a perp market on Hyperliquid.`, `${coin} no es un mercado perp en Hyperliquid.`))
  // A coin listed recently has less history than the window allows: try a few draws, and keep
  // the first that comes back (nearly) whole.
  let bars = null, win = null
  for (let i = 0; i < 4 && !bars; i++) {
    win = pickWindow({ lenMs })
    if (!win) break
    let rows
    try { rows = await infoClient.candleSnapshot({ coin, interval: '15m', startTime: win.start - LEAD_BARS * BAR_MS, endTime: win.end - 1 }) }
    catch (e) { return renderSetup(T(`Could not load ${coin} candles: ${e.message}`, `No se pudieron cargar las velas de ${coin}: ${e.message}`)) }
    const b = toBars(rows)
    const inWin = b.filter(x => x.t >= win.start)
    if (inWin.length >= (lenMs / BAR_MS) * 0.9) bars = b
  }
  if (!ov || ov.style.display === 'none') return
  if (!bars) return renderSetup(T(`${coin} has no 15-minute history that far back on Hyperliquid. Pick another coin.`, `${coin} no tiene historial de 15 minutos tan atrás en Hyperliquid. Elige otra moneda.`))
  // Funding is real money in a held position. Unknown is shown as unknown, not as zero.
  let funding = null
  try {
    const f = await infoClient.fundingHistory({ coin, startTime: win.start, endTime: win.end })
    funding = (f ?? []).map(r => ({ time: +r.time, rate: +r.fundingRate })).filter(r => Number.isFinite(r.rate))
  } catch { funding = null }
  const lead = bars.filter(x => x.t < win.start)
  const play = bars.filter(x => x.t >= win.start)
  const book = createBook({ cash: START_CASH, maxLev, funding: funding ?? [] })
  book.px = play[0].o
  book.t = play[0].t
  run = {
    coin, win, lead, play, book, i: 0, step: 0, path: null, live: null, playing: false, done: false, funding, lenMs, toast: null,
    closes: lead.map(x => x.c), highs: lead.map(x => x.h), lows: lead.map(x => x.l),
    bots: [],                    // running: { def, inst, params }
    arena: null,                 // the Bot Pit bots' history from before the start, loaded on first use
    keys: {},                    // what each card was last drawn from, so typing is not wiped
  }
  renderPlay()
}

// ─── PLAY ─────────────────────────────────────────────────────────────────────
const timeOf = (t) => Math.floor((t - run.win.start) / 1000) + OFFSET
const toCandle = (b) => ({ time: timeOf(b.t), open: b.o, high: b.h, low: b.l, close: b.c })

function renderPlay() {
  const r = run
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
          <div class="rp-lbl">${T('Leverage', 'Apalancamiento')} <span class="rp-dim">(${T('max', 'máx')} ${r.book.maxLev}× ${T('on', 'en')} ${esc(r.coin)})</span></div>
          <div class="rp-chips" id="rpLev">${levChoices(r.book.maxLev).map(x => `<button class="rp-chip sm${r.book.lev === x ? ' on' : ''}" data-rp="lev" data-v="${x}">${x}×</button>`).join('')}</div>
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
        <div class="rp-card" id="rpBots"></div>
        <div class="rp-card" id="rpHist"></div>
      </div>
      <div class="rp-toast" id="rpToast" hidden></div>
    </div>`
  r.keys = {}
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
    timeScale: { borderVisible: false, rightOffset: 6, tickMarkFormatter: (t) => relT(t) },
    localization: { timeFormatter: (t) => relT(t), priceFormatter: (p) => fmtPrice(p) },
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
  for (const o of b.orders) add(o.px, o.side > 0 ? UP : DOWN, `${o.tag ? botName(o.tag) + ' ' : ''}${o.side > 0 ? T('buy', 'compra') : T('sell', 'venta')}`, LineStyle.Dotted)
}

function drawMarkers() {
  if (!markers) return
  markers.setMarkers(run.book.fills.map(f => ({
    time: timeOf(Math.floor(f.t / BAR_MS) * BAR_MS), position: f.side > 0 ? 'belowBar' : 'aboveBar',
    color: f.kind === 'liquidation' ? '#f59e0b' : f.side > 0 ? UP : DOWN, shape: f.side > 0 ? 'arrowUp' : 'arrowDown',
    text: f.kind === 'liquidation' ? 'LIQ' : f.kind === 'stop' ? 'SL' : f.kind === 'target' ? 'TP' : f.tag ? '🤖' : '',
  })).sort((a, c) => a.time - c.time))
}

const botName = (id) => {
  if (String(id).startsWith('pit:')) return arenaById(id.slice(4))?.name ?? id
  const d = BOTS.find(x => x.id === id); return d ? L(d.name) : id
}
// A Bot Pit bot in the Bots card: no settings to choose, its own rule and numbers.
const pitDef = (a) => ({ id: arenaTag(a.id), name: [a.name, a.name], what: a.blurb, params: [], pit: a })
const defOf = (id) => String(id).startsWith('pit:') ? (arenaById(id.slice(4)) ? pitDef(arenaById(id.slice(4))) : null) : BOTS.find(x => x.id === id) ?? null
const every = (ms) => ms >= 864e5 ? T('once a day', 'una vez al día') : ms >= 3600e3 * 2 ? T(`every ${ms / 3600e3}h`, `cada ${ms / 3600e3} h`) : T('every hour', 'cada hora')
const kindName = (k) => ({
  market: T('market', 'mercado'), close: T('close', 'cierre'), limit: T('limit', 'límite'),
  stop: T('stop loss', 'stop loss'), target: T('take profit', 'toma de ganancia'), liquidation: T('LIQUIDATION', 'LIQUIDACIÓN'),
})[k] ?? k

// A card is rebuilt only when what it shows has changed: rebuilding it on every price step wiped
// whatever was being typed into its inputs.
function card(id, key, html) {
  const el = ov.querySelector('#' + id)
  if (!el || run.keys[id] === key) return el
  run.keys[id] = key
  el.innerHTML = html()
  return el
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

  card('rpPos', [b.sz, b.entry, b.tp, b.sl, b.lev, b.liquidated].join('|'), () => b.sz ? `
    <div class="rp-lbl">${T('Position', 'Posición')}</div>
    <div class="rp-posline"><b class="${b.sz > 0 ? 'rp-pos' : 'rp-neg'}">${b.sz > 0 ? 'LONG' : 'SHORT'} ${b.lev}×</b> <span id="rpNtl"></span> <b id="rpUpnl"></b></div>
    <div class="rp-kv"><span>${T('Entry', 'Entrada')}</span><span>${fmtPrice(b.entry)}</span></div>
    <div class="rp-kv"><span>${T('Liquidation', 'Liquidación')}</span><span style="color:#f59e0b">${b.liqPx() ? fmtPrice(b.liqPx()) : '—'}</span></div>
    <div class="rp-row2">
      <label><span class="rp-lbl">${T('Take profit', 'Tomar ganancia')}</span><input id="rpTp" class="rp-in" inputmode="decimal" value="${b.tp ? +b.tp.toPrecision(6) : ''}" placeholder="—"></label>
      <label><span class="rp-lbl">${T('Stop loss', 'Stop loss')}</span><input id="rpSl" class="rp-in" inputmode="decimal" value="${b.sl ? +b.sl.toPrecision(6) : ''}" placeholder="—"></label>
    </div>
    <div class="rp-row2"><button class="rp-btn" data-rp="tpsl">${T('Set TP / SL', 'Fijar TP / SL')}</button><button class="rp-btn rp-closebtn" data-rp="closepos">${T('Close position', 'Cerrar posición')}</button></div>`
    : `<div class="rp-lbl">${T('Position', 'Posición')}</div><div class="rp-dim rp-flat">${b.liquidated ? T('Liquidated. The account is empty.', 'Liquidado. La cuenta está vacía.') : T('Flat. Press ▶ and open a trade, or start a bot.', 'Sin posición. Pulsa ▶ y abre una operación, o inicia un bot.')}</div>`)
  if (b.sz) {
    const u = b.upnl()
    const up = el('rpUpnl'); if (up) { up.textContent = usd(u); up.className = cls(u) }
    const nt = el('rpNtl'); if (nt) nt.textContent = '$' + fmtUSD(b.notional(), 0)
  }
  const bpEl = el('rpBp')
  if (bpEl) bpEl.textContent = `${T('buying power', 'poder de compra')} $${fmtUSD(Math.max(0, eq * b.lev - b.notional()), 0)}`
  card('rpOrders', b.orders.map(o => o.oid).join(','), () => b.orders.length ? `<div class="rp-lbl">${T('Resting orders', 'Órdenes abiertas')}</div>` + b.orders.map(o =>
    `<div class="rp-kv"><span class="${o.side > 0 ? 'rp-pos' : 'rp-neg'}">${o.tag ? '🤖 ' + esc(botName(o.tag)) + ' · ' : ''}${o.side > 0 ? T('Buy', 'Compra') : T('Sell', 'Venta')} $${fmtUSD(o.usd, 0)} @ ${fmtPrice(o.px)}</span>${o.tag ? '' : `<button class="rp-mini" data-rp="cancel" data-v="${o.oid}">×</button>`}</div>`).join('') : '')
  paintBots()
  card('rpHist', String(b.fills.length), () => histHtml(T('History · this run', 'Historial · esta partida')))
  drawLines()
  drawMarkers()
}

// ─── BOTS ─────────────────────────────────────────────────────────────────────
function paintBots() {
  const r = run
  const def = defOf(setup.bot) ?? BOTS[0]
  const saved = setup.botParams?.[def.id] ?? {}
  const pitNote = def.pit ? `<div class="rp-dim rp-botwhat">${T(`${def.pit.lev}× · up to ${def.pit.max} positions live, one here · looks ${every(def.pit.every)}. Live it picks among the 25 most-traded markets; here its rule is applied to ${esc(r.coin)} alone${needsOracle(def.pit.id) ? ', and the Oracle\'s score is read without the order book, which a past day does not have' : ''}.`,
      `${def.pit.lev}× · hasta ${def.pit.max} posiciones en vivo, una aquí · revisa ${every(def.pit.every)}. En vivo elige entre los 25 mercados más operados; aquí su regla se aplica solo a ${esc(r.coin)}${needsOracle(def.pit.id) ? ', y la puntuación del Oráculo se lee sin el libro de órdenes, que un día pasado no tiene' : ''}.`)}</div>` : ''
  card('rpBots', [def.id, r.bots.map(x => x.def.id).join(','), r.book.liquidated, r.done].join('|'), () => `
    <div class="rp-lbl">${T('Bots', 'Bots')}</div>
    ${r.bots.map(x => `<div class="rp-kv"><span>🤖 <b>${esc(L(x.def.name))}</b> <span class="rp-dim">${esc(x.def.pit ? `${x.def.pit.lev}× · ${T('Bot Pit', 'Bot Pit')}` : paramLine(x.def, x.params))}</span>${x.def.pit ? `<span class="rp-dim rp-botwhy" id="rpBotWhy-${x.def.id.replace(':', '-')}"></span>` : ''}</span><span class="rp-botr"><span id="rpBotPnl-${x.def.id.replace(':', '-')}"></span><button class="rp-mini" data-rp="botstop" data-v="${x.def.id}">${T('Stop', 'Parar')}</button></span></div>`).join('')}
    <div class="rp-botpick">
      <select id="rpBotSel" class="rp-in">
        <optgroup label="${T('Bot Pit bots', 'Bots del Bot Pit')}">${ARENA.map(a => `<option value="${arenaTag(a.id)}"${arenaTag(a.id) === def.id ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}</optgroup>
        <optgroup label="${T('Strategies', 'Estrategias')}">${BOTS.map(x => `<option value="${x.id}"${x.id === def.id ? ' selected' : ''}>${esc(L(x.name))}</option>`).join('')}</optgroup>
      </select>
    </div>
    <div class="rp-dim rp-botwhat">${esc(L(def.what))}</div>${pitNote}
    <div class="rp-botparams"${def.params.length ? '' : ' hidden'}>${def.params.map(q => `<label><span class="rp-lbl">${esc(L(q.label))}</span><input class="rp-in" data-bp="${q.k}" inputmode="decimal" value="${saved[q.k] ?? q.def}"></label>`).join('')}</div>
    <button class="rp-btn rp-botgo" data-rp="botstart"${r.bots.some(x => x.def.id === def.id) || r.book.liquidated ? ' disabled' : ''}>${r.bots.some(x => x.def.id === def.id) ? T('Running', 'En marcha') : T('Start bot', 'Iniciar bot')}</button>`)
  // What each running bot holds, live, and why a Bot Pit bot last acted.
  for (const x of r.bots) {
    if (x.def.pit) {
      const w = ov.querySelector('#rpBotWhy-' + x.def.id.replace(':', '-'))
      const j = x.inst.journal?.at(-1)
      if (w) w.textContent = j ? ' · ' + j.why : ''
    }
    const s = ov.querySelector('#rpBotPnl-' + x.def.id.replace(':', '-'))
    if (!s) continue
    const h = heldBy(r.book, x.def.id)
    s.textContent = h ? `${h > 0 ? 'L' : 'S'} $${fmtUSD(Math.abs(h) * r.book.px, 0)}` : x.def.id === 'trail' ? '' : T('flat', 'plano')
    s.className = 'rp-dim'
  }
}
const paramLine = (def, p) => def.params.map(q => `${L(q.label).split(' ')[0]} ${p[q.k]}`).join(' · ')

async function startBot() {
  const r = run
  const def = defOf(setup.bot)
  if (!def || r.bots.some(x => x.def.id === def.id)) return
  if (def.pit) return startPit(def)
  const raw = {}
  ov.querySelectorAll('#rpBots [data-bp]').forEach(i => { raw[i.dataset.bp] = i.value })
  const params = readParams(def, raw)
  setup.botParams = { ...(setup.botParams ?? {}), [def.id]: params }
  saveSetup()
  const inst = def.make(params)
  r.bots.push({ def, inst, params })
  inst.start?.({ book: r.book })
  drainMsgs()
  toast(T(`${L(def.name)} started`, `${L(def.name)} iniciado`))
  paint()
}
/**
 * A Bot Pit bot needs the coin's history from before the start (src/mktreplayarena.js load): daily
 * and hourly for all of them, 4h and weekly too for the Oracle's two. Once per run.
 */
async function startPit(def) {
  const r = run
  if (r.loadingPit) return
  r.loadingPit = true
  const was = r.playing
  if (was) pause()
  toast(T(`Loading ${def.pit.name}'s history…`, `Cargando el historial de ${def.pit.name}…`))
  const get = (interval, startTime, endTime) => infoClient.candleSnapshot({ coin: r.coin, interval, startTime, endTime })
  try {
    if (!r.arena) r.arena = await loadArena({ start: r.win.start, get, funding: (startTime, endTime) => infoClient.fundingHistory({ coin: r.coin, startTime, endTime }) })
    if (needsOracle(def.pit.id)) await loadOracle(r.arena, { start: r.win.start, get })
  } catch (e) {
    r.loadingPit = false
    return toast(T(`Could not load its history: ${e.message}`, `No se pudo cargar su historial: ${e.message}`))
  }
  r.loadingPit = false
  if (run !== r || r.done || r.bots.some(x => x.def.id === def.id)) return
  const inst = makeArenaBot(def.pit, () => ({
    coin: r.coin, data: r.arena, barMs: BAR_MS,
    // What has happened by now: the closed bars, and the one forming.
    played: () => [...r.play.slice(0, r.i), ...(r.step && r.live ? [{ ...r.live }] : [])],
    rates: [...r.arena.fundingBefore, ...(r.funding ?? [])],
  }))
  r.bots.push({ def, inst, params: {} })
  inst.start({ book: r.book })
  drainMsgs()
  toast(T(`${def.pit.name} started`, `${def.pit.name} iniciado`))
  paint()
  if (was) play()
}

function stopBot(id) {
  const r = run
  const x = r.bots.find(b => b.def.id === id)
  if (!x) return
  x.inst.stop?.({ book: r.book })
  r.bots = r.bots.filter(b => b !== x)
  const h = heldBy(r.book, id)
  toast(h ? T(`${L(x.def.name)} stopped. What it holds is still open: close it from Position.`, `${L(x.def.name)} parado. Lo que tiene sigue abierto: ciérralo en Posición.`) : T(`${L(x.def.name)} stopped`, `${L(x.def.name)} parado`))
  paint()
}
// At each candle's close: what has happened so far, never what comes next.
function runBots(bar) {
  const r = run
  r.closes.push(bar.c); r.highs.push(bar.h); r.lows.push(bar.l)
  for (const x of r.bots) {
    if (r.book.liquidated) break
    try { x.inst.onBar({ book: r.book, bar, closes: r.closes, highs: r.highs, lows: r.lows }) } catch (e) { console.warn('replay bot', x.def.id, e) }
  }
}

// ─── HISTORY ──────────────────────────────────────────────────────────────────
// The run's trades, newest first. Lives with the run: a new run starts empty, nothing is saved.
function histHtml(title) {
  const r = run, fills = r.book.fills
  if (!fills.length) return `<div class="rp-lbl">${title}</div><div class="rp-dim rp-flat">${T('No trades yet.', 'Aún no hay operaciones.')}</div>`
  return `<div class="rp-lbl">${title} <span class="rp-dim">(${fills.length})</span></div>
    <div class="rp-hist">${fills.slice().reverse().map(f => `
      <div class="rp-hrow">
        <span class="rp-dim rp-htime">${rel(f.t - r.win.start)}</span>
        <span class="rp-hwho">${f.tag ? '🤖 ' + esc(botName(f.tag)) : T('You', 'Tú')}</span>
        <span class="rp-hpnl ${cls(f.pnl)}">${f.pnl ? usd(f.pnl) : ''}</span>
        <span><span class="${f.side > 0 ? 'rp-pos' : 'rp-neg'}">${f.side > 0 ? T('Buy', 'Compra') : T('Sell', 'Venta')} $${fmtUSD(f.sz * f.px, 0)}</span> <span class="rp-dim">${kindName(f.kind)} @ ${fmtPrice(f.px)}</span></span>
      </div>`).join('')}</div>`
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
    else if (m.kind === 'limit' && !m.tag) toast(T(`Limit filled at ${fmtPrice(m.px)}`, `Límite ejecutado en ${fmtPrice(m.px)}`))
    else if (m.kind === 'botstop') toast(T(`${botName(m.tag)}: stop hit at ${fmtPrice(m.px)}`, `${botName(m.tag)}: stop en ${fmtPrice(m.px)}`))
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
    runBots(bar)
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
  run.book.msgs.length = 0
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

function onChange(e) {
  if (e.target.id === 'rpBotSel' && run) { setup.bot = e.target.value; saveSetup(); run.keys.rpBots = null; paint() }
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
  if (a === 'botstart') return startBot()
  if (a === 'botstop') return stopBot(v)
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
  for (const x of r.bots) x.inst.stop?.({ book: r.book })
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
  // Who made what: your trades and each bot's, from the run's own fills.
  const byWho = {}
  for (const f of r.book.fills) { const w = f.tag ?? ''; byWho[w] = (byWho[w] ?? 0) + f.pnl - f.fee }
  const who = Object.keys(byWho)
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
      <div class="rp-cols">
        <div class="rp-card">
          ${kv(T('Holding the coin, $1,000', 'Mantener la moneda, $1,000'), usd(sc.hold), cls(sc.hold))}
          ${kv(T('Max drawdown', 'Caída máxima'), sc.maxDd.toFixed(1) + '%')}
          ${kv(T('Worst moment', 'Peor momento'), `$${fmtUSD(sc.worst.eq)} ${sc.worst.t ? `<span class="rp-dim">${rel(sc.worst.t - r.win.start)}</span>` : ''}`)}
          ${kv(T('Trades', 'Operaciones'), sc.trades)}
          ${kv(T('Winning exits', 'Salidas ganadoras'), `${sc.wins} / ${sc.closes} · ${winRate}`)}
          ${kv(T('Fees paid', 'Comisiones'), '$' + fmtUSD(sc.fees))}
          ${kv(T('Funding', 'Funding'), r.funding == null ? T('unavailable', 'no disponible') : usd(-sc.funding), r.funding == null ? '' : cls(-sc.funding))}
          ${who.length > 1 || who.some(Boolean) ? who.map(w => kv(w ? '🤖 ' + esc(botName(w)) + ' · ' + T('closed, after fees', 'cerrado, tras comisiones') : T('You · closed, after fees', 'Tú · cerrado, tras comisiones'), usd(byWho[w]), cls(byWho[w]))).join('') : ''}
          ${r.book.sz ? `<div class="rp-dim rp-note">${T('A position was still open at the end; it is counted at the last price.', 'Una posición seguía abierta al final; se cuenta al último precio.')}</div>` : ''}
        </div>
        <div class="rp-card">${histHtml(T('History · this run', 'Historial · esta partida'))}</div>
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

// window.__openMarketReplay is main.js's, which loads this module first. Overwriting it here made
// the second open of the desktop tab land full screen over the page.
