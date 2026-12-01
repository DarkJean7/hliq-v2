/**
 * Explorer — the screen (src/explorer.js has the rules). Community → Explorer: search any account
 * by address, or by name among your wallets, the ones you looked at, and the well-known ones, and
 * see its stats: value, all-time PnL and ROE, PnL by period, a value/PnL chart, its recent trading
 * (orders, win rate, fees, the markets it trades most), open positions including HIP-3, and its
 * latest trades. "Open in dashboard" is the leaderboard's Visit; "Copy trade" the copy sheet.
 *
 * The avatar is a placeholder (avatarHtml): a gradient from the address with a silhouette. The
 * default picture the user may add later goes in through the one function that draws it.
 *
 * Full screen on both shells, like the Trade Journal. Read-only, public data, through the metered
 * client: the portfolio and positions first (the card paints), then 30 days of fills (up to ~120
 * weight for a busy wallet). A profile is kept for two minutes, so going back and forth is free.
 */
import './explorer.css'
import { createChart, AreaSeries } from 'lightweight-charts'
import { infoClient, fetchClearinghouseState } from './api.js'
import { fmtPrice, fmtUSD } from './format.js'
import { search, isAddr, shortAddr, knownList, avatarColors, profileOf, seriesOf, tradeStats } from './explorer.js'

const DAY = 864e5
const RECENT_KEY = 'hliq_explorer_recent'
const CACHE_MS = 120e3
let T = (en) => en
let ctx = {}
let ov = null, chart = null
let view = { addr: null, win: 'month', kind: 'value' }
const cache = new Map()            // addr → { at, portfolio, cs, fills, err }

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const sgn = (x) => (x > 0 ? '+' : x < 0 ? '−' : '')
const dp = (x) => (Math.abs(x) < 100 ? 2 : 0)
const usd = (x) => `${sgn(x)}$${fmtUSD(Math.abs(x), dp(x))}`
const money = (x) => `$${fmtUSD(Math.abs(x), dp(x))}`
const cls = (x) => (x > 0 ? 'ex-pos' : x < 0 ? 'ex-neg' : '')
function compact(x) {
  const a = Math.abs(x)
  if (a >= 1e9) return `$${(a / 1e9).toFixed(2)}B`
  if (a >= 1e6) return `$${(a / 1e6).toFixed(2)}M`
  if (a >= 1e4) return `$${(a / 1e3).toFixed(1)}K`
  return money(a)
}
function ago(t) {
  const m = Math.round((Date.now() - t) / 60e3)
  if (m < 60) return T(`${m}m ago`, `hace ${m} min`)
  if (m < 48 * 60) return T(`${Math.round(m / 60)}h ago`, `hace ${Math.round(m / 60)} h`)
  return T(`${Math.round(m / 1440)}d ago`, `hace ${Math.round(m / 1440)} d`)
}

/**
 * The avatar placeholder, in one place so a default (or a real picture) can replace it later:
 * pass `img` and it is drawn instead, the gradient kept behind it for while it loads.
 */
export function avatarHtml(addr, size = 64, img = null) {
  const [a, b] = avatarColors(addr)
  return `<span class="ex-av" data-avatar="${esc(String(addr).toLowerCase())}" style="width:${size}px;height:${size}px;background:linear-gradient(135deg,${a},${b})">${img
    ? `<img src="${esc(img)}" alt="" loading="lazy">`
    : `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="9" r="4" fill="rgba(255,255,255,.85)"/><path d="M4.5 20.5c1.2-3.6 4.2-5.5 7.5-5.5s6.3 1.9 7.5 5.5" fill="rgba(255,255,255,.85)"/></svg>`}</span>`
}

