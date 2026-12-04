/**
 * The leaderboard's mini chart: every account's performance on one chart, above the board, on all
 * three boards (Real, Popular, Paper) and both shells. Asked: "add a mini chart in all categories
 * for the leaderboard tab, similar as the one in bot pit. add the end of the account performance
 * line … a joined circle containing the account img. make the mini chart expandable to full view.
 * include back button to return".
 *
 * Lines are % return, chained (src/lbseries.js), from serve-prod's /lb-series. The board's
 * renderers only leave an empty <div class="lbc-slot" data-lbc="real|popular|paper"> after their
 * category bar; this module fills every such slot it sees (a MutationObserver), so the six render
 * paths need no other change and a board repaint just gets the chart again from the cache.
 *
 * At the end of each line, its account's picture in a circle joined to the line (the letter
 * avatar under it, so a missing picture shows the letters). Press an avatar, a line or a name to
 * pick that account — its line on top, the rest faded. ⤢ opens it full screen; ← Back or Escape
 * closes it.
 *
 * All time only ("make the chart only all time. remove 30days"). The small chart draws the board's
 * first TOP in the board's own order, so a sort picks which; full screen draws every account the
 * board shows ("show all accounts … only in expanded mode").
 *
 * THE CHART FOLLOWS THE SORT: "the chart is not changing based on the type of sort selected (roe,
 * net pnl, value)". Sorting used to change only WHICH accounts were drawn and in what order --
 * and the colour is deliberately tied to the account rather than its rank, so that nobody moves
 * colour when the board is re-sorted. On a board with fewer accounts than the chart draws, that
 * left nothing to see at all: the Real board has five and the chart draws ten, so all three sorts
 * produced the same picture, pixel for pixel. The sorted metric is now the one plotted -- return
 * for ROE, dollars for Net PnL and Value -- so the chart answers the question the board is
 * ordered by. src/lbseries.js computes all three; which one is drawn is a client-side choice, so
 * changing sort redraws from cache and asks the server for nothing.
 */
import './lbchart.css'

const TOP = 10                     // lines in the small chart: the board's first ten, in its own order
const PALETTE = ['#60a5fa', '#a78bfa', '#22d3ee', '#f472b6', '#fbbf24', '#34d399', '#f97316', '#e879f9', '#94a3b8', '#84cc16']
const HOUR = 3600e3
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

/**
 * What each sort plots, and how its numbers read.
 *
 * `zero: true` keeps 0 on the axis: a return and a profit are both measured FROM nothing, and a
 * chart of them that does not show the line is meaningless. Account value is not -- forcing 0
 * onto a chart of $11,000 accounts squashes every line into the top inch.
 */
const METRICS = {
  // `from` is the series the line is drawn from. ROE is drawn from the PROFIT curve, not from the
  // chained return the server also sends: see anchor() for why those are different questions.
  // `scale` says how the line is held to its row -- a ratio for the two that start from nothing,
  // an offset for a balance that does not.
  roe:   { key: 'roe',   from: 'net',   scale: true,  zero: true,  money: false, label: ['ROE', 'ROE'] },
  net:   { key: 'net',   from: 'net',   scale: true,  zero: true,  money: true,  label: ['Net PnL', 'PnL neto'] },
  value: { key: 'value', from: 'value', scale: false, zero: false, money: true,  label: ['Account value', 'Valor de la cuenta'] },
}
const metricOf = (m) => METRICS[m] ?? METRICS.roe

