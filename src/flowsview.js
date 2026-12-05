/**
 * Research → Whale Flows: what known entities MOVED, on Hyperliquid and on-chain.
 * "can we add data like this?" (an on-chain "top BTC outflows by entity" table) → "do 3 and 2,
 * put it in research": 3 = the same idea for Hyperliquid's known accounts, 2 = a curated list of
 * Bitcoin addresses with sources.
 *
 * Data from serve-prod's /whale-flows (maths in src/flowcalc.js). Every figure is NET FLOW, and
 * the page says so before it shows one: the tweet behind the request read a hot wallet's outflow
 * as "Coinbase sold", and this must not teach anyone the same.
 *
 * Handed what it needs, never `state` (the Explorer's shape): openFlows({ T, host, visit }).
 * host: a desktop tab pane; without one (the phone) it opens full screen with a ×.
 */
import './flows.css'

let ctx = {}, ov = null, data = null, fetchedAt = 0, loading = false, failed = false
let win = (() => { try { return localStorage.getItem('hliq_flows_win') === '7d' ? '7d' : '24h' } catch { return '24h' } })()
const T = (en, es) => (ctx.T ? ctx.T(en, es) : en)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const usd = (v) => {
  if (v == null || !Number.isFinite(v)) return '—'
  const a = Math.abs(v), s = v > 0 ? '+' : v < 0 ? '−' : ''
  return s + '$' + (a >= 1e9 ? (a / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e3 ? (a / 1e3).toFixed(1) + 'K' : a.toFixed(0))
}
const btc = (v, sign = true) => {
  if (v == null || !Number.isFinite(v)) return '—'
  const a = Math.abs(v), s = sign ? (v > 0 ? '+' : v < 0 ? '−' : '') : ''
  if (a === 0) return '0 BTC'
  return s + (a >= 100 ? a.toLocaleString(undefined, { maximumFractionDigits: 0 }) : a >= 1 ? a.toFixed(2) : a.toFixed(4)) + ' BTC'
}
const cls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '')
const ago = (t) => {
  if (!t) return ''
  const m = Math.max(0, Math.round((Date.now() - t) / 60000))
  return m < 1 ? T('just now', 'ahora') : m < 60 ? T(`${m} min ago`, `hace ${m} min`) : T(`${Math.round(m / 60)} h ago`, `hace ${Math.round(m / 60)} h`)
}
const short = (a) => a.length > 14 ? a.slice(0, 6) + '…' + a.slice(-4) : a

export function openFlows(c = {}) {
  ctx = c
  document.getElementById('mobMoreDrawer')?.classList.remove('open')
  document.getElementById('mobMoreBackdrop')?.classList.remove('open')
  if (c.host instanceof Element) {
    ov = c.host
    ov.classList.add('wf-ov', 'wf-in-tab')
  } else {
    if (!ov || ov.classList.contains('wf-in-tab')) {
      ov = document.getElementById('flowsOverlay')
      if (!ov) { ov = document.createElement('div'); ov.id = 'flowsOverlay'; ov.className = 'wf-ov'; document.body.appendChild(ov) }
    }
  }
  bind(ov)
  ov.style.display = 'flex'
  render()
  if (!data || Date.now() - fetchedAt > 60_000) load()
}

async function load() {
  if (loading) return
  loading = true
  render()
  try {
    const r = await fetch('/whale-flows', { cache: 'no-store' })
    const j = await r.json().catch(() => null)
    if (r.ok && j?.hl) { data = j; failed = false } else failed = true
  } catch { failed = true }
  loading = false; fetchedAt = Date.now()
  render()
}

const _bound = new WeakSet()
function bind(el) {
  if (_bound.has(el)) return
  _bound.add(el)
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-wf]')
    if (!b) return
    const a = b.dataset.wf
    if (a === 'close') { ov.style.display = 'none'; ov.innerHTML = '' }
    else if (a === 'win') { win = b.dataset.win; try { localStorage.setItem('hliq_flows_win', win) } catch {}; render() }
    else if (a === 'reload') load()
    else if (a === 'visit') ctx.visit?.(b.dataset.addr)
  })
}

function render() {
  if (!ov) return
  const head = `<div class="wf-head">
    <span class="wf-title">${T('Whale Flows', 'Flujos de ballenas')}</span>
    <span class="wf-seg" role="group">${['24h', '7d'].map(w => `<button type="button" data-wf="win" data-win="${w}" class="${win === w ? 'on' : ''}" aria-pressed="${win === w}">${w}</button>`).join('')}</span>
    ${ov.classList.contains('wf-in-tab') ? '' : `<button type="button" class="wf-x" data-wf="close" aria-label="${esc(T('Close', 'Cerrar'))}">×</button>`}
  </div>`
  const note = `<p class="wf-note"><b>${T('Net flow, not sales.', 'Flujo neto, no ventas.')}</b> ${T(
    'What known entities moved over the window. Coins leaving an exchange or a custodian are as often withdrawals or a custody shuffle as a sale, and a position that grew and shrank again inside the window nets to nothing here.',
    'Lo que movieron entidades conocidas en el periodo. Que salgan monedas de un exchange o custodio suele ser un retiro o un movimiento interno tanto como una venta, y una posición que creció y volvió a bajar dentro del periodo aquí suma cero.')}</p>`
  let body
  if (!data) {
    body = `<div class="wf-empty">${loading ? T('Loading…', 'Cargando…') : failed
      ? `${T('Not available yet: the first round runs a minute after the server starts.', 'Aún no disponible: la primera ronda empieza un minuto después de arrancar el servidor.')} <button type="button" class="wf-btn" data-wf="reload">${T('Retry', 'Reintentar')}</button>`
      : ''}</div>`
  } else body = hlHtml() + btcHtml()
  ov.innerHTML = `<div class="wf">${head}${note}${body}</div>`
}