// Names: your wallets first, then the ones you have looked at, then the well-known.
function candidates() {
  const mine = (ctx.saved?.() ?? []).filter(w => isAddr(w.addr)).map(w => ({ addr: w.addr.toLowerCase(), name: w.label || shortAddr(w.addr), tag: T('Your wallet', 'Tu wallet'), src: 'mine' }))
  return [...mine, ...recent(), ...knownList()]
}
function nameOf(addr) {
  const k = addr.toLowerCase()
  return candidates().find(c => c.addr === k && c.name && c.name !== shortAddr(addr)) ?? null
}
function recent() { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]').filter(r => isAddr(r.addr)) } catch { return [] } }
function remember(addr, name) {
  try {
    const list = [{ addr: addr.toLowerCase(), name: name || '', tag: T('Viewed', 'Visto'), src: 'recent' }, ...recent().filter(r => r.addr !== addr.toLowerCase())].slice(0, 8)
    localStorage.setItem(RECENT_KEY, JSON.stringify(list))
  } catch {}
}

/** ctx: { T, saved(): [{addr,label}], allMetas, visit(addr), copy(addr,name), addr? } */
export function openExplorer(c = {}) {
  ctx = c
  T = c.T ?? T
  document.getElementById('mobMoreDrawer')?.classList.remove('open')
  document.getElementById('mobMoreBackdrop')?.classList.remove('open')
  // c.host: a desktop tab pane, the size of every other tab, no ×. Coming back to the tab finds
  // what was left there (a profile stays open). Without one (the phone) it opens full screen.
  if (c.host instanceof Element) {
    const again = ov === c.host && c.host.childElementCount > 0 && !c.addr
    ov = c.host
    ov.classList.add('ex-ov', 'ex-in-tab')
    bind(ov)
    ov.style.display = 'flex'
    if (again) return
  } else {
    if (!ov || ov.classList.contains('ex-in-tab')) {
      ov = document.getElementById('explorerOverlay')
      if (!ov) {
        ov = document.createElement('div')
        ov.id = 'explorerOverlay'
        ov.className = 'ex-ov'
        document.body.appendChild(ov)
      }
    }
    bind(ov)
    ov.style.display = 'flex'
  }
  if (c.addr && isAddr(c.addr)) return openProfile(c.addr)
  renderSearch()
}
const _bound = new WeakSet()
function bind(el) {
  if (_bound.has(el)) return
  _bound.add(el)
  el.addEventListener('click', onClick)
  el.addEventListener('input', onInput)
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'exQ') { e.preventDefault(); go(e.target.value) } })
}
function close() { destroyChart(); if (ov) { ov.style.display = 'none'; ov.innerHTML = '' } view.addr = null }
function head(back = false) {
  return `<div class="ex-head">${back ? `<button class="ex-back" data-ex="search">‹</button>` : ''}<span class="ex-title">${T('Explorer', 'Explorador')}</span><button class="ex-x" data-ex="close" aria-label="${T('Close', 'Cerrar')}">×</button></div>`
}

// ─── SEARCH ───────────────────────────────────────────────────────────────────
function rowHtml(c) {
  return `<button class="ex-row" data-ex="open" data-v="${esc(c.addr)}">${avatarHtml(c.addr, 36)}<span class="ex-rowt"><b>${esc(c.name || shortAddr(c.addr))}</b><span class="ex-dim">${esc(shortAddr(c.addr))}${c.tag ? ' · ' + esc(c.tag) : ''}</span></span><span class="ex-chev">›</span></button>`
}
function renderSearch(err = '') {
  destroyChart()
  view.addr = null
  const mine = candidates().filter(c => c.src === 'mine'), rec = recent(), known = knownList()
  const section = (title, list) => list.length ? `<div class="ex-lbl">${title}</div><div class="ex-list">${list.map(rowHtml).join('')}</div>` : ''
  ov.innerHTML = head() + `<div class="ex-body">
    <div class="ex-search">
      <input id="exQ" class="ex-in" placeholder="${T('Search an address (0x…) or a name', 'Busca una dirección (0x…) o un nombre')}" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search">
      <button class="ex-go" data-ex="go">${T('Search', 'Buscar')}</button>
    </div>
    ${err ? `<div class="ex-err">${esc(err)}</div>` : ''}
    <div id="exMatches"></div>
    <div id="exLists">
      ${section(T('Your wallets', 'Tus wallets'), mine)}
      ${section(T('Recently viewed', 'Vistos recientemente'), rec)}
      ${section(T('Well-known accounts', 'Cuentas conocidas'), known)}
    </div>
  </div>`
}
function onInput(e) {
  if (e.target.id !== 'exQ') return
  const { matches } = search(e.target.value, candidates())
  const m = ov.querySelector('#exMatches'), l = ov.querySelector('#exLists')
  if (m) m.innerHTML = matches.length ? `<div class="ex-list">${matches.map(rowHtml).join('')}</div>` : ''
  if (l) l.hidden = !!e.target.value.trim()
}
function go(q) {
  const { addr, matches } = search(q, candidates())
  if (addr) return openProfile(addr)
  if (matches.length === 1) return openProfile(matches[0].addr)
  if (!matches.length) renderSearch(T('Not an address, and no account by that name here. Paste the full 0x address.', 'No es una dirección ni hay una cuenta con ese nombre. Pega la dirección 0x completa.'))
}