/**
 * Hold a curve to the figure printed on its row.
 *
 * The chart draws Hyperliquid's portfolio curves; the board does its own arithmetic. They are not
 * the same number, and for ROE they are not even the same QUESTION: the board's ROE is profit
 * over the money put in (src/roe.js), while the curve's chained return compounds each period and
 * ignores deposits, so an account drained to nothing and reloaded reads near −100% forever.
 * Spartan showed −46.3% on the chart beside +224.5% on its row -- "Hype2 is kinda mismatching,
 * and maybe some others". Two numbers that disagree by three hundred points under one word are
 * worse than either of them alone.
 *
 * So ROE is drawn from the PROFIT curve rather than the chained one, and scaled to land on the
 * row: the line traces how the profit accumulated, and ends exactly where the board says it is.
 * Net PnL is the same curve against the row's dollars. Account VALUE is offset instead of scaled
 * -- the board's value includes spot and the portfolio's does not (an account reading $302 on the
 * board is $0.00 of perp equity), and scaling by a ratio to zero is not a number.
 *
 * Null when the row has no figure: the board prints a dash there, and a dash is not a line.
 */
function anchor(pts, mk, row) {
  const target = row?.[mk.key]
  if (!Number.isFinite(target)) return null
  const end = pts.at(-1)?.[1]
  if (!Number.isFinite(end)) return null
  if (!mk.scale) { const d = target - end; return d === 0 ? pts : pts.map(([t, v]) => [t, +(v + d).toFixed(2)]) }
  // A profit of nothing cannot be scaled UP to a profit of something -- but an account that has
  // made nothing has a return of nothing, and a flat line on zero is the honest answer rather
  // than no line at all. Only a curve that ends at nothing while its row claims something is
  // undrawable, and that is a disagreement no scaling can fix.
  if (!(Math.abs(end) > 1e-6)) return Math.abs(target) <= 1e-6 ? pts : null
  const k = target / end
  return k === 1 ? pts : pts.map(([t, v]) => [t, +(v * k).toFixed(4)])
}

const TRIES = 18
let ctx = null                     // { T, rows(mode), avatar(row) }
const cache = {}                   // mode → { at, series, fetchedAt, loading, failed }
const WIN = 'allTime'
let focus = null, full = null, uid = 0
const T = (en, es) => (ctx?.T ? ctx.T(en, es) : en)

/**
 * Wire it up once: rows(mode) → [{ key, name, addr }] in board order; avatar(row) → { url, color, text };
 * headers() → what to send with /lb-series (the dev PIN, so hidden rows come back to whoever sees them).
 */
export function initLbChart(opts) {
  ctx = opts
  if (typeof MutationObserver === 'undefined') return
  let queued = false
  new MutationObserver(() => {
    if (queued) return
    queued = true
    requestAnimationFrame(() => { queued = false; fillAll() })
  }).observe(document.body, { childList: true, subtree: true })
  addEventListener('resize', () => { document.querySelectorAll('.lbc-slot').forEach(el => { el.innerHTML = '' }); fillAll(); if (full) paintFull() })
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && full) closeFull() })
}

/** The slot a board leaves after its category bar. */
export const lbChartSlot = (mode) => `<div class="lbc-slot" data-lbc="${esc(mode)}"></div>`

async function load(mode, force = false) {
  const c = (cache[mode] ??= { series: null, fetchedAt: 0, loading: false, tries: 0 })
  if (c.loading || (!force && c.series && Date.now() - c.fetchedAt < 120e3)) return
  c.loading = true
  try {
    const r = await fetch('/lb-series?board=' + mode, { cache: 'no-store', headers: ctx?.headers?.() ?? {} })
    const j = await r.json().catch(() => null)
    if (j?.series) { c.series = j.series; c.at = j.at; c.failed = false; c.tries = 0 }
    else c.failed = true
  } catch { c.failed = true }
  finally { c.fetchedAt = Date.now(); c.loading = false }
  // Before the server's first round it answers 503, and the Real board's first round takes minutes:
  // keep asking, slower, for about five, then the note stays.
  if (!c.series && c.failed && ++c.tries < TRIES) setTimeout(() => { c.fetchedAt = 0; load(mode) }, c.tries < 4 ? 6000 : 20000)
  repaint(mode)
}

function repaint(mode) {
  document.querySelectorAll(`.lbc-slot[data-lbc="${mode}"]`).forEach(el => { el.innerHTML = '' })
  fillAll()
  if (full?.mode === mode) paintFull()
}