function windowNote(f) {
  if (!f) return `<span class="wf-badge">${T('collecting', 'recopilando')}</span>`
  if (f.partial) return `<span class="wf-badge" title="${esc(T('Not watched for the whole window yet', 'Aún no se observó el periodo completo'))}">${T('since', 'desde')} ${esc(ago(f.from))}</span>`
  return ''
}

function hlHtml() {
  const rows = (data.hl ?? []).map(r => ({ ...r, f: r.flows?.[win] ?? null }))
  rows.sort((a, b) => Math.abs(b.f?.net ?? 0) - Math.abs(a.f?.net ?? 0))
  const coins = (data.coins?.[win] ?? []).slice(0, 8)
  const chips = coins.length ? `<div class="wf-coins">${coins.map(c => `<span class="wf-chip ${cls(c.usd)}"><b class="notranslate">${esc(c.coin)}</b> ${usd(c.usd)}<i>${c.buyers ? `${c.buyers}↑` : ''}${c.sellers ? ` ${c.sellers}↓` : ''}</i></span>`).join('')}</div>` : ''
  const tr = rows.map(r => {
    const top = (r.f?.coins ?? []).slice(0, 3)
    return `<div class="wf-row">
      <button type="button" class="wf-name" data-wf="visit" data-addr="${esc(r.addr)}" title="${esc(T('Open this account', 'Abrir esta cuenta'))}"><b class="notranslate">${esc(r.name)}</b><span>${esc(r.tag)} · <span class="notranslate">${esc(short(r.addr))}</span></span></button>
      <div class="wf-net ${cls(r.f?.net)}">${r.f ? usd(r.f.net) : '—'} ${windowNote(r.f)}${r.stale ? `<span class="wf-badge warn">${T('last read failed', 'falló la última lectura')}</span>` : ''}</div>
      <div class="wf-moves">${top.length ? top.map(c => `<span class="wf-chip ${cls(c.usd)}"><b class="notranslate">${esc(c.coin)}</b> ${usd(c.usd)}</span>`).join('') : (r.f ? `<span class="wf-dim">${T('no change', 'sin cambios')}</span>` : '')}</div>
      <a class="wf-src" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.src)} ↗</a>
    </div>`
  }).join('')
  return `<section class="wf-sec">
    <div class="wf-sec-h"><h3>${T('On Hyperliquid — known accounts', 'En Hyperliquid — cuentas conocidas')}</h3><span class="wf-dim">${T('perp positions, main dex', 'posiciones perp, dex principal')} · ${esc(ago(data.hlAt))}</span></div>
    <p class="wf-sub">${T('The change in each account\'s positions: + net bought (longer or less short), − net sold.', 'El cambio en las posiciones de cada cuenta: + compra neta (más largo o menos corto), − venta neta.')}</p>
    ${chips}
    <div class="wf-table">${tr}</div>
  </section>`
}

function btcHtml() {
  const px = data.btcPx
  const tr = (data.btc ?? []).map(r => {
    const f = r.flows?.[win] ?? null
    const part = f?.partial ? `<span class="wf-badge" title="${esc(T('More transactions than one round reads; older ones in this window not counted', 'Más transacciones de las que lee una ronda; las más antiguas del periodo no se cuentan'))}">${T('partial', 'parcial')}</span>` : ''
    return `<div class="wf-row">
      <div class="wf-name"><b class="notranslate">${esc(r.name)}</b><span>${esc(r.tag)} · <a class="notranslate" href="https://mempool.space/address/${esc(r.addr)}" target="_blank" rel="noopener">${esc(short(r.addr))} ↗</a></span></div>
      <div class="wf-net ${cls(f?.net)}">${f ? btc(f.net) : '—'}${f && px ? `<span class="wf-usd">${usd(f.net * px)}</span>` : ''} ${part}${r.stale ? `<span class="wf-badge warn">${T('last read failed', 'falló la última lectura')}</span>` : ''}</div>
      <div class="wf-moves">${f ? `<span class="wf-dim">${T('in', 'entró')} ${btc(f.in, false)} · ${T('out', 'salió')} ${btc(f.out, false)} · ${f.txs} tx</span>` : ''}<span class="wf-dim">${T('holds', 'tiene')} ${btc(r.bal, false)}${px && r.bal != null ? ` (${usd(r.bal * px).replace('+', '')})` : ''}</span></div>
      <a class="wf-src" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.src)} ↗</a>
      <p class="wf-rownote">${esc(r.note)}</p>
    </div>`
  }).join('')
  return `<section class="wf-sec">
    <div class="wf-sec-h"><h3>${T('On-chain BTC — known wallets', 'BTC on-chain — wallets conocidas')}</h3><span class="wf-dim">mempool.space · ${esc(ago(data.btcAt))}</span></div>
    <p class="wf-sub">${T('Only addresses a named source publishes in full. Not tracked: the spot ETFs, Coinbase and Binance hot wallets and most governments — trackers publish those only truncated, or they change too often for a label to stay true.', 'Solo direcciones que una fuente publica completas. No se siguen: los ETF al contado, las hot wallets de Coinbase y Binance y la mayoría de gobiernos — los rastreadores solo las publican recortadas, o cambian demasiado para que una etiqueta siga siendo cierta.')}</p>
    <div class="wf-table">${tr}</div>
  </section>`
}

export const _test = { usd, btc, render, setData: (d) => { data = d } }