// ─── PROFILE ──────────────────────────────────────────────────────────────────
async function openProfile(addr) {
  addr = addr.toLowerCase()
  view = { addr, win: view.addr === addr ? view.win : 'month', kind: view.addr === addr ? view.kind : 'value' }
  const nm = nameOf(addr)
  remember(addr, nm?.name)
  let c = cache.get(addr)
  if (!c || Date.now() - c.at > CACHE_MS) {
    c = { at: Date.now(), portfolio: undefined, cs: undefined, fills: undefined }
    cache.set(addr, c)
    renderProfile()
    const metas = ctx.allMetas ?? (ctx.allMetas = await infoClient.allPerpMetas().catch(() => null))
    const [p, s] = await Promise.all([
      infoClient.portfolio({ user: addr }).catch(() => null),
      fetchClearinghouseState(addr, metas).catch(() => null),
    ])
    c.portfolio = p; c.cs = s
    if (view.addr === addr) renderProfile()
    c.fills = await infoClient.userFillsByTime({ user: addr, startTime: Date.now() - 30 * DAY, reversed: true }).catch(() => null)
  }
  if (view.addr === addr) renderProfile()
}

function renderProfile() {
  destroyChart()
  const addr = view.addr, c = cache.get(addr) ?? {}
  const nm = nameOf(addr)
  const loading = c.portfolio === undefined
  const P = loading ? null : profileOf(addr, c.portfolio, c.cs)
  const st = c.fills === undefined ? undefined : c.fills ? tradeStats(c.fills) : null
  const tile = (k, v, cl = '') => `<div class="ex-tile"><span class="ex-dim">${k}</span><b class="${cl}">${v}</b></div>`
  const per = (k, label) => { const v = P?.periods?.[k]; return `<div class="ex-per"><span class="ex-dim">${label}</span><b class="${cls(v ?? 0)}">${v == null ? '—' : usd(v)}</b></div>` }
  const pos = (P?.positions ?? []).map(x => x.position).sort((a, b) => Math.abs(+b.positionValue) - Math.abs(+a.positionValue))
  ov.innerHTML = head(true) + `<div class="ex-body">
    <div class="ex-hero">
      ${avatarHtml(addr, 72)}
      <div class="ex-who">
        <div class="ex-name">${esc(nm?.name ?? T('Unnamed account', 'Cuenta sin nombre'))}${nm?.tag ? ` <span class="ex-tag">${esc(nm.tag)}</span>` : ''}</div>
        <button class="ex-addr" data-ex="copy" title="${T('Copy address', 'Copiar dirección')}">${esc(shortAddr(addr))} <span class="ex-dim" id="exCopied">⧉</span></button>
      </div>
    </div>
    ${loading ? `<div class="ex-loading"><div class="ex-spin"></div>${T('Reading the account…', 'Leyendo la cuenta…')}</div>`
      : !P ? `<div class="ex-empty">${T('Hyperliquid has no history for this address. It may never have traded, or the address is wrong.', 'Hyperliquid no tiene historial para esta dirección. Puede que nunca haya operado o que la dirección esté mal.')}</div>`
      : `
    <div class="ex-tiles">
      ${tile(T('Account value', 'Valor de la cuenta'), compact(P.accountValue))}
      ${tile(T('All-time PnL', 'PnL total'), sgn(P.netPnl) + compact(P.netPnl), cls(P.netPnl))}
      ${tile('ROE', P.roe == null ? '—' : `${sgn(P.roe)}${Math.abs(P.roe).toFixed(1)}%`, cls(P.roe ?? 0))}
      ${tile(T('Volume, all time', 'Volumen total'), compact(P.totalVolume))}
    </div>
    <div class="ex-pers">${per('d', '24h')}${per('w', '7d')}${per('m', '30d')}${per('a', T('All', 'Todo'))}</div>
    <div class="ex-card">
      <div class="ex-chips">
        ${[['value', T('Value', 'Valor')], ['pnl', 'PnL']].map(([k, l]) => `<button class="ex-chip${view.kind === k ? ' on' : ''}" data-ex="kind" data-v="${k}">${l}</button>`).join('')}
        <span class="ex-sp"></span>
        ${[['day', '24h'], ['week', '7d'], ['month', '30d'], ['allTime', T('All', 'Todo')]].map(([k, l]) => `<button class="ex-chip sm${view.win === k ? ' on' : ''}" data-ex="win" data-v="${k}">${l}</button>`).join('')}
      </div>
      <div class="ex-chart" id="exChart"></div>
    </div>
    <div class="ex-cols">
      <div class="ex-card">
        <div class="ex-lbl">${T('Last 30 days of trading', 'Últimos 30 días')}</div>
        ${st === undefined ? `<div class="ex-dim">${T('Reading its trades…', 'Leyendo sus operaciones…')}</div>`
          : st === null ? `<div class="ex-dim">${c.fills ? T('No trades in the last 30 days.', 'Sin operaciones en los últimos 30 días.') : T('Could not read its trades.', 'No se pudieron leer sus operaciones.')}</div>`
          : `
        <div class="ex-kv"><span>${T('Trades (orders)', 'Operaciones (órdenes)')}</span><b>${st.orders.toLocaleString()}</b></div>
        <div class="ex-kv"><span>${T('Winning closes', 'Cierres ganadores')}</span><b>${st.winRate == null ? '—' : `${Math.round(st.winRate)}%`} <span class="ex-dim">${st.wins}/${st.closed}</span></b></div>
        <div class="ex-kv"><span>${T('Volume', 'Volumen')}</span><b>${compact(st.volume)}</b></div>
        <div class="ex-kv"><span>${T('Fees paid', 'Comisiones')}</span><b>${money(st.fees)}</b></div>
        <div class="ex-kv"><span>${T('Last trade', 'Última operación')}</span><b>${ago(st.lastAt)}</b></div>
        <div class="ex-lbl ex-mt">${T('Trades most', 'Más operado')}</div>
        ${st.top.map(x => `<div class="ex-bar"><span>${esc(x.coin)}</span><span class="ex-track"><span style="width:${Math.max(3, x.share * 100).toFixed(1)}%"></span></span><span class="ex-dim">${Math.round(x.share * 100)}%</span></div>`).join('')}
        ${st.capped ? `<div class="ex-dim ex-mt">${T('A very active account: this is its most recent 2,000 fills.', 'Cuenta muy activa: son sus 2.000 ejecuciones más recientes.')}</div>` : ''}`}
      </div>
      <div class="ex-card">
        <div class="ex-lbl">${T('Open positions', 'Posiciones abiertas')} <span class="ex-dim">${pos.length}</span></div>
        ${pos.length ? pos.slice(0, 12).map(p => {
          const sz = +p.szi, u = +p.unrealizedPnl
          return `<div class="ex-pos-row"><span><b>${esc(p.coin)}</b> <span class="ex-side ${sz > 0 ? 'ex-pos' : 'ex-neg'}">${sz > 0 ? 'LONG' : 'SHORT'}${p.leverage?.value ? ' ' + p.leverage.value + '×' : ''}</span><span class="ex-dim ex-sub">${compact(Math.abs(+p.positionValue))} · ${T('entry', 'entrada')} ${fmtPrice(+p.entryPx)}</span></span><b class="${cls(u)}">${usd(u)}</b></div>`
        }).join('') : `<div class="ex-dim">${T('No open positions.', 'Sin posiciones abiertas.')}</div>`}
      </div>
    </div>
    ${st?.recent?.length ? `<div class="ex-card">
      <div class="ex-lbl">${T('Latest trades', 'Últimas operaciones')}</div>
      ${st.recent.map(g => `<div class="ex-tr"><span class="ex-dim">${ago(g.time)}</span><span><b>${esc(g.coin)}</b> <span class="ex-dim">${esc(g.dir || (g.rawSide === 'B' ? 'Buy' : 'Sell'))}</span></span><span>${compact(g.notional)} @ ${fmtPrice(g.px)}</span><b class="${cls(g.closedPnl)}">${g.closedPnl ? usd(g.closedPnl) : ''}</b></div>`).join('')}
    </div>` : ''}
    <div class="ex-actions">
      <button class="ex-btn" data-ex="visit">${T('Open in dashboard', 'Abrir en el panel')}</button>
      <button class="ex-btn" data-ex="copytrade">⇄ ${T('Copy trade', 'Copiar')}</button>
      <a class="ex-btn" href="https://app.hyperliquid.xyz/explorer/address/${esc(addr)}" target="_blank" rel="noopener">${T('Hyperliquid explorer', 'Explorador de Hyperliquid')} ↗</a>
    </div>`}
  </div>`
  if (P) drawChart(c.portfolio)
}