function fillAll() {
  if (!ctx) return
  for (const el of document.querySelectorAll('.lbc-slot')) {
    if (el.firstChild || !el.isConnected || !el.clientWidth) continue
    const mode = el.dataset.lbc
    el.innerHTML = chartHtml(mode, el.clientWidth, 190, false)
    wire(el, mode)
    load(mode)
  }
}

/** The accounts to draw, in board order, each with its colour: the first TOP, or all of them (big). */
function linesOf(mode, big = false, mk = metricOf(ctx?.metric?.())) {
  const ser = cache[mode]?.series
  if (!ser) return null
  /**
   * This account's curve for the chosen metric, or nothing.
   *
   * An account with no curve is left out rather than drawn at zero: "it has no profit history"
   * and "it made nothing" are not the same line.
   *
   * A round from before the metrics existed is a bare array of return points rather than a
   * { roe, net, value }, and serve-prod keeps the Real board's round on disk for fifteen minutes
   * -- so the first quarter of an hour after this shipped, every account looked like it had no
   * curve at all and the chart went blank on its DEFAULT sort. An old round is read as the return
   * it is; the two dollar metrics simply have nothing to draw until the next round, which is the
   * honest answer and heals itself.
   */
  const pick = (r) => {
    const w = ser[r.key]?.[WIN]
    // A round cached before the metrics existed is a bare array of chained return points. It is
    // the only thing that round can offer, so it is drawn as it is rather than held to the row.
    if (Array.isArray(w)) return mk.key === 'roe' ? w : null
    const base = w?.[mk.from]
    return base?.length >= 2 ? anchor(base, mk, r) : null
  }
  const has = (ctx.rows(mode) ?? []).filter(r => pick(r)?.length >= 2)
  const rows = big ? has : has.slice(0, TOP)
  // Colour follows the account, not its rank: by its key, so re-sorting does not repaint anyone.
  const used = new Set()
  return [...rows].sort((a, b) => a.key.localeCompare(b.key)).map(r => {
    let h = 0
    for (const ch of r.key) h = (h * 31 + ch.charCodeAt(0)) >>> 0
    let i = h % PALETTE.length
    for (let n = 0; n < PALETTE.length && used.has(i); n++) i = (i + 1) % PALETTE.length
    used.add(i)
    if (used.size >= PALETTE.length) used.clear()   // past ten, the colours go round again
    return { ...r, color: PALETTE[i], pts: pick(r) }
  }).sort((a, b) => rows.indexOf(rows.find(x => x.key === a.key)) - rows.indexOf(rows.find(x => x.key === b.key)))
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-6)))
  const n = raw / p
  // Nearest, not next up: rounding 20.7 up to 50 left a −25…+37 chart with one label, "0%".
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * p
}
const fmtPct = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v) >= 100 ? Math.abs(v).toFixed(0) : Math.abs(v).toFixed(1)}%`
/** Dollars, short enough for an axis: $1.2M, $34.5k, $812, −$1.4k. */
const fmtUsd = (v) => {
  const a = Math.abs(v), sign = v < 0 ? '−' : ''
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(a >= 1e4 ? 0 : 1)}k`
  return `${sign}$${a >= 100 ? a.toFixed(0) : a.toFixed(2)}`
}
/** A value as the chosen metric reads it; a profit carries its sign, a balance does not. */
const fmtVal = (v, m) => (!m.money ? fmtPct(v) : m.zero && v > 0 ? `+${fmtUsd(v)}` : fmtUsd(v))
const fmtDay = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
const fmtWhen = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