function drawChart(portfolio) {
  const host = ov.querySelector('#exChart')
  if (!host) return
  const pts = seriesOf(portfolio, view.win, view.kind)
  if (pts.length < 2) { host.innerHTML = `<div class="ex-dim ex-nochart">${T('No history for this period.', 'Sin historial para este periodo.')}</div>`; return }
  const up = pts.at(-1).v >= pts[0].v
  const col = up ? '#00e5a0' : '#ff4d6d'
  const off = -new Date().getTimezoneOffset() * 60
  chart = createChart(host, {
    autoSize: true,
    layout: { background: { color: 'transparent' }, textColor: '#8b93a7', fontSize: 11, attributionLogo: false },
    grid: { vertLines: { visible: false }, horzLines: { color: 'rgba(255,255,255,0.05)' } },
    rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, timeVisible: view.win === 'day' || view.win === 'week' },
    localization: { priceFormatter: (p) => compact(p).replace('$-', '−$') },
    handleScroll: false, handleScale: false,
  })
  const s = chart.addSeries(AreaSeries, { lineColor: col, topColor: up ? 'rgba(0,229,160,.28)' : 'rgba(255,77,109,.28)', bottomColor: 'rgba(0,0,0,0)', lineWidth: 2, priceLineVisible: false })
  const seen = new Set()
  s.setData(pts.map(p => ({ time: Math.floor(p.t / 1000) + off, value: p.v })).filter(p => !seen.has(p.time) && seen.add(p.time)))
  chart.timeScale().fitContent()
}
function destroyChart() { try { chart?.remove() } catch {} chart = null }

// ─── EVENTS ───────────────────────────────────────────────────────────────────
function onClick(e) {
  const b = e.target.closest('[data-ex]')
  if (!b) return
  const a = b.dataset.ex, v = b.dataset.v
  if (a === 'close') return close()
  if (a === 'search') return renderSearch()
  if (a === 'go') return go(ov.querySelector('#exQ')?.value ?? '')
  if (a === 'open') return openProfile(v)
  if (!view.addr) return
  if (a === 'kind' || a === 'win') { view[a] = v; return renderProfile() }
  if (a === 'copy') {
    navigator.clipboard?.writeText(view.addr).then(() => { const el = ov.querySelector('#exCopied'); if (el) el.textContent = '✓' }).catch(() => {})
    return
  }
  if (a === 'visit') { const x = view.addr; close(); return ctx.visit?.(x) }
  if (a === 'copytrade') { const x = view.addr; const nm = nameOf(x)?.name ?? ''; close(); return ctx.copy?.(x, nm) }
}