function chartHtml(mode, width, height, big) {
  const mk = metricOf(ctx?.metric?.())
  const lines = linesOf(mode, big, mk)
  const c = cache[mode]
  const bar = `<div class="lbc-bar">
    ${big ? `<button type="button" class="lbc-back" data-lbc-close>← ${T('Back', 'Volver')}</button>` : ''}
    <span class="lbc-title">${T(mk.label[0], mk.label[1])}</span>
    <span class="lbc-span">${T('All time', 'Todo el tiempo')}</span>
    ${big ? '' : `<button type="button" class="lbc-expand" data-lbc-open title="${esc(T('Expand', 'Ampliar'))}" aria-label="${esc(T('Expand the chart', 'Ampliar el gráfico'))}">⤢</button>`}
  </div>`
  if (!lines) return `<div class="lbc${big ? ' lbc-big' : ''}">${bar}<div class="lbc-empty">${c?.failed && !c?.loading && (c?.tries ?? 0) >= TRIES ? T('The chart is not available right now.', 'El gráfico no está disponible ahora.') : T('Loading the chart…', 'Cargando el gráfico…')}</div></div>`
  if (!lines.length) return `<div class="lbc${big ? ' lbc-big' : ''}">${bar}<div class="lbc-empty">${T('No history to draw yet for these accounts.', 'Aún no hay historial para dibujar de estas cuentas.')}</div></div>`

  const W = Math.max(280, Math.round(width)), H = Math.max(150, Math.round(height))
  // Avatar radius: as big as fits one above the other in the plot, so ten in a small chart (or
  // thirty full screen) stay inside it. Past the smallest, they overlap rather than spill out —
  // they spilled above the top once, joined to their lines by long vertical strokes.
  const ARMAX = big ? 15 : 11
  const AR = Math.max(6, Math.min(ARMAX, Math.floor(((H - 42) / Math.max(1, lines.length) - 2) / 2)))
  const L = 46, R = AR * 2 + 12, Tp = 10 + AR, B = 22 + (big ? 0 : 0)
  const pts = lines.flatMap(l => l.pts)
  const t0 = Math.min(...pts.map(p => p[0])), t1 = Math.max(...pts.map(p => p[0]))
  const vals = pts.map(p => p[1])
  let lo = Math.min(...vals, mk.zero ? 0 : Infinity), hi = Math.max(...vals, mk.zero ? 0 : -Infinity)
  const pad = Math.max(0.5, (hi - lo) * 0.06); lo -= pad; hi += pad
  const x = (t) => L + (t1 > t0 ? (t - t0) / (t1 - t0) : 1) * (W - L - R)
  const y = (v) => Tp + (hi - v) / (hi - lo) * (H - Tp - B)
  const step = niceStep((hi - lo) / Math.max(3, Math.round(H / 55)))
  const ticks = []
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(+v.toFixed(6))
  const grid = ticks.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="${Math.abs(v) < 1e-9 ? 'lbc-zero' : 'lbc-grid'}"/><text x="${L - 6}" y="${(y(v) + 3.5).toFixed(1)}" class="lbc-ax" text-anchor="end">${fmtVal(v, mk)}</text>`).join('')
  const xl = `<text x="${L}" y="${H - 6}" class="lbc-ax">${esc(fmtDay(t0))}</text><text x="${W - R}" y="${H - 6}" class="lbc-ax" text-anchor="end">${esc(fmtDay(t1))}</text>`
  const on = focus && lines.some(l => l.key === focus) ? focus : null
  const d = (p) => p.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join('')
  const order = [...lines].sort((a, b) => (a.key === on) - (b.key === on))
  const paths = order.map(l => `<path class="lbc-line${l.key === on ? ' on' : ''}" d="${d(l.pts)}" stroke="${l.color}"/>`
    + `<path class="lbc-hit" data-lbc-focus="${esc(l.key)}" d="${d(l.pts)}"/>`).join('')

  // The avatars, at each line's end, nudged apart so none covers another, each joined to its line.
  const ends = lines.map(l => { const last = l.pts.at(-1); return { l, lx: x(last[0]), ly: y(last[1]), cy: y(last[1]) } }).sort((a, b) => a.ly - b.ly)
  const top = Tp, bot = H - B
  const gap = Math.min(AR * 2 + 2, ends.length > 1 ? (bot - top) / (ends.length - 1) : Infinity)
  for (let i = 0; i < ends.length; i++) ends[i].cy = Math.max(ends[i].cy, i ? ends[i - 1].cy + gap : top)
  const over = ends.length ? ends.at(-1).cy - bot : 0
  if (over > 0) { for (const e of ends) e.cy -= over; for (let i = ends.length - 2; i >= 0; i--) ends[i].cy = Math.min(ends[i].cy, ends[i + 1].cy - gap) }
  const id = 'lbc' + (++uid)
  const avs = ends.sort((a, b) => (a.l.key === on) - (b.l.key === on)).map(({ l, lx, ly, cy }, i) => {
    const cx = lx + AR + 6, av = ctx.avatar(l) ?? {}
    return `<g class="lbc-av${l.key === on ? ' on' : ''}" data-lbc-focus="${esc(l.key)}">
      <path d="M${lx.toFixed(1)},${ly.toFixed(1)} L${(cx - AR).toFixed(1)},${cy.toFixed(1)}" stroke="${l.color}" class="lbc-join"/>
      <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="2.6" fill="${l.color}"/>
      <clipPath id="${id}-${i}"><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${AR - 1}"/></clipPath>
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${AR}" fill="${esc(av.color || l.color)}"/>
      ${AR < 8 ? '' : `<text x="${cx.toFixed(1)}" y="${(cy + AR * 0.36).toFixed(1)}" class="lbc-av-t" style="font-size:${Math.round(AR * 0.95)}px" text-anchor="middle">${esc(av.text ?? '')}</text>`}
      ${av.url ? `<image href="${esc(av.url)}" x="${(cx - AR).toFixed(1)}" y="${(cy - AR).toFixed(1)}" width="${AR * 2}" height="${AR * 2}" preserveAspectRatio="xMidYMid slice" onerror="this.remove()" clip-path="url(#${id}-${i})"/>` : ''}
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${AR}" fill="none" stroke="${l.color}" stroke-width="2"/>
      <title>${esc(l.name)} ${fmtVal(l.pts.at(-1)[1], mk)}</title>
    </g>`
  }).join('')
  const legend = lines.map(l => `<button type="button" class="lbc-leg${l.key === on ? ' on' : ''}" data-lbc-focus="${esc(l.key)}" aria-pressed="${l.key === on}"><i style="background:${l.color}"></i><span class="notranslate">${esc(l.name)}</span><b class="${l.pts.at(-1)[1] >= 0 ? 'pos' : 'neg'}">${fmtVal(l.pts.at(-1)[1], mk)}</b></button>`).join('')
  const more = !big && (ctx.rows(mode) ?? []).length > TOP ? `<span class="lbc-more">${T(`Top ${TOP} of the board`, `Top ${TOP} del tablero`)}</span>` : ''
  return `<div class="lbc${big ? ' lbc-big' : ''}${on ? ' has-focus' : ''}" data-t0="${t0}" data-t1="${t1}" data-l="${L}" data-r="${R}" data-w="${W}">
    ${bar}
    <div class="lbc-plot"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(T('Return over the period, per account', 'Rentabilidad en el periodo, por cuenta'))}">${grid}${xl}${paths}<line class="lbc-cross" x1="0" x2="0" y1="${Tp}" y2="${H - B}" style="display:none"/>${avs}</svg>
    <div class="lbc-tip" style="display:none"></div></div>
    <div class="lbc-legend">${legend}${more}</div>
  </div>`
}

function valueAt(pts, t) {
  if (!pts.length || t < pts[0][0]) return null
  let v = pts[0][1]
  for (const [pt, pv] of pts) { if (pt > t) break; v = pv }
  return v
}

function wire(root, mode) {
  if (root.dataset.wired) return
  root.dataset.wired = '1'
  root.addEventListener('click', (e) => {
    if (e.target.closest('[data-lbc-open]')) { openFull(mode); return }
    if (e.target.closest('[data-lbc-close]')) { closeFull(); return }
    const f = e.target.closest('[data-lbc-focus]')
    if (f) { focus = focus === f.dataset.lbcFocus ? null : f.dataset.lbcFocus; repaintAll() }
  })
  root.addEventListener('pointermove', (e) => move(e, mode))
  root.addEventListener('pointerleave', () => { root.querySelectorAll('.lbc-tip, .lbc-cross').forEach(n => { n.style.display = 'none' }) })
}
function repaintAll() { for (const m of Object.keys(cache)) repaint(m) }

/**
 * Redraw every chart without re-fetching: src/main.js calls this when the board's sort changes,
 * because the sort chooses the metric. All three metrics come down in one round of /lb-series,
 * so switching between them is a repaint, never a request. A board re-render would refill the
 * inline slots on its own (the MutationObserver), but the full-screen chart hangs off the body
 * and is not part of any board, so it would otherwise keep showing the old metric.
 */
export function lbChartRepaint() { repaintAll() }

function move(e, mode) {
  const ch = e.target.closest?.('.lbc')
  const svg = ch?.querySelector('svg')
  if (!svg) return
  const tip = ch.querySelector('.lbc-tip'), cross = ch.querySelector('.lbc-cross')
  const rc = svg.getBoundingClientRect()
  const W = +ch.dataset.w, L = +ch.dataset.l, R = +ch.dataset.r, t0 = +ch.dataset.t0, t1 = +ch.dataset.t1
  const sx = (e.clientX - rc.left) / rc.width * W
  if (sx < L || sx > W - R) { tip.style.display = 'none'; cross.style.display = 'none'; return }
  const t = t0 + (sx - L) / (W - L - R) * (t1 - t0)
  const mk = metricOf(ctx?.metric?.())
  const rows = (linesOf(mode, ch.classList.contains('lbc-big'), mk) ?? []).map(l => ({ l, v: valueAt(l.pts, t) })).filter(r => r.v != null).sort((a, b) => b.v - a.v)
  if (!rows.length) return
  cross.setAttribute('x1', sx); cross.setAttribute('x2', sx); cross.style.display = ''
  tip.innerHTML = `<div class="lbc-tip-t">${esc(fmtWhen(t))}</div>` + rows.map(r => `<div${r.l.key === focus ? ' class="on"' : ''}><i style="background:${r.l.color}"></i><span class="notranslate">${esc(r.l.name)}</span><b>${fmtVal(r.v, mk)}</b></div>`).join('')
  tip.style.display = 'block'
  const plot = ch.querySelector('.lbc-plot'), px = e.clientX - plot.getBoundingClientRect().left
  tip.style.left = Math.max(0, Math.min(plot.clientWidth - tip.offsetWidth, px + (px > plot.clientWidth / 2 ? -tip.offsetWidth - 12 : 12))) + 'px'
}

// ── full screen ──────────────────────────────────────────────────────────────
function openFull(mode) {
  if (!full) {
    const el = document.createElement('div')
    el.className = 'lbc-full'
    el.setAttribute('role', 'dialog')
    el.setAttribute('aria-modal', 'true')
    document.body.appendChild(el)
    full = { el, mode }
    wire(el, mode)
  }
  full.mode = mode
  paintFull()
}
function paintFull() {
  if (!full) return
  const pad = 28
  // Once to measure what the bar and the legend take at this width, then the plot gets the rest.
  full.el.innerHTML = chartHtml(full.mode, innerWidth - pad, 300, true)
  const lbc = full.el.querySelector('.lbc')
  const other = lbc ? [...lbc.children].filter(n => !n.classList.contains('lbc-plot')).reduce((s, n) => s + n.offsetHeight, 0) : 80
  full.el.innerHTML = chartHtml(full.mode, innerWidth - pad, innerHeight - pad - other - 24, true)
}
function closeFull() {
  full?.el.remove()
  full = null
}

export const _test = { linesOf, chartHtml, cache, setCtx: (c) => { ctx = c } }
