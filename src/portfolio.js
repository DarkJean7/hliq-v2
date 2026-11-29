// /portfolios — build a basket of Hyperliquid assets and backtest it.
//
// Markets come from Hyperliquid in the visitor's browser and are built into rows by
// src/marketsdata.js (the /markets table's own rows, so a sector here is a sector there);
// categories from /markets-meta. Prices: candleSnapshot, one call per holding, cached for the
// visit. The arithmetic is src/pfbacktest.js; the trading strategies are the app's Trade
// Simulator (src/backtest.js). Imports nothing from the app.
import './landing.css'
import './markets.css'
import './portfolio.css'
import { buildMarkets, isStrict } from './marketsdata.js'
import { displayName } from './coinnames.js'
import { sideScroll, wasDrag } from './sidescroll.js'
import { SECTORS, SECTOR_LABEL } from './sectors.js'
import { holdingsSectors, sectorColor } from './sectoralloc.js'
import { STRATEGIES, STRATEGY_LABEL, BOT_STRATEGIES, BOT_LABEL, backtest, botRun, DAY, dayOf, effectiveLeverage, PCT_EXITS, BOT_PARAM_DEFAULTS } from './pfbacktest.js'
import { ladderRun, LADDER_DEFAULTS, LADDER_FIELDS, LADDER_DESC } from './pfladder.js'
import { BT_FIELDS, BT_DEFAULTS, BT_STRATEGY_META, BT_STRATEGIES } from './backtest.js'
import { initTrade } from './pftrade.js'
import { adoptAppTheme } from './pftheme.js'
// Inside the app (?embed=1) the page wears the app's theme, read live from it (src/pftheme.js).
adoptAppTheme()
// The gallery card's own backtest, shared with serve-prod.js so the two cannot price a card
// differently depending on which of them answered.
import { galBacktest } from './pfgallery.js'
import { maxRunupPct } from './runup.js'
import { SOURCES, planFor, closesFor, wantsCg } from './pfsources.js'
import { dailyFunding, fundingInfo, FUND_DAYS } from './pffunding.js'

const API = 'https://api.hyperliquid.xyz/info'
const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const post = (body, ms = 15_000) => fetch(API, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
}).then(r => { if (!r.ok) throw new Error(String(r.status)); return r.json() })

// Per-viewer conveniences only (CLAUDE.md): the draft you were editing and the portfolios you
// saved, in this browser. Reads and writes never throw; the page works without them.
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v) } catch { return d } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)) } catch {} },
}
const DRAFT_KEY = 'hliq_pf_draft', SAVED_KEY = 'hliq_pf_saved'

// ── formatting ───────────────────────────────────────────────────────────────
const usd = (n, dp = 0) => n == null || !Number.isFinite(n) ? '—' : (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })
const short$ = (n) => {
  const a = Math.abs(n)
  const s = a >= 1e9 ? (a / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e4 ? (a / 1e3).toFixed(1) + 'K' : a.toFixed(0)
  return (n < 0 ? '-$' : '$') + s
}
const pct = (x, dp = 1) => x == null || !Number.isFinite(x) ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(dp)}%`
const cls = (x) => x == null ? '' : x >= 0 ? 'mk-up' : 'mk-dn'
const dateStr = (t) => new Date(t).toISOString().slice(0, 10)
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const dLabel = (t) => { const d = new Date(t); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}` }

const ICON_V = '5'
const iconHtml = (coin, sym) => `<span class="mk-ico" data-l="${esc(String(sym || '?').slice(0, 1))}"><img src="/icon/${encodeURIComponent(coin)}?v=${ICON_V}&ro=1" alt="" loading="lazy" onload="this.naturalWidth>1||this.remove()" onerror="this.remove()"></span>`

// Holdings get a palette of their own (the ring), strategies another (the lines).
const HOLD_COLORS = ['#ff8a2a', '#00e5ff', '#22e39a', '#b49cff', '#ffd23f', '#ff4d6d', '#4e8ff0', '#f28c28', '#50e3c2', '#eb2f96', '#a0d911', '#8d99ae']
const RUN_COLORS = ['#ff8a2a', '#00e5ff', '#22e39a', '#b49cff', '#ffd23f', '#ff4d6d', '#4e8ff0', '#eb2f96', '#50e3c2', '#a0d911', '#f28c28', '#9254de', '#13c2c2', '#fa541c', '#597ef7', '#d4b106']
const BENCH_COLOR = '#8d99ae'

// ── state ────────────────────────────────────────────────────────────────────
const DEFAULT = {
  name: 'Majors',
  desc: 'The four most traded perps on Hyperliquid, weighted by hand.',
  items: [{ coin: 'BTC', sym: 'BTC', kind: 'perp', w: 40, side: 'long' }, { coin: 'ETH', sym: 'ETH', kind: 'perp', w: 25, side: 'long' },
          { coin: 'SOL', sym: 'SOL', kind: 'perp', w: 15, side: 'long' }, { coin: 'HYPE', sym: 'HYPE', kind: 'perp', w: 20, side: 'long' }],
  weighting: 'custom',
  period: '365', from: null, to: null, capital: 10_000, lev: 1, fee: 0.045,
  strats: ['hold', 'monthly', 'trend'], bots: [], band: 5, trendDays: 50,
  tf: '4h', both: false, bench: true, listingWait: false, source: 'hl', costs: true, margin: 'cross', botParams: {},
}
let S = { ...DEFAULT, ...store.get(DRAFT_KEY, {}) }
let focus = null           // the run whose contributions are shown, by id
let rows = [], rowById = new Map(), cats = null, meta = null
let marketsReady = false

// A shared link (#p=…) wins over the draft — it is what the visitor came to see.
function decodeShare(h) {
  try {
    const m = /[#&]p=([A-Za-z0-9_-]+)/.exec(h)
    if (!m) return null
    const j = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')))))
    if (!Array.isArray(j.i)) return null
    return {
      name: String(j.n || 'Shared portfolio').slice(0, 40),
      desc: String(j.d ?? '').slice(0, 280),
      items: j.i.slice(0, 30).map(([coin, w, sh]) => ({ coin: String(coin), sym: String(coin).replace(/^.*:/, ''), kind: String(coin).includes(':') ? 'hip3' : String(coin).startsWith('@') ? 'spot' : 'perp', w: Number(w) || 0, side: sh ? 'short' : 'long' })),
      weighting: 'custom', featuredId: null,
      ...(j.s && typeof j.s === 'object' ? pickSettings(j.s) : {}),
    }
  } catch { return null }
}
const SETTING_KEYS = ['period', 'from', 'to', 'capital', 'lev', 'fee', 'strats', 'bots', 'band', 'trendDays', 'monthDay', 'weekDay', 'dcaEvery', 'dcaUpfront', 'trendBuffer', 'dcaMode', 'dcaDrop', 'dcaBuys', 'volDays', 'momDays', 'momTop', 'volTarget', 'tf', 'both', 'bench', 'listingWait', 'costs', 'margin', 'botParams']    // not 'source': price data is the reader's page-wide choice, not the link's
const pickSettings = (o) => Object.fromEntries(SETTING_KEYS.filter(k => k in o).map(k => [k, o[k]]))
function encodeShare() {
  const j = { n: S.name, d: S.desc || undefined, i: S.items.map(i => [i.coin, +Number(i.w).toFixed(4), i.side === 'short' ? 1 : 0]), s: pickSettings(S) }
  return btoa(unescape(encodeURIComponent(JSON.stringify(j)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
const shared = decodeShare(location.hash)
if (shared) S = { ...S, ...shared }

const saveDraft = () => store.set(DRAFT_KEY, S)
/** What a holding is called on screen: Hyperliquid's own name for it (DIESEL, SAMSUNG). */
/**
 * A market's name for people: Hyperliquid's display name (DIESEL), else the token's own name
 * (a spot market's id is "@700"; its token is DRV), else the stored name — never the id.
 */
const coinName = (coin, sym) => {
  const r = rowById.get(coin)
  if (r) return r.label ?? r.sym
  const s = String(sym ?? '')
  return s && !/^@\d+$/.test(s) ? displayName(s) : displayName(coin)
}
const symOf = (coin) => S.items.find(x => x.coin === coin)?.sym
const nameOf = (i) => coinName(i.coin, i.sym)

// ── markets ──────────────────────────────────────────────────────────────────
async function loadMarkets() {
  const [core, spot, dexes, pc] = await Promise.all([
    post({ type: 'metaAndAssetCtxs' }).catch(() => null),
    post({ type: 'spotMetaAndAssetCtxs' }).catch(() => null),
    post({ type: 'perpDexs' }).catch(() => null),
    // Categories, and the names and keywords Hyperliquid's UI uses (DIESEL is xyz:HO).
    post({ type: 'perpConciseAnnotations' }).then(a => Array.isArray(a) ? a : Promise.reject()).catch(() => post({ type: 'perpCategories' })).catch(() => null),
  ])
  if (!core && !spot) throw new Error('Hyperliquid did not answer')
  if (Array.isArray(pc)) cats = pc
  mk = { core, spot, hip3: [] }
  const hip3 = mk.hip3
  rebuild()
  setStatus('markets loaded')
  // HIP-3 dexes one at a time, a beat apart: the PEAK is what spends the rate limit.
  for (const d of (Array.isArray(dexes) ? dexes : []).filter(d => d?.name)) {
    await sleep(220)
    try { hip3.push({ dex: d.name, label: d.fullName || d.name, data: await post({ type: 'metaAndAssetCtxs', dex: d.name }) }) } catch {}
    rebuild()
  }
}
// The rows are rebuilt whenever a piece arrives: each HIP-3 dex, and the categories from
// /markets-meta, which can land before or after the markets do.
let mk = null
function rebuild() {
  if (!mk) return
  const all = buildMarkets({ ...mk, cats, revenue: meta?.revenue ?? null, cg: meta?.cg ?? null, stocks: meta?.stocks ?? null, sic: meta?.sic ?? null })
  // Search and sector baskets offer the markets people trade (strict); names and categories
  // are looked up across ALL of them, so a thin spot token held in a portfolio still has its name.
  rows = all.filter(isStrict)
  rowById = new Map(all.map(r => [r.coin, r]))
  marketsReady = true
  renderSectors(); renderBuilder()
}
async function loadMeta() {
  try {
    const r = await fetch('/markets-meta', { signal: AbortSignal.timeout(60_000) })
    const j = r.ok ? await r.json() : null
    if (j?.revenue) meta = { revenue: j.revenue, cg: j.cg ?? null, stocks: j.stocks ?? null, sic: j.sic ?? null }
  } catch {}
  metaDone()
  rebuild()
}

// ── prices ───────────────────────────────────────────────────────────────────
// Daily closes for the allocation strategies: the whole history once per coin. The trading
// strategies run on finer candles, fetched for the window they need.
const daily = new Map()        // coin → [{t,o,h,l,c}]
const intraday = new Map()     // coin|tf|from|to → [{t,o,h,l,c}]
const HIST_FROM = Date.UTC(2022, 0, 1)
const TF_MS = { '1h': 3_600_000, '4h': 4 * 3_600_000, '1d': DAY }
const candles = (j) => (Array.isArray(j) ? j : []).map(k => ({ t: Number(k.t), o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c) })).filter(k => k.c > 0)

// One request per coin even when two runs overlap (a setting changed while prices loaded).
const dailyInflight = new Map()
function fetchDaily(coin) {
  if (daily.has(coin)) return Promise.resolve(daily.get(coin))
  if (!dailyInflight.has(coin)) {
    dailyInflight.set(coin, post({ type: 'candleSnapshot', req: { coin, interval: '1d', startTime: HIST_FROM, endTime: Date.now() } }, 20_000)
      .then(j => { const out = candles(j); daily.set(coin, out); return out })
      .finally(() => dailyInflight.delete(coin)))
  }
  return dailyInflight.get(coin)
}
// Up to 5000 candles a call. A 1-hour window longer than that is cut to its last 5000 and
// the page says so (see `cut`).
async function fetchIntra(coin, tf, from, to) {
  const lookback = 250 * TF_MS[tf]               // indicators read history before the window
  const start = Math.max(from - lookback, to - 4990 * TF_MS[tf])
  const k = `${coin}|${tf}|${dayOf(start)}|${dayOf(to)}`
  if (intraday.has(k)) return intraday.get(k)
  const out = candles(await post({ type: 'candleSnapshot', req: { coin, interval: tf, startTime: start, endTime: to } }, 20_000))
  intraday.set(k, out)
  return out
}

// ── price data: Hyperliquid, the real markets ("TradingView"), or mixed (src/pfsources.js) ──
// Used by the backtest and the asset performance rows. The gallery cards stay on Hyperliquid:
// the server prices those once for everyone (src/pfgallery.js), and pricing them per visitor
// from three sources would bring back the hundred-market fetch that change removed.
const srcMode = () => (SOURCES.some(([k]) => k === S.source) ? S.source : 'hl')
const extCache = new Map(), extInflight = new Map()     // 'yahoo|NVDA' | 'cg|zcash' → [[t, close]] | null
function fetchExt(src, key) {
  const k = src + '|' + key
  if (extCache.has(k)) return Promise.resolve(extCache.get(k))
  if (!extInflight.has(k)) {
    extInflight.set(k, fetch(`/pf-history?src=${src}&${src === 'cg' ? 'id' : 'sym'}=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(90_000) })
      .then(r => (r.ok ? r.json() : null))
      .then(j => { const v = Array.isArray(j?.pts) && j.pts.length ? j.pts : null; extCache.set(k, v); return v })
      .catch(() => null)
      .finally(() => extInflight.delete(k)))
  }
  return extInflight.get(k)
}
// The markets (to know a holding's group and ticker) and the CoinGecko ids, before mapping.
let marketsDone, metaDone
const marketsDoneP = new Promise(r => { marketsDone = r }), metaDoneP = new Promise(r => { metaDone = r })
const within = (p, ms) => Promise.race([p, sleep(ms)])
const hlCloses = (coin) => daily.get(coin)?.map(k => [k.t, k.c])
const closesBy = new Map()                              // 'mode|coin' → { pts, used, splicedAt }
/** This holding's daily closes in the chosen data, or undefined while not loaded. */
function closesOf(coin) {
  return closesBy.get(srcMode() + '|' + coin)
}
/**
 * The server keeps every featured market's daily closes in every price mode (serve-prod.js
 * /pf-closes). Ask it first, in one request, for everything not here yet; what it does not
 * keep, ensureCloses fetches one by one as before. Each market is asked once per mode.
 */
// mode|coin → the request that asked for it. A second caller (the asset rows and the test
// start together) waits for that request rather than fetching the market itself meanwhile.
const primeAsked = new Map()
async function primeCloses(coins) {
  const mode = srcMode()
  const all = [...new Set(coins)].filter(c => !closesOf(c))
  const pending = all.map(c => primeAsked.get(mode + '|' + c)).filter(Boolean)
  const want = all.filter(c => !primeAsked.has(mode + '|' + c))
  if (want.length) {
    const job = primeFetch(mode, want)
    want.forEach(c => primeAsked.set(mode + '|' + c, job))
    pending.push(job)
  }
  await Promise.all(pending)
}
async function primeFetch(mode, want) {
  for (let i = 0; i < want.length; i += 40) {
    try {
      const r = await fetch(`/pf-closes?src=${mode}&coins=${want.slice(i, i + 40).map(encodeURIComponent).join(',')}`, { signal: AbortSignal.timeout(20_000) })
      const j = r.ok ? await r.json() : null
      if (j?.src !== mode) continue
      for (const [c, s] of Object.entries(j.closes ?? {})) {
        if (!Array.isArray(s?.pts) || !s.pts.length) continue
        closesBy.set(mode + '|' + c, { pts: s.pts, used: s.used ?? 'hl', splicedAt: s.splicedAt ?? null })
        if (s.funding?.days?.length) fundBy.set(c, fundingInfo(s.funding.days, s.funding.from))
      }
    } catch {}
  }
}
/**
 * Load them. "TradingView": the exchange series where the market is mapped, else Hyperliquid
 * (and marked so). Mixed: Hyperliquid, with the outside history spliced on before its first
 * close — exchange prices for TradFi, CoinGecko for crypto listed within CoinGecko's year.
 */
// ── funding (src/pffunding.js) ──
// The server's collected history arrives with its closes (primeCloses). A market it does not
// keep gets one request here: its last 500 hours, which the engine also uses as the average for
// earlier days — and the run says how many days that was.
const fundBy = new Map(), fundAsked = new Map()
function ensureFunding(coin) {
  if (fundBy.has(coin) || coin.startsWith('@')) return Promise.resolve(fundBy.get(coin) ?? null)
  if (!fundAsked.has(coin)) {
    fundAsked.set(coin, (async () => {
      try {
        await fetchDaily(coin).catch(() => null)
        const from = daily.get(coin)?.[0]?.t ?? null
        const j = await post({ type: 'fundingHistory', coin, startTime: dayOf(Date.now()) - (FUND_DAYS - 1) * DAY, endTime: Date.now() }, 20_000)
        const info = fundingInfo(dailyFunding(j), from)
        if (info.avg != null) fundBy.set(coin, info)
      } catch {}
      return fundBy.get(coin) ?? null
    })())
  }
  return fundAsked.get(coin)
}
/** What the engine needs for the costs, in this mode: { funding, book }, or nothing when off. */
async function costsFor(keys) {
  if (!S.costs) return { funding: null, book: null }
  const book = Object.fromEntries(keys.map(k => { const r = rowById.get(k); return [k, { spreadBps: r?.spreadBps ?? null, vol: r?.vol24 ?? null }] }))
  if (srcMode() === 'tv') return { funding: null, book }        // exchange prices: owning the asset, no funding
  for (const k of keys) { if (!fundBy.has(k) && !k.startsWith('@')) { await ensureFunding(k); await sleep(120) } }
  return { funding: Object.fromEntries(keys.filter(k => fundBy.has(k)).map(k => [k, fundBy.get(k)])), book }
}

/** ensureCloses in a given mode, whatever the page is showing (the split repair needs 'hl'). */
const ensureClosesIn = (mode, coin) => ensureCloses(coin, mode)
async function ensureCloses(coin, mode = srcMode()) {
  const key = mode + '|' + coin
  if (closesBy.has(key)) return closesBy.get(key)
  if (mode === 'hl') {
    // Hyperliquid's closes, with stock splits repaired against the exchange series (closesFor).
    await fetchDaily(coin)
    const ys = planFor(coin).yahooMixed
    const out = closesFor('hl', hlCloses(coin), ys ? await fetchExt('yahoo', ys) : null)
    if (!out.pts?.length) throw new Error('no prices')
    closesBy.set(key, out)
    return out
  }
  // Which outside series is planFor's answer from the market id — the same function the server
  // prices the featured cards with, so a card reads the same whoever worked it out.
  const p = planFor(coin)
  let out
  if (mode === 'tv') {
    const ext = p.yahooTv ? await fetchExt('yahoo', p.yahooTv) : null
    if (ext) out = closesFor('tv', null, ext)
    else { await fetchDaily(coin); out = { ...closesFor('tv', hlCloses(coin), null), unmapped: !p.yahooTv } }
  } else {
    await fetchDaily(coin)
    const hl = hlCloses(coin)
    let ext = null, src = 'tv'
    if (p.yahooMixed) ext = await fetchExt('yahoo', p.yahooMixed)
    else if (p.cgSym && wantsCg(hl)) {
      await within(metaDoneP, 20_000)
      const id = meta?.cg?.[p.cgSym]?.[0]
      if (id) { ext = await fetchExt('cg', id); src = 'cg' }
    }
    out = closesFor('mixed', hl, ext, src)
  }
  if (!out.pts?.length) throw new Error('no prices')
  closesBy.set(key, out)
  return out
}
const SRC_TAG = { hl: 'HL', tv: 'TV', cg: 'CG' }

// ── builder ──────────────────────────────────────────────────────────────────
const totalW = () => S.items.reduce((a, i) => a + (Number(i.w) > 0 ? Number(i.w) : 0), 0)
const share = (i) => { const t = totalW(); return t > 0 && Number(i.w) > 0 ? Number(i.w) / t : 0 }

function applyWeighting(mode) {
  S.weighting = mode
  if (mode === 'custom') return
  const val = (i) => { const r = rowById.get(i.coin); return mode === 'equal' ? 1 : r?.[mode] ?? null }
  const known = S.items.map(val).filter(v => v > 0)
  // An asset with no figure (no market cap published for it) gets the average of the others
  // rather than zero — "not known" is not "worth nothing". The total line says which.
  const avg = known.length ? known.reduce((a, v) => a + v, 0) / known.length : 1
  const vals = S.items.map(i => { const v = val(i); return v > 0 ? v : avg })
  const sum = vals.reduce((a, v) => a + v, 0)
  S.items.forEach((i, k) => { i.w = +(100 * vals[k] / sum).toFixed(2) })
}

function addAsset(r) {
  if (!r || S.items.some(i => i.coin === r.coin) || S.items.length >= 30) return
  S.items.push({ coin: r.coin, sym: r.sym, kind: r.kind, w: S.weighting === 'custom' ? (S.items.length ? +(totalW() / S.items.length).toFixed(2) : 100) : 0, side: 'long' })
  if (S.weighting !== 'custom') applyWeighting(S.weighting)
  changed()
}

function sectorBasket(key) {
  const best = new Map()
  for (const r of rows) {
    if (!(r.tags ?? []).includes(key)) continue
    const cur = best.get(r.sym)
    if (!cur || (r.vol24 ?? 0) > (cur.vol24 ?? 0)) best.set(r.sym, r)
  }
  return [...best.values()].sort((a, b) => (b.vol24 ?? 0) - (a.vol24 ?? 0)).slice(0, 8)
}

// Two rows, as on /markets: crypto sectors and TradFi sectors. Each scrolls sideways with the
// wheel or a drag (src/sidescroll.js) — with the scrollbar hidden, a row that only scrolled by
// touch hid everything past its edge on a desktop, TradFi included.
function renderSectors() {
  const el = $('pfSectors')
  const chip = ([k, l]) => `<button data-sector="${k}">${esc(l)}</button>`
  const live = SECTORS.filter(s => sectorBasket(s.key).length >= 2)
  const crypto = [['top', 'Top 8 by volume'], ...live.filter(s => s.group !== 'tradfi').map(s => [s.key, s.label])]
  const tradfi = live.filter(s => s.group === 'tradfi').map(s => [s.key, s.label])
  el.innerHTML = `<div class="pf-sec-group"><span>Crypto</span><div class="pf-sec-row">${crypto.map(chip).join('')}</div></div>`
    + (tradfi.length ? `<div class="pf-sec-group"><span>TradFi</span><div class="pf-sec-row">${tradfi.map(chip).join('')}</div></div>` : '')
}
sideScroll($('pfSectors'), '.pf-sec-row')

function renderBuilder() {
  $('pfName').value = S.name
  renderMode()
  if (document.activeElement !== $('pfDesc')) $('pfDesc').value = S.desc ?? ''
  $('pfWeighting').querySelectorAll('button').forEach(b => b.classList.toggle('is-on', b.dataset.w === S.weighting))
  renderGallery()
  $('pfHoldings').innerHTML = S.items.length ? S.items.map((i, k) => {
    const r = rowById.get(i.coin)
    const badge = i.kind === 'hip3' ? `<i class="mk-b mk-b--hip3">${esc(r?.dexLabel || i.coin.split(':')[0])}</i>` : i.kind === 'spot' ? '<i class="mk-b mk-b--spot">Spot</i>' : '<i class="mk-b">Perp</i>'
    const gone = marketsReady && !r ? '<small class="mk-dn">not listed now</small>' : `<small>${esc(r?.category ?? '')}</small>`
    return `<div class="pf-hold" data-k="${k}">
      <span class="pf-sw" style="background:${HOLD_COLORS[k % HOLD_COLORS.length]}"></span>
      ${iconHtml(i.coin, i.sym)}
      <div class="pf-hold-name"><b>${esc(nameOf(i))}</b>${badge}${gone}</div>
      <button class="pf-side ${i.side === 'short' ? 'is-short' : ''}" data-side="${k}" title="Long or short">${i.side === 'short' ? 'Short' : 'Long'}</button>
      <label class="pf-w"><input type="number" min="0" step="1" value="${+Number(i.w).toFixed(2)}" data-w="${k}" aria-label="Weight of ${esc(nameOf(i))}"><span>${(share(i) * 100).toFixed(1)}%</span></label>
      <button class="pf-x" data-rm="${k}" aria-label="Remove ${esc(nameOf(i))}">×</button>
    </div>`
  }).join('') : '<div class="pf-empty">Add assets above, or start from a sector.</div>'
  const t = totalW()
  const noFig = S.weighting !== 'custom' && S.weighting !== 'equal' ? S.items.filter(i => !(rowById.get(i.coin)?.[S.weighting] > 0)).map(i => i.sym) : []
  $('pfTotal').innerHTML = S.items.length
    ? `${S.items.length} holding${S.items.length === 1 ? '' : 's'} · weights are shares of ${+t.toFixed(2)}, shown as % on the right${noFig.length ? ` · <span class="mk-dim">no ${S.weighting === 'mcap' ? 'market cap' : S.weighting === 'oi' ? 'open interest' : 'volume'} for ${esc(noFig.join(', '))}: given the average</span>` : ''}`
    : ''
  renderComp()
}

// ── your portfolios ──────────────────────────────────────────────────────────
// One card per saved portfolio: its composition, and what holding it (buy & hold, 1×, the
// default fee) returned over the gallery's own timeframe — 1 year unless changed. The same
// engine and the same daily closes as the backtest below, so a card and a test of that
// portfolio over the same window agree. Clicking a card opens it in the builder.
const GAL_TF_KEY = 'hliq_pf_gallery_tf'
let galTf = String(store.get(GAL_TF_KEY, '365'))
let delArmed = null, delT
const galWindow = () => {
  const now = Date.now()
  return { from: galTf === 'max' ? HIST_FROM : dayOf(now) - Number(galTf) * DAY, to: now }
}
const galLabel = () => ({ 30: '30 days', 90: '90 days', 182: '6 months', 365: '1 year', 730: '2 years', max: 'all time' })[galTf] ?? galTf + ' days'
const sameItems = (a, b) => JSON.stringify(a.map(i => [i.coin, +Number(i.w).toFixed(4), i.side])) === JSON.stringify(b.map(i => [i.coin, +Number(i.w).toFixed(4), i.side]))
const galFailed = new Set()

function galResult(p) {
  const items = p.items.filter(i => Number(i.w) > 0).map(i => ({ key: i.coin, weight: Number(i.w), side: i.side }))
  if (!items.length) return { state: 'empty' }
  // The server's answer, when it has one for this portfolio and this window. Nothing is
  // fetched and nothing is computed for these — which is the whole point.
  const ready = galPerfSrc === srcMode() ? galPerf?.[p.id]?.[String(galTf)] : null
  if (ready) return ready
  if (items.some(i => galFailed.has(srcMode() + '|' + i.key))) return { state: 'failed' }
  if (items.some(i => !closesOf(i.key))) return { state: 'loading' }
  const { from, to } = galWindow()
  const candles = Object.fromEntries(items.map(i => [i.key, closesOf(i.key).pts]))
  const fund = srcMode() === 'tv' ? null : Object.fromEntries(items.filter(i => fundBy.has(i.key)).map(i => [i.key, fundBy.get(i.key)]))
  const r = galBacktest(candles, items, from, to, { funding: fund })
  if (!r.runs.length) return { state: 'failed' }
  return { state: 'ok', run: r.runs[0], start: r.start, clippedBy: r.clippedBy, joined: r.joined ?? [], days: r.days.length - 1 }
}

function spark(eq, up) {
  if (!eq || eq.length < 2) return ''
  const W = 240, H = 56, lo = Math.min(...eq), hi = Math.max(...eq), span = hi - lo || 1
  const pts = eq.map((v, i) => [(i / (eq.length - 1)) * W, H - 3 - ((v - lo) / span) * (H - 6)])
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('')
  const c = up ? 'var(--pos)' : 'var(--neg)'
  return `<svg class="pf-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
    <path d="${d}L${W},${H}L0,${H}Z" fill="${c}" opacity=".1"/><path d="${d}" fill="none" stroke="${c}" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>`
}

// ── featured portfolios (src/pfshared.js, served by serve-prod.js /portfolios-data) ──────────
// Everyone sees them; only the developer can change them. "Developer" is the app's own dev
// mode — the same PIN (hliq_lb_pin), checked by the server on every write — so there is no
// second login to keep in step. A visitor who opens one can change anything and test it; the
// page never writes back, and "Save a copy" keeps their version on this device.
let featured = null                 // null until it loads (or when it could not): not "there are none"
let featuredState = 'loading'       // 'loading' | 'ok' | 'failed'
/**
 * The cards the SERVER already worked out: { [portfolioId]: { [window]: result } }.
 *
 * Reported as "the performance seems that is being calculated per device instead of server
 * side". It was: every visitor fetched a daily history per holding and ran every backtest
 * itself, from caches that died with the page. serve-prod.js keeps those prices now and
 * computes the featured cards from them.
 *
 * A portfolio ABSENT from this is one the server has no prices for yet, not one with nothing
 * to show, so the card falls through to the old path and works it out here. Both sides call
 * the same galBacktest (src/pfgallery.js), so whichever answers gives the same number.
 */
let galPerf = {}
let galPerfSrc = null              // the price mode galPerf was computed in
const devPin = () => { try { return localStorage.getItem('hliq_lb_pin') || '' } catch { return '' } }
const isDev = () => { try { return localStorage.getItem('hliq_dev') === '1' && !!devPin() } catch { return false } }

async function loadFeatured() {
  try {
    const mode = srcMode()
    const r = await fetch('/portfolios-data?src=' + mode, { signal: AbortSignal.timeout(15_000) })
    const j = r.ok ? await r.json() : null
    if (!Array.isArray(j?.portfolios)) throw new Error('none')
    featured = j.portfolios; featuredState = 'ok'
    // Only if it is still the mode on screen: a slow answer for one the reader has left is dropped.
    if (mode === srcMode()) { galPerf = (j.perf && typeof j.perf === 'object') ? j.perf : {}; galPerfSrc = j.src ?? mode }
  } catch { featuredState = featured ? 'ok' : 'failed' }
  // A draft that was a featured portfolio that has since been removed is just a draft now.
  if (S.featuredId && featured && !featured.some(p => p.id === S.featuredId)) { S.featuredId = null; saveDraft() }
  renderBuilder()
  loadGalleryPrices()
}

/** POST a change to the featured list as the developer. → the new list, or throws with a reason. */
async function featuredWrite(path, body) {
  const r = await fetch('/portfolios-data/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-lb-pin': devPin() }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  if (r.status === 403) { try { localStorage.removeItem('hliq_lb_pin') } catch {} ; throw new Error('The dev PIN was not accepted. Sign in again.') }
  if (!r.ok || !Array.isArray(j.portfolios)) throw new Error(j.error || 'Could not save right now.')
  featured = j.portfolios; featuredState = 'ok'
  return featured
}

/**
 * How long a card was actually tested. A basket can only be bought once its newest holding
 * is listed, so "1 year" on a card whose window starts on Jul 22 was a year that never
 * happened: the card says the span it measured, and that it is shorter than asked.
 */
/** The card's tooltip: why its span is short, and which holdings came in when they listed. */
function galTitle(p, res) {
  const nm = (k) => { const i = p.items.find(x => x.coin === k); return i ? nameOf(i) : k }
  const lines = []
  if (res.clippedBy) lines.push(`No holding traded before ${dLabel(res.start)} (${nm(res.clippedBy)}), so it is tested from then.`)
  if (res.joined.length) lines.push('Joined when listed, their weight spread over the others until then: ' + res.joined.map(j => `${nm(j.key)} ${dLabel(j.t)}`).join(', ') + '.')
  return lines.length ? ` title="${esc(lines.join(' '))}"` : ''
}
function spanLabel(res) {
  if (!res.clippedBy) return galLabel()
  const d = res.days
  const span = d < 60 ? `${d} day${d === 1 ? '' : 's'}` : d < 365 ? `${(d / 30.44).toFixed(1)} months` : `${(d / 365).toFixed(1)} years`
  return `${span} · since ${dLabel(res.start)}`
}

// ── sorting the cards ──
const SORT_KEY = 'hliq_pf_gallery_sort'
const SORTS = [['default', 'Newest first'], ['ret-desc', 'Best return'], ['ret-asc', 'Worst return'], ['name', 'Name, A–Z'], ['dd', 'Smallest drawdown'], ['holdings', 'Most holdings']]
// Best first unless this device picked another order.
let galSort = String(store.get(SORT_KEY, 'ret-desc'))
if (!SORTS.some(([k]) => k === galSort)) galSort = 'ret-desc'
/** entries: [{ p, ref, res }] in stored order → sorted. A card with no figure yet sorts last, whatever the order. */
function sortCards(entries) {
  if (galSort === 'default') return entries
  const v = (e) => {
    const r = e.res.state === 'ok' ? e.res.run : null
    return galSort === 'ret-desc' ? (r ? -r.ret : null) : galSort === 'ret-asc' ? (r ? r.ret : null)
      : galSort === 'dd' ? (r ? -r.maxDd : null) : galSort === 'holdings' ? -e.p.items.filter(i => Number(i.w) > 0).length : null
  }
  return entries.slice().sort((a, b) => {
    if (galSort === 'name') return a.p.name.localeCompare(b.p.name, undefined, { sensitivity: 'base', numeric: true })
    const x = v(a), y = v(b)
    if (x == null || y == null) return (x == null) - (y == null)
    return x - y
  })
}

function cardHtml(p, ref, { kind, res = galResult(p) }) {
  const live = p.items.filter(i => Number(i.w) > 0)
  const tot = live.reduce((a, i) => a + Number(i.w), 0) || 1
  const editing = kind === 'featured' ? S.featuredId === p.id : !S.featuredId && p.name === S.name
  const edited = editing && (!sameItems(p.items, S.items) || (p.desc ?? '') !== (S.desc ?? ''))
  const icons = live.slice(0, 5).map(i => iconHtml(i.coin, i.sym)).join('') + (live.length > 5 ? `<span class="pf-more">+${live.length - 5}</span>` : '')
  const bar = live.map((i, j) => `<i style="width:${(100 * Number(i.w) / tot).toFixed(2)}%;background:${HOLD_COLORS[j % HOLD_COLORS.length]}" title="${esc(nameOf(i))} ${(100 * Number(i.w) / tot).toFixed(1)}%"></i>`).join('')
  let body
  if (res.state === 'ok') {
    const r = res.run
    body = `<div class="pf-gc-ret ${cls(r.ret)}">${pct(r.ret)}</div>
      <div class="pf-gc-sub"${galTitle(p, res)}>${spanLabel(res)}${res.joined.length ? ` · ${res.joined.length} joined later` : ''} · ${r.maxDd < -0.0005 ? `max drawdown ${(r.maxDd * 100).toFixed(1)}%` : 'no drawdown'}${upOf(r) > 0.0005 ? ` · max upside ${(upOf(r) * 100).toFixed(1)}%` : ''}</div>
      ${spark(r.equity, (r.ret ?? 0) >= 0)}`
  } else if (res.state === 'loading') body = '<div class="pf-gc-ret mk-dim">…</div><div class="pf-gc-sub">loading prices</div><div class="pf-spark pf-spark--empty"></div>'
  else if (res.state === 'failed') body = '<div class="pf-gc-ret mk-dim">—</div><div class="pf-gc-sub">prices did not load for every holding</div><div class="pf-spark pf-spark--empty"></div>'
  else body = '<div class="pf-gc-ret mk-dim">—</div><div class="pf-gc-sub">no holdings with a weight</div><div class="pf-spark pf-spark--empty"></div>'
  const tag = editing ? ` · <span class="pf-gc-tag">${kind === 'featured' ? (edited ? 'open, testing changes' : 'open') : (edited ? 'editing, unsaved changes' : 'editing')}</span>` : ''
  // Delete: always on your own; on a featured one, for the developer only.
  const canDel = kind === 'local' || isDev()
  const del = canDel ? `<button class="pf-gc-del${delArmed === ref ? ' is-armed' : ''}" data-del="${ref}" aria-label="${kind === 'featured' ? 'Remove from featured' : 'Delete'} ${esc(p.name)}">${delArmed === ref ? (kind === 'featured' ? 'Remove?' : 'Delete?') : '×'}</button>` : ''
  const pub = kind === 'local' && isDev() ? `<button class="pf-gc-pub" data-pub="${ref}" title="Show this portfolio to everyone, under Featured">Publish</button>` : ''
  return `<div class="pf-gc${editing ? ' is-editing' : ''}${kind === 'featured' ? ' pf-gc--featured' : ''}" data-load="${ref}" role="button" tabindex="0" aria-label="Open ${esc(p.name)} in the builder">
    <div class="pf-gc-top">
      <div class="pf-gc-name"><b>${esc(p.name)}</b><small>${kind === 'featured' ? '<span class="pf-gc-badge">Featured</span> · ' : ''}${live.length} holding${live.length === 1 ? '' : 's'}${tag}</small></div>
      <div class="pf-gc-btns">${pub}${del}</div>
    </div>
    ${p.desc ? `<p class="pf-gc-desc">${esc(p.desc)}</p>` : ''}
    <div class="pf-gc-icons">${icons}</div>
    <div class="pf-gc-bar">${bar}</div>
    ${body}
  </div>`
}

// Either list can be folded away to one line, and stays folded on this device.
const HIDE_KEY = 'hliq_pf_gallery_hidden'
let galHidden = { featured: false, local: false, ...store.get(HIDE_KEY, {}) }
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
function hideButtons() {
  for (const [id, k] of [['pfHideFeatured', 'featured'], ['pfHideLocal', 'local']]) {
    const b = $(id); if (!b) continue
    b.textContent = galHidden[k] ? 'Show' : 'Hide'
    b.setAttribute('aria-expanded', String(!galHidden[k]))
  }
}

function renderGallery() {
  const el = $('pfGallery'), fe = $('pfFeatured')
  if (!el || !fe) return
  $('pfGalTf').querySelectorAll('button').forEach(b => b.classList.toggle('is-on', b.dataset.g === galTf))
  hideButtons()
  // Featured: unknown is not empty — "loading" and "could not load" each say so.
  fe.innerHTML = galHidden.featured ? `<button class="pf-gal-folded" data-hide="featured">${featured ? plural(featured.length, 'featured portfolio', 'featured portfolios') : 'Featured portfolios'} hidden · <b>Show</b></button>`
    : featuredState === 'loading' && !featured ? '<div class="pf-gal-empty">Loading featured portfolios…</div>'
    : featuredState === 'failed' ? '<div class="pf-gal-empty">Featured portfolios did not load. <button class="pf-btn pf-btn--ghost" data-featured-retry>Retry</button></div>'
    : featured.length ? sortCards(featured.map(p => ({ p, ref: 'f:' + p.id, res: galResult(p) }))).map(e => cardHtml(e.p, e.ref, { kind: 'featured', res: e.res })).join('')
    : `<div class="pf-gal-empty">${isDev() ? 'Nothing featured yet. Press <b>Publish</b> on one of your portfolios to show it to everyone.' : 'No featured portfolios yet.'}</div>`
  $('pfDevNote').innerHTML = isDev()
    ? 'Developer mode: you can publish, update and remove featured portfolios. <button data-dev-out>Sign out</button>'
    : 'Built by Insolvent. Open one to test it — your changes stay on your device. <button data-dev-in>Developer sign-in</button>'
  const saved = store.get(SAVED_KEY, [])
  const cards = sortCards(saved.map((p, k) => ({ p, ref: 'l:' + k, res: galResult(p) }))).map(e => cardHtml(e.p, e.ref, { kind: 'local', res: e.res }))
  const sel = $('pfGalSort')
  if (sel && !sel.options.length) sel.innerHTML = SORTS.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')
  if (sel) sel.value = galSort
  cards.push(`<button class="pf-gc pf-gc--new" data-new><span>+</span>New portfolio</button>`)
  el.innerHTML = galHidden.local ? `<button class="pf-gal-folded" data-hide="local">${plural(saved.length, 'portfolio', 'portfolios')} of yours hidden · <b>Show</b></button>`
    : saved.length ? cards.join('')
    : `<div class="pf-gal-empty">Portfolios you save appear here as cards, with what they returned. They stay on this device. Build one below and press <b>Save</b>.</div>`
}

// Prices for every card, one coin at a time — the cards fill in as they arrive.
let galLoading = false
async function loadGalleryPrices() {
  if (galLoading) return
  galLoading = true
  try {
    // Only what is still unanswered: a featured portfolio the server already priced needs no
    // candles here at all, and on a warm cache that is every one of them.
    const all = [...(galHidden.featured ? [] : featured ?? []), ...(galHidden.local ? [] : store.get(SAVED_KEY, []))]
      .filter(p => !(galPerfSrc === srcMode() && galPerf?.[p.id]))
    const coins = [...new Set(all.flatMap(p => p.items.filter(i => Number(i.w) > 0).map(i => i.coin)))]
    await primeCloses(coins)
    renderGallery()
    for (const c of coins) {
      const fk = srcMode() + '|' + c
      if (closesOf(c) || galFailed.has(fk)) continue
      try { await ensureCloses(c) } catch { galFailed.add(fk) }
      // Cards pay funding, the server's and these alike, so a card you priced matches one it did.
      if (srcMode() !== 'tv') await ensureFunding(c)
      renderGallery()
      await sleep(200)
    }
  } finally { galLoading = false; renderGallery() }
}

// ── composition ──────────────────────────────────────────────────────────────
// ── asset performance: each holding's own price change, under the sector mix ──
// The market's move, not the portfolio's: a short holding's row is the asset going up or
// down, marked "short", so the list reads the same as any price chart. Daily closes, the same
// ones the backtest uses (fetchDaily, cached).
const PERF_TFS = [['7', '7D'], ['30', '30D'], ['90', '90D'], ['365', '1Y']]
function assetPerf(coin, days) {
  const s = closesOf(coin), arr = s?.pts
  if (!arr?.length) return null
  const from = dayOf(Date.now()) - days * DAY
  const k = arr.findIndex(c => c[0] >= from)
  if (k < 0) return null
  const pts = arr.slice(k), a = pts[0][1], b = pts[pts.length - 1][1]
  return { ret: b / a - 1, since: arr[0][0] > from ? arr[0][0] : null, pts: pts.map(c => c[1]), used: s.used, splicedAt: s.splicedAt }
}
const miniSpark = (v, up) => {
  if (!v || v.length < 2) return '<i class="pf-perf-spark"></i>'
  const W = 72, H = 22, lo = Math.min(...v), hi = Math.max(...v), sp = hi - lo || 1
  const d = v.map((x, i) => `${i ? 'L' : 'M'}${(i / (v.length - 1) * W).toFixed(1)},${(H - 2 - (x - lo) / sp * (H - 4)).toFixed(1)}`).join('')
  return `<svg class="pf-perf-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><path d="${d}" fill="none" stroke="${up ? 'var(--pos)' : 'var(--neg)'}" stroke-width="1.4" vector-effect="non-scaling-stroke"/></svg>`
}
function perfHtml(live) {
  if (!live.length) return ''
  const days = Number(S.perfTf ?? 365) || 365
  const rows = live.map(i => ({ i, p: assetPerf(i.coin, days) }))
    .sort((a, b) => (b.p?.ret ?? -Infinity) - (a.p?.ret ?? -Infinity))
  const max = Math.max(1e-9, ...rows.map(r => Math.abs(r.p?.ret ?? 0)))
  return `<div class="pf-perf-head"><div class="pf-lbl">Asset performance</div>
      <div class="mk-seg pf-seg pf-perf-tf" id="pfPerfTf">${PERF_TFS.map(([k, l]) => `<button data-perf="${k}" class="${String(days) === k ? 'is-on' : ''}">${l}</button>`).join('')}</div></div>
    <div class="pf-perf">${rows.map(({ i, p }) => `<div class="pf-perf-row">
      ${iconHtml(i.coin, i.sym)}
      <div class="pf-perf-name"><b>${esc(nameOf(i))}</b>${i.side === 'short' ? ' <i class="pf-short">short</i>' : ''}${p && srcMode() !== 'hl' ? ` <i class="pf-src" title="${p.splicedAt ? `${p.used === 'cg' ? 'CoinGecko' : 'Exchange'} prices before ${dLabel(p.splicedAt)}, Hyperliquid after` : p.used === 'tv' ? 'Exchange prices' : 'Hyperliquid prices'}">${p.splicedAt ? SRC_TAG[p.used] + '+HL' : SRC_TAG[p.used]}</i>` : ''}<small>${p?.since ? `since ${dLabel(p.since)}` : esc(rowById.get(i.coin)?.category ?? '')}</small></div>
      ${miniSpark(p?.pts, (p?.ret ?? 0) >= 0)}
      <span class="pf-perf-bar"><i class="${(p?.ret ?? 0) >= 0 ? 'up' : 'dn'}" style="width:${p ? (50 * Math.abs(p.ret) / max).toFixed(1) : 0}%"></i></span>
      <span class="pf-perf-val ${p ? cls(p.ret) : 'mk-dim'}">${p ? pct(p.ret) : (closesOf(i.coin) || galFailed.has(srcMode() + '|' + i.coin) ? '—' : '…')}</span>
    </div>`).join('')}</div>`
}
// Prices for the rows, one coin at a time, then a redraw. The backtest usually has them already.
let perfLoading = false
async function loadPerfPrices(live) {
  const fk = (c) => srcMode() + '|' + c
  const need = live.map(i => i.coin).filter(c => !closesOf(c) && !galFailed.has(fk(c)))
  if (perfLoading || !need.length) return
  perfLoading = true
  // The server first, in one request; then one by one only what it did not keep.
  try { await primeCloses(need); for (const c of need) { if (closesOf(c)) continue; try { await ensureCloses(c) } catch { galFailed.add(fk(c)) } await sleep(150) } }
  finally { perfLoading = false; renderComp() }
}

function renderComp() {
  const el = $('pfComp')
  const live = S.items.map((i, k) => ({ ...i, k, s: share(i) })).filter(i => i.s > 0)
  if (!live.length) { el.innerHTML = '<div class="pf-empty">The composition appears here.</div>'; return }
  const SIZE = 220, CX = SIZE / 2, SW = 30, R = (SIZE - SW) / 2 - 2, C = 2 * Math.PI * R
  const gap = live.length > 1 ? Math.min(3, C * 0.006) : 0
  let acc = 0
  const arcs = live.map(i => {
    const len = Math.max(0.5, i.s * C - gap), off = -acc
    acc += i.s * C
    return `<circle cx="${CX}" cy="${CX}" r="${R}" fill="none" stroke="${HOLD_COLORS[i.k % HOLD_COLORS.length]}" stroke-width="${SW}" stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}" transform="rotate(-90 ${CX} ${CX})"><title>${esc(nameOf(i))} ${(i.s * 100).toFixed(1)}%</title></circle>`
  }).join('')
  const longS = live.filter(i => i.side !== 'short').reduce((a, i) => a + i.s, 0)
  // Sector mix: the same categories as /markets and the app's Allocation → By sector.
  const sec = holdingsSectors(live.map(i => {
    const r = rowById.get(i.coin)
    return { id: i.coin, sym: r?.sym ?? i.sym, kind: i.kind === 'spot' ? 'spot' : 'perp', hlCat: r?.hlCat ?? null, label: i.sym,
             long: i.side === 'short' ? 0 : i.s, short: i.side === 'short' ? i.s : 0, accts: new Set() }
  }), meta ? { revenue: meta.revenue, sic: meta.sic } : null)
  el.innerHTML = `
    <div class="pf-comp-head"><div class="pf-lbl">Composition</div></div>
    ${S.desc ? `<p class="pf-comp-desc">${esc(S.desc)}</p>` : ''}
    <div class="pf-comp-body">
      <div class="pf-ring">
        <svg viewBox="0 0 ${SIZE} ${SIZE}">${arcs}</svg>
        <div class="pf-ring-c"><b>${esc(S.name || 'Portfolio')}</b><span>${live.length} holding${live.length === 1 ? '' : 's'}</span>
          <span>${longS >= 0.999 ? '100% long' : longS <= 0.001 ? '100% short' : `${(longS * 100).toFixed(0)}% long · ${((1 - longS) * 100).toFixed(0)}% short`}</span></div>
      </div>
      <div class="pf-legend">${live.slice().sort((a, b) => b.s - a.s).map(i => `
        <div class="pf-leg"><span class="pf-sw" style="background:${HOLD_COLORS[i.k % HOLD_COLORS.length]}"></span>${iconHtml(i.coin, i.sym)}
          <div><b>${esc(nameOf(i))}</b>${i.side === 'short' ? ' <i class="pf-short">short</i>' : ''}<small>${esc(rowById.get(i.coin)?.category ?? '')}</small></div>
          <span class="pf-leg-pct">${(i.s * 100).toFixed(1)}%</span></div>`).join('')}
      </div>
    </div>
    ${sec.sectors.length ? `<div class="pf-lbl" style="margin-top:14px">Sector mix</div>
      <div class="pf-secbar">${sec.sectors.map(s => `<i style="width:${(s.gross * 100).toFixed(2)}%;background:${sectorColor(s.key)}" title="${esc(s.label)} ${(s.gross * 100).toFixed(1)}%"></i>`).join('')}</div>
      <div class="pf-seclist">${sec.sectors.map(s => `<span><i style="background:${sectorColor(s.key)}"></i>${esc(s.label)} <b>${(s.gross * 100).toFixed(0)}%</b></span>`).join('')}</div>` : ''}
    ${perfHtml(live)}`
  loadPerfPrices(live)
}

// ── run controls ─────────────────────────────────────────────────────────────
function renderRunControls() {
  $('pfPeriod').querySelectorAll('button').forEach(b => b.classList.toggle('is-on', !S.from && b.dataset.p === String(S.period)))
  const { from, to } = windowOf()
  $('pfFrom').value = dateStr(from); $('pfTo').value = dateStr(to)
  $('pfFrom').max = $('pfTo').max = dateStr(Date.now())
  $('pfCapital').value = S.capital
  $('pfLev').querySelectorAll('button').forEach(b => b.classList.toggle('is-on', b.dataset.l === String(S.lev)))
  $('pfLevIn').value = S.lev === 'max' ? '' : S.lev
  $('pfLevIn').placeholder = S.lev === 'max' ? 'max' : ''
  $('pfMargin').querySelectorAll('button').forEach(b => b.classList.toggle('is-on', b.dataset.m === (S.margin === 'isolated' ? 'isolated' : 'cross')))
  $('pfMarginNote').textContent = S.margin === 'isolated'
    ? 'Each position has its own margin: one liquidated loses only its own, and the rest carry on.'
    : 'One pool for the whole account: a loss on one holding uses the others\' margin, and the account is liquidated as one.'
  $('pfLevNote').innerHTML = levNote()
  $('pfFee').value = S.fee
  $('pfBench').checked = !!S.bench
  $('pfWait').checked = !!S.listingWait
  $('pfCosts').checked = S.costs !== false
  $('pfSrc').querySelectorAll('button').forEach(b => b.classList.toggle('is-on', b.dataset.src === srcMode()))
  $('pfTf').value = S.tf; $('pfBoth').checked = !!S.both
  $('pfStrats').innerHTML = STRATEGIES.map(s => `<button data-strat="${s.id}" class="${S.strats.includes(s.id) ? 'is-on' : ''}" title="${esc(s.desc)}">${esc(s.label)}</button>`).join('')
  $('pfBots').innerHTML = BOT_STRATEGIES.map(([id, l]) => `<button data-bot="${id}" class="${S.bots.includes(id) ? 'is-on' : ''}" title="${esc(BOT_DESC[id] ?? '')}">${esc(l)}</button>`).join('')
  $('pfAllocParams').hidden = !S.strats.length
  renderAllocCards()
  $('pfBotParams').hidden = !S.bots.length
  renderBotCards()
}

// ── leverage, as Hyperliquid allows it ──
/** Each holding's leverage: asked, capped at its market's maximum (spot: 1×). */
function levFor(coin) {
  const r = rowById.get(coin)
  return effectiveLeverage(S.lev ?? 1, r?.maxLev ?? null, coin.startsWith('@') || r?.kind === 'spot')
}
function levNote() {
  const capped = S.items.filter(i => Number(i.w) > 0).map(i => [i, levFor(i.coin)])
    .filter(([i, l]) => S.lev === 'max' || l < Number(S.lev))
  const base = 'Each market is capped at its own Hyperliquid maximum; spot cannot be leveraged (1×).'
  if (!capped.length) return base
  const list = capped.map(([i, l]) => `${esc(nameOf(i))} ${l}×`).join(', ')
  return S.lev === 'max' ? `Max: ${list}.` : `${base} Here: ${list}.`
}

// ── the trading strategies' own settings, one card each ──
// Which settings a strategy reads comes from the Trade Simulator's own field list (BT_FIELDS),
// so a card can only offer what actually changes that strategy. Percentage take-profit and
// stop-loss belong to the five plain signal rules, each with an Off.
const BOT_FIELD_SKIP = new Set(['gridLower', 'gridUpper', 'gridUsdPerLevel', 'dcaBaseUsd', 'dcaSoUsd'])
function botFields(id) {
  if (id === 'gridladder') return LADDER_FIELDS
  const own = BT_FIELDS.filter(f => f.strategy === id && !BOT_FIELD_SKIP.has(f.key) && f.type !== 'time')
  const pct = PCT_EXITS.includes(id)
    ? [{ key: 'takeProfitPct', label: 'Take profit', unit: '%', step: '0.5', off: 'tpOff', hint: 'How far price must move your way, from the entry, to close in profit. Off: only the strategy\'s own exit closes it.' },
       { key: 'stopLossPct', label: 'Stop loss', unit: '%', step: '0.5', off: 'slOff', hint: 'How far against you, from the entry, before it is closed at a loss. Off: no stop.' }]
    : []
  // A stop of 0 is no stop at all for these, which the field should say rather than leave a reader to guess.
  const ZERO_IS_NONE = new Set(['stStopPct', 'dcaSlPct', 'tokyoStopPct'])
  return [...own.map(f => ({ ...f, ...(BOT_HINTS[f.key] ? { hint: BOT_HINTS[f.key] } : {}), ...(ZERO_IS_NONE.has(f.key) ? { unit: (f.unit ?? '') + ' · 0 = none' } : {}) })),
    ...(BOT_CHOICES[id] ?? []), ...pct]
}
// The Simulator's hints, where they speak of a form this page does not have.
const BOT_HINTS = {
  gridRangePct: 'How far above and below the first price the ladder reaches.',
  vbTpMult: 'Target distance, in multiples of the average candle range.',
  vbSlMult: 'Stop distance, on the same scale as the target.',
}
// Settings the engine reads that are a choice rather than a number.
const BOT_CHOICES = {
  bollinger: [{ key: 'bbMode', label: 'Mode', type: 'select', options: [['revert', 'Fade the band'], ['breakout', 'Follow the break']],
    hint: 'Fade bets a close outside a band snaps back to the middle; follow bets it is the start of a move.' }],
  grid: [{ key: 'gridTrail', label: 'Follow the price', type: 'select', options: [['1', 'Up, once sold out'], ['', 'Stay where it started']],
    hint: 'When the price rallies out of the top of the range and the grid has sold everything, move the range up to centre on the price. It never follows a fall.' },
    { key: 'gridGeometric', label: 'Spacing', type: 'select', options: [['', 'Even $ gaps'], ['1', 'Even % gaps']],
    hint: 'Even dollar gaps between rungs, or even percentage gaps (wider rungs higher up).' }],
}
const BOT_DESC = { ...Object.fromEntries(BT_STRATEGIES.map(([id, , d]) => [id, d.replace(/ -- /g, ' — ')])), gridladder: LADDER_DESC }
const bp = (id, key) => S.botParams?.[id]?.[key] ?? BOT_PARAM_DEFAULTS[key] ?? LADDER_DEFAULTS[key] ?? BT_DEFAULTS[key]
// The strategy cards are a lot of screen for something set once: closed until asked for,
// and that choice kept on this device. A flipped card stays flipped across re-renders.
const BOTCARDS_KEY = 'hliq_pf_botcards'
let botCardsOpen = false
try { botCardsOpen = localStorage.getItem(BOTCARDS_KEY) === '1' } catch {}
const flipped = new Set()
function renderBotCards() {
  renderCards({
    el: $('pfBotCards'), toggle: $('pfBotToggle'), open: botCardsOpen, ids: S.bots, pre: '',
    label: id => BOT_LABEL[id], tag: id => BT_STRATEGY_META[id]?.tag ?? '', desc: id => BOT_DESC[id] ?? '', fields: botFields,
    value: (id, key) => bp(id, key), off: (id, f) => f.off && S.botParams?.[id]?.[f.off], attr: (id, key) => `${id}|${key}`,
    note: id => (id === 'grid' ? 'Rungs sized to each holding\'s share of the capital.' : id === 'gridladder' ? 'One ladder per holding, centred on its first price in the window, with its share of the capital split between the bots. Long-only.' : id === 'dca' ? 'Orders sized so the base and every safety order fit in each holding\'s share.' : ''),
  })
}

// ── the allocation strategies' own settings, the same cards ──
// Kept flat on the portfolio (S.monthDay…), in the units a person types: percentages as 5, not 0.05.
const ALLOC_FIELDS = {
  hold: [],
  monthly: [{ key: 'monthDay', label: 'Day', unit: 'of the month', step: '1', min: 1, max: 28, hint: 'The day of each month it trades back to the weights (1–28, so every month has one).' }],
  weekly: [{ key: 'weekDay', label: 'Weekday', type: 'select', options: [['1', 'Monday'], ['2', 'Tuesday'], ['3', 'Wednesday'], ['4', 'Thursday'], ['5', 'Friday'], ['6', 'Saturday'], ['0', 'Sunday']], hint: 'The day of each week it trades back to the weights (UTC).' }],
  band: [{ key: 'band', label: 'Drift band', unit: 'points', step: '1', min: 1, max: 50, hint: 'How far a holding\'s share may wander from its weight before everything is put back: 5 means a 20% holding is left alone between 15% and 25%.' }],
  dca: [
    { key: 'dcaMode', label: 'Buy when', type: 'select', options: [['0', 'Every N days'], ['1', 'Price drops'], ['2', 'Either']], hint: 'Every N days: on a schedule. Price drops: each time the basket is a set % below where the last buy was made. Either: whichever comes first.' },
    { key: 'dcaEvery', label: 'Buy every', unit: 'days', step: '1', min: 1, max: 180, hint: 'Days between buys; the first is on day one. 7 is weekly, 30 about monthly. (Not used when buying on drops only.)' },
    { key: 'dcaDrop', label: 'Drop', unit: '% since last buy', step: '1', min: 1, max: 80, hint: 'Buy again once the basket is this far below where the last buy was made: 10 means each buy is about 10% cheaper than the one before. (Used by Price drops and Either.)' },
    { key: 'dcaBuys', label: 'Buys', unit: 'parts', step: '1', min: 1, max: 52, hint: 'How many parts the capital is split into for drop buys. If prices never drop enough, the rest stays in cash. (On a schedule, the backtest spreads the capital over every buy in the window.)' },
    { key: 'dcaUpfront', label: 'Up front', unit: '% of capital', step: '5', min: 0, max: 100, hint: 'Bought on day one; the rest is split equally over every buy. 0 is pure DCA, 100 is buying it all at once.' },
  ],
  invvol: [
    { key: 'monthDay', label: 'Day', unit: 'of the month', step: '1', min: 1, max: 28, hint: 'The day of each month it re-sizes the holdings.' },
    { key: 'volDays', label: 'Volatility over', unit: 'days', step: '1', min: 7, max: 180, hint: 'How many days of daily moves the volatility is measured over. Shorter reacts faster; longer is steadier.' },
  ],
  momentum: [
    { key: 'weekDay', label: 'Weekday', type: 'select', options: [['1', 'Monday'], ['2', 'Tuesday'], ['3', 'Wednesday'], ['4', 'Thursday'], ['5', 'Friday'], ['6', 'Saturday'], ['0', 'Sunday']], hint: 'The day of each week it re-picks (UTC).' },
    { key: 'momDays', label: 'Return over', unit: 'days', step: '1', min: 3, max: 180, hint: 'The window it ranks the holdings by. 30 is about a month.' },
    { key: 'momTop', label: 'Hold the top', unit: 'holdings', step: '1', min: 1, max: 20, hint: 'How many of the best performers it holds at once. Anything that fell over the window is never held, so it can hold fewer, or none.' },
  ],
  voltarget: [
    { key: 'weekDay', label: 'Weekday', type: 'select', options: [['1', 'Monday'], ['2', 'Tuesday'], ['3', 'Wednesday'], ['4', 'Thursday'], ['5', 'Friday'], ['6', 'Saturday'], ['0', 'Sunday']], hint: 'The day of each week it re-checks the volatility (UTC).' },
    { key: 'volDays', label: 'Volatility over', unit: 'days', step: '1', min: 7, max: 180, hint: 'How many days of daily moves the volatility is measured over. Shorter reacts faster; longer is steadier.' },
    { key: 'volTarget', label: 'Target', unit: '% a year', step: '5', min: 5, max: 300, hint: 'The yearly volatility it aims the basket at. Crypto majors run 50–80%; a lower target holds less of the basket more of the time.' },
  ],
  trend: [
    { key: 'trendDays', label: 'Average', unit: 'days', step: '1', min: 5, max: 200, hint: 'The moving average each price is compared with. 50 and 200 are the usual ones.' },
    { key: 'trendBuffer', label: 'Buffer', unit: '% · 0 = none', step: '0.5', min: 0, max: 20, hint: 'In only once the price is this far above the average, out only once it is this far below. Stops a price hugging its average from flipping in and out every day.' },
  ],
}
const ALLOC_NOTE = {
  hold: 'Nothing to set: bought once at the weights and never traded again.',
  band: 'Checked every day; when one holding is outside its band, all are rebalanced.',
}
const ALLOC_DESC = {
  hold: 'Buys the weights on day one and never trades again. Winners grow their share of the portfolio and losers shrink, so after a while the mix is not the one you set. The cheapest strategy: one set of fees, ever.',
  monthly: 'Once a month, sells what has grown past its weight and buys what has fallen below it, so the mix stays the one you set. In a market that trends one way this sells the winner early; in one that swings back and forth it buys low and sells high.',
  weekly: 'The same as monthly, every week: the mix stays closer to your weights, at the cost of more trades and more fees.',
  band: 'Leaves the portfolio alone until a holding drifts a set distance from its weight, then puts everything back. Trades only when it is needed, rather than on a calendar.',
  dca: 'Spreads the same capital over several buys instead of investing it all on day one — on a schedule, each time the price drops a set amount, or whichever comes first. Until it is fully invested part of the money sits in cash, which helps in a falling market and costs in a rising one. Buying on drops buys cheaper, but if the price only climbs it may never invest it all.',
  invvol: 'Sizes each holding by how much it swings: a coin twice as volatile gets half the share, so each one moves the basket about equally and no single wild coin dominates it. Your weights still count — they are adjusted, not replaced. Re-sized once a month.',
  momentum: 'Each week it ranks the holdings by their return over the window and holds only the best few, at their weights; the rest sits in cash. Anything that fell is never held, so in a market where everything falls it holds nothing. It rides what is working and drops what is not, and pays for it when leaders change quickly.',
  voltarget: 'Holds the basket at full size while it is calm, and less of it when it swings harder than your target — the rest waits in cash. The aim is a steadier ride: smaller in storms, full when quiet. It never adds leverage on top of what you chose, only steps back.',
  trend: 'Holds each asset only while its price is above its moving average and moves that share into cash when it falls below. It aims to sit out long declines, and pays for it in whipsaws when the price crosses back and forth.',
}
// "What do these do?" — every strategy in a section, in plain words, with the one idea the
// allocation strategies all share spelled out first.
const GUIDE_INTRO = {
  alloc: '<p class="pf-guide-intro"><b>Rebalancing</b> means selling some of what has grown past its target share and buying what has fallen below it, so the basket goes back to the mix you set. If you set 50% BTC / 50% ETH and BTC doubles, you end up with about 67% / 33%; a rebalance sells BTC and buys ETH until it is 50 / 50 again. These strategies differ only in <i>when</i> they do it.</p>',
  bot: '<p class="pf-guide-intro">These trade each holding on its own, using price signals, with that holding\'s share of the capital. A <b>trade</b> is one entry and its exit. Turning on <b>Trade both directions</b> lets them short as well as buy.</p>',
}
function renderGuide(kind) {
  const el = $(kind === 'alloc' ? 'pfAllocGuide' : 'pfBotGuide'), btn = $(kind === 'alloc' ? 'pfAllocGuideBtn' : 'pfBotGuideBtn')
  if (!el || !btn) return
  const open = !el.hidden
  btn.setAttribute('aria-expanded', String(open)); btn.textContent = open ? 'Hide' : 'What do these do?'
  if (!open) return
  const rows = kind === 'alloc'
    ? STRATEGIES.map(s => [s.label, ALLOC_DESC[s.id] ?? s.desc ?? ''])
    : BOT_STRATEGIES.map(([id, l]) => [l, BOT_DESC[id] ?? ''])
  el.innerHTML = GUIDE_INTRO[kind] + `<dl>${rows.map(([l, d]) => `<div><dt>${esc(l)}</dt><dd>${esc(d)}</dd></div>`).join('')}</dl>`
}
const ALLOC_UI_DEFAULTS = { monthDay: 1, weekDay: 1, band: 5, dcaEvery: 7, dcaUpfront: 0, trendDays: 50, trendBuffer: 0, dcaMode: 0, dcaDrop: 10, dcaBuys: 8, volDays: 30, momDays: 30, momTop: 3, volTarget: 50 }
const ALLOC_FIELD = Object.fromEntries(Object.values(ALLOC_FIELDS).flat().map(f => [f.key, f]))
const ap = key => S[key] ?? ALLOC_UI_DEFAULTS[key]
const ALLOCCARDS_KEY = 'hliq_pf_alloccards'
let allocCardsOpen = false
try { allocCardsOpen = localStorage.getItem(ALLOCCARDS_KEY) === '1' } catch {}
function renderAllocCards() {
  renderCards({
    el: $('pfAllocCards'), toggle: $('pfAllocToggle'), open: allocCardsOpen, ids: S.strats, pre: 'alloc:',
    label: id => STRATEGY_LABEL[id], tag: id => STRATEGIES.find(x => x.id === id)?.desc ?? '', desc: id => ALLOC_DESC[id] ?? '', fields: id => ALLOC_FIELDS[id] ?? [],
    value: (id, key) => ap(key), off: () => false, attr: (id, key) => `alloc|${key}`, note: id => ALLOC_NOTE[id] ?? '',
  })
}

// One card per selected strategy: its settings on the front; on the back, what it does and what
// each setting means. Shared by both kinds of strategy.
function renderCards({ el, toggle, open, ids, pre, label, tag, desc, fields, value, off: isOff, attr, note }) {
  if (!el) return
  if (toggle) { toggle.classList.toggle('is-on', open); toggle.setAttribute('aria-expanded', String(open)); toggle.textContent = open ? 'Hide strategy settings' : `Strategy settings (${ids.length})` }
  el.hidden = !open || !ids.length
  if (el.hidden) return
  el.innerHTML = ids.map(id => {
    const fl = fields(id), key = pre + id, isFlipped = flipped.has(key), extra = note(id)
    const head = (back) => `<div class="pf-botcard-h"><div><b>${esc(label(id))}</b><small>${esc(back ? 'How it works' : tag(id))}</small></div>
      <button type="button" class="pf-flip" data-flip="${key}" aria-label="${back ? 'Back to the settings' : 'What this strategy does'}" title="${back ? 'Back to the settings' : 'What this strategy does'}">${back ? '↺' : 'i'}</button></div>`
    const input = (f, off) => {
      const v = value(id, f.key)
      if (f.type === 'select') {
        const sv = v === true ? '1' : v === false || v == null ? '' : String(v)
        return `<select data-bpsel="${attr(id, f.key)}">${f.options.map(([o, l]) => `<option value="${o}" ${o === sv ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`
      }
      return `<input type="number" data-bp="${attr(id, f.key)}" value="${v}" step="${f.step ?? 1}"${f.min != null ? ` min="${f.min}"` : ''}${f.max != null ? ` max="${f.max}"` : ''} ${off ? 'disabled' : ''}>`
    }
    return `<div class="pf-botcard${isFlipped ? ' is-flipped' : ''}" data-card="${key}"><div class="pf-botcard-in">
      <div class="pf-botcard-face pf-botcard-front" ${isFlipped ? 'inert' : ''}>${head(false)}
        <div class="pf-botcard-f">${fl.map(f => {
          const off = isOff(id, f)
          return `<label class="${off ? 'is-off' : ''}${f.type === 'select' ? ' is-sel' : ''}" title="${esc(f.hint ?? '')}"><span>${esc(f.label)}</span>${input(f, off)}
            <span class="pf-unit">${f.unit ? `<em>${esc(f.unit)}</em>` : ''}${f.off ? `<span class="pf-off"><input type="checkbox" data-bpoff="${attr(id, f.off)}" ${off ? 'checked' : ''}> Off</span>` : ''}</span></label>`
        }).join('')}</div>
        ${extra ? `<p class="pf-help">${esc(extra)}</p>` : ''}
      </div>
      <div class="pf-botcard-face pf-botcard-back" ${isFlipped ? '' : 'inert'}>${head(true)}
        <p class="pf-botcard-desc">${esc(desc(id))}</p>
        ${fl.length ? `<dl class="pf-botcard-dl">${fl.map(f => `<dt>${esc(f.label)}</dt><dd>${esc(f.hint ?? '')}</dd>`).join('')}</dl>` : ''}
      </div>
    </div></div>`
  }).join('')
}

function windowOf() {
  const now = Date.now()
  if (S.from) return { from: Date.parse(S.from + 'T00:00:00Z'), to: S.to ? Math.min(now, Date.parse(S.to + 'T00:00:00Z') + DAY - 1) : now }
  const days = S.period === 'max' ? Math.ceil((now - HIST_FROM) / DAY) : Number(S.period)
  return { from: dayOf(now) - days * DAY, to: now }
}

// ── running ──────────────────────────────────────────────────────────────────
let runSeq = 0, last = null
function setStatus(t) { $('pfStatusText').textContent = t }

async function run() {
  const my = ++runSeq
  const items = S.items.filter(i => Number(i.w) > 0).map(i => ({ key: i.coin, weight: Number(i.w), side: i.side }))
  const res = $('pfResults')
  if (!items.length) { res.innerHTML = '<div class="pf-card pf-empty">Add at least one holding with a weight to test it.</div>'; last = null; return }
  if (!S.strats.length && !S.bots.length) { res.innerHTML = '<div class="pf-card pf-empty">Pick at least one strategy above.</div>'; last = null; return }
  const { from, to } = windowOf()
  const need = [...new Set([...items.map(i => i.key), ...(S.bench ? ['BTC'] : [])])]
  const failed = []
  await primeCloses(need)
  if (my !== runSeq) return
  const todo = need.filter(c => !closesOf(c))
  for (const [n, coin] of todo.entries()) {
    if (my !== runSeq) return
    setStatus(`loading prices ${n + 1}/${todo.length}…`)
    res.classList.add('is-busy')
    try { await ensureCloses(coin); await sleep(150) } catch { failed.push(coin) }
  }
  if (my !== runSeq) return
  const candles = Object.fromEntries(need.filter(c => closesOf(c)).map(c => [c, closesOf(c).pts]))
  const opts = { capital: Number(S.capital) || 10_000, leverage: S.lev === 'max' ? 1 : (Number(S.lev) || 1), feeBps: (Number(S.fee) || 0) * 100, band: (Number(ap('band')) || 5) / 100, trendDays: Math.max(2, Number(ap('trendDays')) || 50),
    monthDay: Number(ap('monthDay')), weekDay: Number(ap('weekDay')), dcaEvery: Number(ap('dcaEvery')), dcaUpfront: Number(ap('dcaUpfront')) / 100, trendBuffer: Number(ap('trendBuffer')) / 100, listing: S.listingWait ? 'wait' : 'join',
    dcaMode: Number(ap('dcaMode')), dcaDrop: Number(ap('dcaDrop')) / 100, dcaBuys: Number(ap('dcaBuys')), volDays: Number(ap('volDays')), momDays: Number(ap('momDays')), momTop: Number(ap('momTop')), volTarget: Number(ap('volTarget')) / 100,
    // Leverage per market, capped at what Hyperliquid allows there; the margin mode.
    levBy: Object.fromEntries(items.map(i => [i.key, levFor(i.key)])),
    szBy: Object.fromEntries(items.map(i => [i.key, rowById.get(i.key)?.szDec ?? null])), margin: S.margin === 'isolated' ? 'isolated' : 'cross',
    // Each market's maintenance margin, 1/(2 × its max leverage), as Hyperliquid sets it.
    mmr: Object.fromEntries(items.map(i => [i.key, rowById.get(i.key)?.maxLev > 0 ? 1 / (2 * rowById.get(i.key).maxLev) : undefined]).filter(([, v]) => v)) }
  const costs = await costsFor(items.map(i => i.key))
  if (my !== runSeq) return
  opts.funding = costs.funding; opts.book = costs.book
  const r = backtest({ candles, items, from, to, strategies: S.strats, opts, bench: S.bench ? 'BTC' : null })
  if (failed.some(c => items.some(i => i.key === c)) || r.missing.length) {
    res.classList.remove('is-busy')
    const names = [...new Set([...failed, ...r.missing])].filter(c => items.some(i => i.key === c)).map(c => rowById.get(c)?.sym ?? c)
    res.innerHTML = `<div class="pf-card pf-empty">No price history came back for ${esc(names.join(', '))}. <button class="pf-btn" id="pfRetry">Retry</button></div>`
    $('pfRetry')?.addEventListener('click', () => { failed.forEach(c => { daily.delete(c); closesBy.delete(srcMode() + '|' + c) }); run() })
    setStatus('prices did not load'); last = null
    return
  }
  if (!r.days.length) { res.classList.remove('is-busy'); res.innerHTML = '<div class="pf-card pf-empty">No days in that window have a price for every holding. Try a later start.</div>'; last = null; return }
  // Trading strategies: finer candles, over the same days the allocation runs use.
  const runs = r.runs.map(x => ({ ...x, label: STRATEGY_LABEL[x.id] }))
  let cut = false
  if (S.bots.length) {
    const ohlc = {}
    const tf = S.tf in TF_MS ? S.tf : '4h'
    const end = r.days[r.days.length - 1] + DAY - 1
    let k = 0
    for (const i of items) {
      if (my !== runSeq) return
      const key = `${i.key}|${tf}`
      setStatus(`loading ${tf} candles ${++k}/${items.length}…`)
      try {
        const all = tf === '1d' ? await fetchDaily(i.key) : await fetchIntra(i.key, tf, r.start, end)
        // Indicators warm up on the history before the window; trades start inside it.
        ohlc[i.key] = all.filter(c => c.t <= end)
        if (tf !== '1d' && all.length && all[0].t > r.start) cut = true
        if (tf !== '1d') await sleep(150)
      } catch { ohlc[i.key] = [] }
    }
    if (my !== runSeq) return
    // Splits: each candle scaled as its day's close was (Hyperliquid's own, repaired), so a
    // 3-for-1 is not a crash that trips every stop. The warm-up stays: botRun values the run
    // from the window's first day, with indicators that have their history.
    for (const i of items) {
      const raw = new Map((daily.get(i.key) ?? []).map(k => [dayOf(k.t), k.c]))
      const fixed = await ensureClosesIn('hl', i.key).catch(() => null)
      if (!fixed?.pts?.length || !raw.size) continue
      const f = new Map(fixed.pts.map(([t, c]) => [dayOf(t), raw.get(dayOf(t)) > 0 ? c / raw.get(dayOf(t)) : 1]))
      if ([...f.values()].every(v => Math.abs(v - 1) < 1e-9)) continue
      let last = 1
      ohlc[i.key] = ohlc[i.key].map(c => { const v = f.get(dayOf(c.t)); if (v != null) last = v; return { ...c, o: c.o * last, h: c.h * last, l: c.l * last, c: c.c * last } })
    }
    for (const id of S.bots) {
      const o = { capital: opts.capital, leverage: opts.leverage, feeBps: opts.feeBps, both: !!S.both, funding: opts.funding, book: opts.book, levBy: opts.levBy, szBy: opts.szBy, margin: opts.margin, params: S.botParams?.[id] ?? {} }
      const run = id === 'gridladder'
        ? await ladderRun(ohlc, items, r.days, { ...o, progress: (k, n) => setStatus(`simulating the grid ladder ${k}/${n}…`) })
        : botRun(ohlc, items, r.days, id, o)
      if (my !== runSeq) return
      runs.push({ ...run, label: BOT_LABEL[id] })
    }
  }
  runs.forEach((x, i) => { x.color = RUN_COLORS[i % RUN_COLORS.length] })
  last = { ...r, runs, cut, opts, from, to, items }
  if (!runs.some(x => x.id === focus)) focus = runs.slice().sort((a, b) => b.final - a.final)[0]?.id ?? null
  res.classList.remove('is-busy')
  setStatus(`tested ${dLabel(r.days[0])} → ${dLabel(r.days[r.days.length - 1])}`)
  renderComp()          // the asset performance rows read the prices this run fetched
  renderResults()
}

// ── results ──────────────────────────────────────────────────────────────────
function niceMax(v) { const p = 10 ** Math.floor(Math.log10(Math.max(1e-9, v))); for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p; return 10 * p }

function lineChart(series, days, { h = 300, fmt = short$, minZero = false, signed = false } = {}) {
  const W = Math.max(300, $('pfResults').clientWidth - 2)
  const pad = { l: 58, r: 14, t: 12, b: 26 }
  const iw = W - pad.l - pad.r, ih = h - pad.t - pad.b
  const vals = series.flatMap(s => s.v)
  let lo = Math.min(...vals), hi = Math.max(...vals)
  if (minZero) lo = Math.min(0, lo)
  if (signed) { hi = 0; lo = Math.min(lo, -0.01) }
  if (hi === lo) { hi += 1; lo -= 1 }
  const span = hi - lo
  lo -= signed ? span * 0.05 : span * 0.06; hi += signed ? 0 : span * 0.06
  const x = (i) => pad.l + (days.length > 1 ? i / (days.length - 1) : 0.5) * iw
  const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * ih
  const ticks = 5
  const grid = Array.from({ length: ticks + 1 }, (_, k) => lo + (hi - lo) * k / ticks)
    .map(v => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="pf-grid"/><text x="${pad.l - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" class="pf-axis">${fmt(v)}</text>`).join('')
  const xt = [0, Math.floor(days.length / 3), Math.floor(2 * days.length / 3), days.length - 1].filter((v, i, a) => a.indexOf(v) === i)
    .map((i, k, a) => `<text x="${x(i).toFixed(1)}" y="${h - 6}" text-anchor="${k === 0 ? 'start' : k === a.length - 1 ? 'end' : 'middle'}" class="pf-axis">${MON[new Date(days[i]).getUTCMonth()]} '${String(new Date(days[i]).getUTCFullYear()).slice(2)}</text>`).join('')
  const lines = series.map(s => {
    const d = s.v.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('')
    const dim = focus && s.id !== focus && s.id !== '__bench' ? ' pf-dim' : ''
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.id === focus ? 2.4 : 1.6}" ${s.dash ? 'stroke-dasharray="5 4"' : ''} class="pf-line${dim}" data-id="${esc(s.id)}"/>`
  }).join('')
  return { svg: `<svg viewBox="0 0 ${W} ${h}" width="${W}" height="${h}" class="pf-svg">${grid}${xt}${lines}<line class="pf-cross" y1="${pad.t}" y2="${pad.t + ih}" x1="-10" x2="-10"/><rect class="pf-hit" x="${pad.l}" y="${pad.t}" width="${iw}" height="${ih}"/></svg>`, x, pad, iw }
}

// ── the results table: sortable by any column ──
const RES_COLS = [
  ['label', 'Strategy', 'Name'], ['final', 'Final', 'Final value'], ['ret', 'Return', 'Total return over the window'],
  ['cagr', 'Annual', 'Annualised return (only over a year or more)'], ['maxDd', 'Max DD', 'Largest fall from a high'], ['maxUp', 'Max up', 'Highest point above the start'],
  ['vol', 'Vol.', 'Annualised volatility of daily returns'], ['sharpe', 'Sharpe', 'Mean daily return over its volatility, annualised; no risk-free rate'],
  ['best', 'Best / worst', 'Best and worst single day (sorted by best)'], ['trades', 'Trades', 'Trades (trading strategies) or rebalances (allocation)'],
  ['costs', 'Costs', 'Fees + funding + slippage (funding: paid when positive, received when negative)'],
]
let resSort = { key: null, asc: false }
const costOf = (x) => (x.fees ?? 0) + (x.funding ?? 0) + (x.slippage ?? 0)
/**
 * Max upside, as a fraction like maxDd: the highest point above the start (src/runup.js), from the
 * run's own equity — computed here rather than in pfbacktest.js, which the strategy server also
 * loads (a change there restarts every bot). Null when the run carries no curve.
 */
const upOf = (x) => {
  if (x == null) return null
  if (Number.isFinite(x.maxUp)) return x.maxUp
  const pct = Array.isArray(x.equity) ? maxRunupPct(x.equity) : null
  return pct == null ? null : pct / 100
}
const runKey = (x, k) => k === 'label' ? x.label : k === 'trades' ? (x.trades ?? x.rebalances ?? null) : k === 'costs' ? costOf(x) : k === 'maxUp' ? upOf(x) : x[k]
/** "$1,410" over "fees 79 · funding 1,212 · slip 119"; funding received reads as a negative cost. */
function costCell(x) {
  if (x.fees == null && x.funding == null && x.slippage == null) return '—'
  const n = (v) => (v < 0 ? '-' : '') + Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })
  const parts = [`fees ${n(x.fees ?? 0)}`]
  if (x.funding != null) parts.push(`funding ${n(x.funding)}`)
  if (x.slippage != null) parts.push(`slip ${n(x.slippage)}`)
  const est = x.feesEstimated || x.slippage != null || x.fundEstDays > 0
  const tip = [x.feesEstimated ? 'Fees summed from the simulated fills.' : 'Fees charged on every trade.',
    x.funding != null ? `Funding over ${x.fundDays} days${x.fundEstDays ? `, ${x.fundEstDays} of them estimated from the market's average` : ', all from actual rates'}.` : '',
    x.slippage != null ? 'Slippage estimated: half the spread plus impact by order size against volume.' : ''].filter(Boolean).join(' ')
  // Costs are dollars summed over the whole run, paid out of whatever the balance was at the
  // time. A leveraged run that swung to $500k pays costs on $500k, so "$1.3M of costs on $10k"
  // reads as impossible until it is set against the AVERAGE balance it was paid from.
  const avg = Array.isArray(x.equity) && x.equity.length ? x.equity.reduce((s, v) => s + (v || 0), 0) / x.equity.length : null
  const share = avg > 0 ? costOf(x) / avg : null
  const shareTxt = share == null ? '' : `<small class="pf-costs pf-costs-share${share > 1 ? ' mk-dn' : ''}" title="Total costs divided by the average balance over the run (${usd(avg, 0)})">${(share * 100).toFixed(share < 0.1 ? 1 : 0)}% of avg. balance${share > 1 ? ' · heavy trading' : ''}</small>`
  return `<span title="${esc(tip + ' Already taken out of Final and Return.')}">${est ? '≈ ' : ''}${usd(costOf(x), 0)}</span><small class="pf-costs">${parts.join(' · ')}</small>${shareTxt}`
}
/** Sorted by the chosen column; unknowns last either way; the BTC benchmark stays at the bottom. */
function sortRuns(all) {
  const bench = all.filter(x => x.id === '__bench'), rest = all.filter(x => x.id !== '__bench')
  if (!resSort.key) return [...rest, ...bench]
  const k = resSort.key, dir = resSort.asc ? 1 : -1
  return [...rest.slice().sort((a, b) => {
    const x = runKey(a, k), y = runKey(b, k)
    if (x == null || y == null || Number.isNaN(x) || Number.isNaN(y)) return (x == null) - (y == null)
    return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir
  }), ...bench]
}

function renderResults() {
  const L = last
  if (!L) return
  const res = $('pfResults')
  const all = [...L.runs, ...(L.bench ? [{ ...L.bench, id: '__bench', label: 'BTC, held', color: BENCH_COLOR, dash: true }] : [])]
  const notes = []
  const nm = (k) => esc(coinName(k, symOf(k)))
  // Leverage that Hyperliquid would not have allowed is not used: say where it was capped.
  const capped = L.items.map(i => i.key).filter(k => L.opts.levBy?.[k] != null && (S.lev === 'max' || L.opts.levBy[k] < Number(S.lev)))
  if (capped.length) notes.push(`Leverage ${S.lev === 'max' ? "at each market's maximum" : esc(String(S.lev)) + '× asked'}: ${capped.map(k => `${nm(k)} ${L.opts.levBy[k]}×`).join(', ')} — the most Hyperliquid allows there (spot: none).`)
  const iso = L.runs.filter(x => x.isoLiqs > 0)
  if (iso.length) notes.push(`Isolated margin: ${iso.map(x => `${esc(x.label)} had ${x.isoLiqs} position${x.isoLiqs === 1 ? '' : 's'} liquidated`).join('; ')} — each lost only its own margin; the rest carried on.`)
  if (srcMode() !== 'hl') {
    const by = (f) => L.items.map(i => i.key).filter(k => f(closesOf(k))).map(nm)
    if (srcMode() === 'tv') {
      const ext = by(s => s?.used === 'tv'), own = by(s => s?.used === 'hl')
      notes.push(`Price data: exchange prices${ext.length ? ` for ${ext.join(', ')}` : ''} (the prices TradingView charts, from Yahoo Finance)${own.length ? `; ${own.join(', ')} ${own.length === 1 ? 'has' : 'have'} no verified exchange symbol and ${own.length === 1 ? 'uses' : 'use'} Hyperliquid's` : ''}.`)
    } else {
      const sp = L.items.map(i => i.key).map(k => [k, closesOf(k)]).filter(([, s]) => s?.splicedAt)
      notes.push(sp.length
        ? `Price data, mixed: Hyperliquid from each listing; before it, ${sp.map(([k, s]) => `${nm(k)} from ${s.used === 'cg' ? 'CoinGecko' : 'exchange prices'} until ${dLabel(s.splicedAt)}`).join(', ')}.`
        : 'Price data, mixed: every holding had Hyperliquid history for the whole window, so nothing was added.')
    }
    if (L.bots?.length || S.bots.length) notes.push('The trading strategies always run on Hyperliquid candles.')
  }
  if (L.clippedBy) notes.push(S.listingWait
    ? `Starts ${dLabel(L.start)}: ${nm(L.clippedBy)} was listed then, and this test waits until every holding trades.`
    : `Starts ${dLabel(L.start)}: no holding traded before then; ${nm(L.clippedBy)} was the first.`)
  if (L.joined?.length) notes.push(`Joined when listed: ${L.joined.map(j => `${nm(j.key)} on ${dLabel(j.t)}`).join(', ')}. Until then their weight was spread over the holdings that traded, and each was bought on its first day. The trading strategies keep a holding's share in cash until it lists.`)
  if (S.costs !== false) {
    const fr = L.runs.find(x => x.funding != null)
    if (srcMode() === 'tv') notes.push('Exchange prices are owning the asset: no funding is charged. Slippage is estimated from Hyperliquid\'s spread and volume.')
    else if (fr && fr.fundDays > 0) notes.push(`Funding: Hyperliquid's hourly rates${fr.fundEstDays ? ` — ${fr.fundEstDays} of ${fr.fundDays} days estimated from each market's average, where its history is not in yet` : ', every day from actual rates'}. Slippage is an estimate: half the spread plus market impact.`)
    else if (fr) notes.push('Funding: none charged — no funding rates for these markets (spot tokens have none). Slippage is an estimate: half the spread plus market impact.')
  }
  if (L.cut) notes.push(`The trading strategies use the most recent 5,000 ${esc(S.tf)} candles, which start after the window does. Choose 4-hour or daily candles to cover all of it.`)
  const liq = all.filter(x => x.liquidated)
  if (liq.length) notes.push(`Liquidated: ${liq.map(x => `${esc(x.label)} ${x.liqCount > 1 ? `${x.liqCount} times, first` : 'on'} ${dLabel(x.liquidated)}`).join('; ')}.${liq.some(x => x.id === 'bot:gridladder') ? ' A liquidated ladder bot starts again around the price with what its account had left; turn liquidations off on its card to see it hold instead.' : ''}`)
  // Grid, DCA and the ladder size their orders from each holding's share: say when that share
  // made them adapt, and when one was too small to trade at all — "nothing happened" is a result
  // a reader should be able to explain from the page.
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`
  const adapted = L.runs.filter(x => x.adapted)
  if (adapted.length) notes.push(`Sized to the capital: ${adapted.map(x => `${esc(x.label)} (${plural(x.adapted, 'holding')})`).join('; ')} ran with fewer levels or orders, so each order clears Hyperliquid's $10 minimum.`)
  const small = L.runs.filter(x => x.tooSmall)
  if (small.length) notes.push(`Too small to trade: ${small.map(x => `${esc(x.label)} (${plural(x.tooSmall, 'holding')})`).join('; ')} stayed in cash — a share that cannot fund even the smallest grid. Raise the capital or hold fewer markets.`)
  for (const x of L.runs.filter(x => x.failed?.length)) notes.push(`${esc(x.label)} could not be simulated on ${x.failed.map(f => esc(f)).join('; ')} — counted as cash.`)
  const moved = L.runs.filter(x => x.recentres)
  if (moved.length) notes.push(`Followed the price up: ${moved.map(x => `${esc(x.label)} ${plural(x.recentres, 'time')}`).join('; ')}.`)
  const openN = L.runs.reduce((a, x) => a + (x.open ?? 0), 0)
  if (openN) notes.push(`${openN} trade${openN === 1 ? ' was' : 's were'} still open when the window ended and ${openN === 1 ? 'is' : 'are'} not counted.`)

  const eq = lineChart(all.map(s => ({ id: s.id, color: s.color, dash: s.dash, v: s.equity })), L.days)
  const dd = lineChart(all.map(s => ({ id: s.id, color: s.color, dash: s.dash, v: s.dd })), L.days, { h: 150, fmt: (v) => (v * 100).toFixed(0) + '%', signed: true })
  const best = L.runs.slice().sort((a, b) => b.final - a.final)[0]
  const f = all.find(x => x.id === focus) ?? best
  const contrib = f ? Object.entries(f.pnlBy).map(([k, v]) => ({ k, v, sym: coinName(k, symOf(k)) })).sort((a, b) => b.v - a.v) : []
  const cmax = Math.max(1e-9, ...contrib.map(c => Math.abs(c.v)))
  const tradesOf = (x) => x.id === '__bench' ? '1' : x.cycles != null ? `<span title="Completed buy → sell cycles, across every holding's ladder">${x.cycles} cycles</span>` : x.trades != null && x.won != null ? `${x.trades}${x.won + x.lost ? ` · ${Math.round(100 * x.won / (x.won + x.lost))}% won` : ''}` : x.rebalances != null ? `<span title="Times the basket was traded back to its weights">${x.rebalances} rebalance${x.rebalances === 1 ? '' : 's'}</span>` : '—'

  res.innerHTML = `
    ${notes.length ? `<div class="pf-notes">${notes.map(n => `<p>${n}</p>`).join('')}</div>` : ''}
    <div class="mk-cards pf-cards">
      <div class="mk-card"><div class="mk-card__lbl">Best</div><div class="mk-card__val">${esc(best?.label ?? '—')}</div><div class="mk-card__sub ${cls(best?.ret)}">${pct(best?.ret)} · ${usd(best?.final)}</div></div>
      <div class="mk-card"><div class="mk-card__lbl">Window</div><div class="mk-card__val">${L.days.length - 1} days</div><div class="mk-card__sub">${dLabel(L.days[0])} → ${dLabel(L.days[L.days.length - 1])}</div></div>
      <div class="mk-card"><div class="mk-card__lbl">Capital</div><div class="mk-card__val">${usd(L.opts.capital)}</div><div class="mk-card__sub">${S.lev === 'max' ? 'max leverage' : esc(String(S.lev)) + '×'} ${esc(L.opts.margin)} · fee ${(L.opts.feeBps / 100).toFixed(3)}% a trade</div></div>
      ${L.bench ? `<div class="mk-card"><div class="mk-card__lbl">BTC, held</div><div class="mk-card__val ${cls(L.bench.ret)}">${pct(L.bench.ret)}</div><div class="mk-card__sub">max drawdown ${pct(L.bench.maxDd)} · max upside ${pct(upOf(L.bench))}</div></div>` : ''}
    </div>
    <div class="pf-card pf-chart-card">
      <div class="pf-chart-head"><div class="pf-lbl">Value</div><div class="pf-key">${all.map(s => `<button data-focus="${esc(s.id)}" class="${s.id === focus ? 'is-on' : ''}"><i style="background:${s.color}${s.dash ? ';opacity:.6' : ''}"></i>${esc(s.label)}</button>`).join('')}</div></div>
      <div class="pf-chart" id="pfEq">${eq.svg}<div class="pf-tip" id="pfTip" hidden></div></div>
      <div class="pf-lbl" style="margin-top:10px">Drawdown <small>below the highest value so far</small></div>
      <div class="pf-chart" id="pfDd">${dd.svg}</div>
    </div>
    <div class="mk-table-wrap pf-table-wrap">
      <table class="mk-table pf-table">
        <thead><tr>${RES_COLS.map(([k, l, tip]) => `<th data-rsort="${k}" class="${k === 'label' ? 'mk-c-asset ' : ''}${resSort.key === k ? 'is-on' : ''}" ${resSort.key === k ? `data-dir="${resSort.asc ? '▲' : '▼'}"` : ''} title="${esc(tip)}">${l}</th>`).join('')}</tr></thead>
        <tbody>${sortRuns(all).map(x => `<tr data-focus="${esc(x.id)}" class="${x.id === focus ? 'is-focus' : ''}${x.id === '__bench' ? ' pf-bench' : ''}">
          <td class="mk-c-asset"><span class="pf-runname"><i style="background:${x.color}"></i>${esc(x.label)}</span>${x.liquidated ? `<small class="mk-dn pf-liq">${x.liqCount > 1 ? `liquidated ${x.liqCount}× · first ` : 'liquidated '}${dLabel(x.liquidated)}</small>` : ''}</td>
          <td data-l="Final value">${usd(x.final)}</td><td data-l="Return" class="${cls(x.ret)}">${pct(x.ret)}</td><td data-l="Annualised" class="${cls(x.cagr)}">${x.cagr == null ? '<span class="mk-dim" title="Only over a year or more">—</span>' : pct(x.cagr)}</td>
          <td data-l="Max drawdown" class="mk-dn">${pct(x.maxDd)}</td><td data-l="Max upside" class="mk-up">${pct(upOf(x))}</td><td data-l="Volatility">${x.vol ? (x.vol * 100).toFixed(0) + '%' : '—'}</td><td data-l="Sharpe">${x.sharpe == null ? '—' : x.sharpe.toFixed(2)}</td>
          <td data-l="Best / worst day"><span class="${cls(x.best)}">${pct(x.best)}</span> <span class="mk-dim">/</span> <span class="${cls(x.worst)}">${pct(x.worst)}</span></td>
          <td data-l="Trades">${tradesOf(x)}</td>
          <td data-l="Costs">${costCell(x)}</td>
        </tr>`).join('')}</tbody>
      </table>
    </div>
    <div class="pf-table-note">
      <p><b>Every return here is after costs.</b> Fees, funding and slippage are taken out of the balance as they happen, so Final and Return already include them — a high return is not hiding its costs.</p>
      <p><b>Costs are dollars over the whole run</b>, paid from whatever the balance was at the time. With leverage a balance can swing far above the starting capital, and costs grow with it — so a run can show costs bigger than its final value. Compare them with the <b>average balance</b> under each figure: over 100% means the strategy traded its whole account many times over.</p>
      <p><b>Trades</b>: for an allocation strategy, how many times the basket was <i>rebalanced</i> — traded back to the weights you set. For a trading strategy, how many trades it opened and closed, and the share that made money.</p>
      <p><b>Max DD</b> (drawdown): the biggest fall from a high point. <b>Vol.</b>: how much the value swings, yearly. <b>Sharpe</b>: return per unit of swing — above 1 is good. <b>Best / worst</b>: the best and worst single day.</p>
    </div>
    ${f && f.id !== '__bench' ? `<div class="pf-card pf-contrib">
      <div class="pf-lbl">What each holding added <small>${esc(f.label)} — tap a strategy to switch</small></div>
      ${contrib.map(c => `<div class="pf-cbar"><span class="pf-cname">${esc(c.sym)}</span><span class="pf-ctrack"><i class="${c.v >= 0 ? 'up' : 'dn'}" style="width:${(50 * Math.abs(c.v) / cmax).toFixed(1)}%"></i></span><span class="pf-cval ${cls(c.v)}">${c.v >= 0 ? '+' : ''}${usd(c.v)}</span></div>`).join('')}
      ${[['Fees', f.fees], ['Funding', f.funding], ['Slippage', f.slippage]].filter(([, v]) => v).map(([l, v]) => `<div class="pf-cbar"><span class="pf-cname mk-dim">${l}</span><span class="pf-ctrack"><i class="${v > 0 ? 'dn' : 'up'}" style="width:${Math.min(50, 50 * Math.abs(v) / cmax).toFixed(1)}%"></i></span><span class="pf-cval ${v > 0 ? 'mk-dn' : 'mk-up'}">${v > 0 ? '-' : '+'}${usd(Math.abs(v))}</span></div>`).join('')}
    </div>` : ''}`

  // Hover: a crosshair and every line's value on that day.
  const box = $('pfEq'), tip = $('pfTip'), svg = box.querySelector('svg'), cross = svg.querySelector('.pf-cross')
  const at = (e) => {
    const rect = svg.getBoundingClientRect()
    const px = (e.clientX - rect.left) * (svg.viewBox.baseVal.width / rect.width)
    const i = Math.max(0, Math.min(L.days.length - 1, Math.round((px - eq.pad.l) / eq.iw * (L.days.length - 1))))
    const cx = eq.x(i)
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx)
    tip.hidden = false
    tip.innerHTML = `<b>${dLabel(L.days[i])}</b>` + all.slice().sort((a, b) => b.equity[i] - a.equity[i]).map(s => `<div><i style="background:${s.color}"></i>${esc(s.label)}<span>${usd(s.equity[i])}</span></div>`).join('')
    const left = (cx / svg.viewBox.baseVal.width) * rect.width
    tip.style.left = Math.min(Math.max(0, left + 14), rect.width - tip.offsetWidth - 4) + 'px'
    if (left + 14 + tip.offsetWidth > rect.width) tip.style.left = Math.max(0, left - tip.offsetWidth - 14) + 'px'
  }
  svg.querySelector('.pf-hit').addEventListener('pointermove', at)
  svg.querySelector('.pf-hit').addEventListener('pointerdown', at)
  svg.querySelector('.pf-hit').addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('x1', -10); cross.setAttribute('x2', -10) })
}

// ── wiring ───────────────────────────────────────────────────────────────────
let runT
function changed({ rerun = true } = {}) {
  // Edited: it is your draft now. A share link left in the address bar would put the shared
  // basket back over your changes on the next reload.
  if (/[#&]p=/.test(location.hash)) history.replaceState(null, '', location.pathname)
  saveDraft()
  renderBuilder()
  renderRunControls()
  if (rerun) { clearTimeout(runT); runT = setTimeout(run, 450) }
}

// The settings of one strategy, for the Trade sheet: the SAME fields and the same state as its
// card on the page, so changing one changes the other. 'dca' (allocation) or 'bot:rsi' (trading).
// Asked: "when i try to run it live it does not let me change the settings of the strategy".
const tradeSettings = {
  fields(sid) {
    if (String(sid).startsWith('bot:')) {
      const id = sid.slice(4)
      return botFields(id).map(f => ({ ...f, value: bp(id, f.key), isOff: !!(f.off && S.botParams?.[id]?.[f.off]) }))
    }
    // Buys has its own row on the sheet (a live run has no end date to spread over).
    return (ALLOC_FIELDS[sid] ?? []).filter(f => f.key !== 'dcaBuys').map(f => ({ ...f, value: ap(f.key) }))
  },
  set(sid, key, value, kind = 'value') {
    if (String(sid).startsWith('bot:')) {
      const id = sid.slice(4)
      S.botParams = { ...(S.botParams ?? {}), [id]: { ...(S.botParams?.[id] ?? {}) } }
      if (kind === 'off') S.botParams[id][key] = !!value
      else if (kind === 'select') S.botParams[id][key] = key === 'gridGeometric' ? value === '1' : value
      else { const v = Number(value); if (!Number.isFinite(v)) return; S.botParams[id][key] = v }
    } else {
      const fd = ALLOC_FIELD[key], v = Number(value)
      if (!fd || !Number.isFinite(v)) return
      S[key] = Math.min(fd.max ?? Infinity, Math.max(fd.min ?? -Infinity, v))
    }
    changed()
  },
}

// Trading it live: the portfolio on the page, with its allocation settings in the bot's units.
initTrade(() => ({
  settings: tradeSettings,
  iconOf: (c) => iconHtml(c, nameOf({ coin: c })),
  name: S.name, featuredId: S.featuredId, items: S.items, strats: S.strats, lev: S.lev, margin: S.margin === 'isolated' ? 'isolated' : 'cross',
  params: { monthDay: Number(ap('monthDay')), weekDay: Number(ap('weekDay')), band: Number(ap('band')) / 100, dcaEvery: Number(ap('dcaEvery')),
    dcaUpfront: Number(ap('dcaUpfront')) / 100, trendDays: Number(ap('trendDays')), trendBuffer: Number(ap('trendBuffer')) / 100,
    dcaMode: Number(ap('dcaMode')), dcaDrop: Number(ap('dcaDrop')) / 100, dcaBuys: Number(ap('dcaBuys')), volDays: Number(ap('volDays')), momDays: Number(ap('momDays')), momTop: Number(ap('momTop')), volTarget: Number(ap('volTarget')) / 100 },
  bots: S.bots, tf: S.tf, both: !!S.both, botParams: S.botParams ?? {},
  labels: { ...STRATEGY_LABEL, ...Object.fromEntries(BOT_STRATEGIES.map(([id, l]) => ['bot:' + id, l])) }, nameOf,
}))

// Runs start by themselves after a change; this runs now, and is the retry when prices stalled.
$('pfRunBtn').addEventListener('click', async () => {
  const b = $('pfRunBtn')
  clearTimeout(runT)
  b.disabled = true; b.textContent = 'Running…'
  try { await run() } finally { b.disabled = false; b.textContent = 'Run test' }
})
$('pfName').addEventListener('input', e => { S.name = e.target.value.slice(0, 40); saveDraft(); renderComp(); renderGallery() })
$('pfDesc').addEventListener('input', e => { S.desc = e.target.value.slice(0, 280); saveDraft(); renderComp(); renderGallery() })
$('pfWeighting').addEventListener('click', e => { const b = e.target.closest('button[data-w]'); if (!b) return; applyWeighting(b.dataset.w); changed() })
$('pfSectors').addEventListener('click', e => {
  if (wasDrag()) return                                 // the end of a drag is not a click
  const b = e.target.closest('button[data-sector]'); if (!b) return
  const k = b.dataset.sector
  const list = k === 'top' ? [...new Map(rows.slice().sort((a, b) => (b.vol24 ?? 0) - (a.vol24 ?? 0)).map(r => [r.sym, r])).values()].slice(0, 8) : sectorBasket(k)
  S.items = list.map(r => ({ coin: r.coin, sym: r.sym, kind: r.kind, w: 1, side: 'long' }))
  S.featuredId = null
  S.name = k === 'top' ? 'Top 8 by volume' : `${SECTOR_LABEL[k]} basket`
  // A starting description, saying what the basket is; yours to rewrite.
  S.desc = k === 'top' ? 'The 8 most traded markets on Hyperliquid today.' : `The 8 most traded ${SECTOR_LABEL[k]} markets on Hyperliquid today.`
  applyWeighting(S.weighting === 'custom' ? 'equal' : S.weighting)
  changed()
})
$('pfHoldings').addEventListener('input', e => {
  const k = e.target.dataset.w; if (k == null) return
  S.items[Number(k)].w = Math.max(0, Number(e.target.value) || 0)
  S.weighting = 'custom'
  saveDraft()
  // Update the shares in place: re-rendering the list would steal the focus from the box being typed in.
  $('pfHoldings').querySelectorAll('.pf-hold').forEach(row => { row.querySelector('.pf-w span').textContent = (share(S.items[Number(row.dataset.k)]) * 100).toFixed(1) + '%' })
  $('pfWeighting').querySelectorAll('button').forEach(b => b.classList.remove('is-on'))
  renderComp()
  clearTimeout(runT); runT = setTimeout(run, 700)
})
$('pfHoldings').addEventListener('change', e => { if (e.target.dataset.w != null) changed({ rerun: false }) })
$('pfHoldings').addEventListener('click', e => {
  const rm = e.target.closest('[data-rm]'), sd = e.target.closest('[data-side]')
  if (rm) { S.items.splice(Number(rm.dataset.rm), 1); if (S.weighting !== 'custom') applyWeighting(S.weighting); changed() }
  if (sd) { const i = S.items[Number(sd.dataset.side)]; i.side = i.side === 'short' ? 'long' : 'short'; changed() }
})

// Search: the most traded matches first.
const sug = $('pfSuggest')
let sugList = []
$('pfSearch').addEventListener('input', e => {
  const q = e.target.value.trim().toLowerCase()
  if (!q) { sug.hidden = true; return }
  // Ticker or display name, anywhere in it: "oil" finds BRENTOIL, WTIOIL (xyz:CL) and USOIL.
  // Exact names first, then names that start with it, then the rest; most traded first within each.
  const names = (r) => [r.sym, r.label ?? '', r.name ?? '', ...(r.keywords ?? [])].map(x => x.toLowerCase())
  const rank = (r) => { const n = names(r); return n.some(x => x === q) ? 0 : n.some(x => x.startsWith(q)) ? 1 : 2 }
  sugList = rows.filter(r => names(r).some(x => x.includes(q)) || r.coin.toLowerCase() === q)
    .sort((a, b) => rank(a) - rank(b) || (b.vol24 ?? 0) - (a.vol24 ?? 0)).slice(0, 8)
  sug.innerHTML = sugList.length ? sugList.map((r, k) => `<button data-sug="${k}" ${S.items.some(i => i.coin === r.coin) ? 'disabled' : ''}>${iconHtml(r.coin, r.sym)}<b>${esc(r.label ?? r.sym)}</b>${r.kind === 'hip3' ? `<i class="mk-b mk-b--hip3">${esc(r.dexLabel)}</i>` : r.kind === 'spot' ? '<i class="mk-b mk-b--spot">Spot</i>' : '<i class="mk-b">Perp</i>'}<small>${esc(r.category ?? '')}</small><span>${short$(r.vol24 ?? 0)} vol</span></button>`).join('')
    : `<div class="pf-empty">${marketsReady ? 'Nothing on Hyperliquid matches.' : 'Markets are still loading…'}</div>`
  sug.hidden = false
})
$('pfSearch').addEventListener('keydown', e => { if (e.key === 'Enter' && sugList[0]) { addAsset(sugList[0]); e.target.value = ''; sug.hidden = true } if (e.key === 'Escape') sug.hidden = true })
sug.addEventListener('click', e => { const b = e.target.closest('[data-sug]'); if (!b) return; addAsset(sugList[Number(b.dataset.sug)]); $('pfSearch').value = ''; sug.hidden = true; $('pfSearch').focus() })
document.addEventListener('click', e => { if (!e.target.closest('.pf-add')) sug.hidden = true })

// Saving and sharing.
const localSave = () => {
  const saved = store.get(SAVED_KEY, [])
  const name = (S.name || 'Portfolio').trim()
  const entry = { name, desc: (S.desc ?? '').trim(), items: S.items.map(i => ({ ...i })), at: Date.now() }
  const k = saved.findIndex(p => p.name === name)
  if (k >= 0) saved[k] = entry; else saved.unshift(entry)
  store.set(SAVED_KEY, saved.slice(0, 30))
}
$('pfSave').addEventListener('click', async () => {
  // A featured portfolio: the developer updates it for everyone; anyone else keeps a copy.
  if (S.featuredId && isDev()) {
    try {
      await featuredWrite('save', { portfolio: { id: S.featuredId, name: S.name, desc: S.desc, items: S.items } })
      flash($('pfSave'), 'Updated for everyone')
    } catch (e) { flash($('pfSave'), 'Not saved'); setNote(e.message) }
    renderBuilder(); return
  }
  localSave()
  const wasFeatured = !!S.featuredId
  S.featuredId = null; saveDraft()
  flash($('pfSave'), wasFeatured ? 'Saved to yours' : 'Saved')
  renderBuilder()
  loadGalleryPrices()
})
$('pfPublish').addEventListener('click', async () => {
  const b = $('pfPublish')
  b.disabled = true; b.textContent = 'Publishing…'
  try {
    const before = new Set((featured ?? []).map(p => p.id))
    const list = await featuredWrite('save', { portfolio: { name: S.name, desc: S.desc, items: S.items } })
    // From here on it is the featured one: Save becomes "Update featured".
    S.featuredId = list.find(p => !before.has(p.id))?.id ?? null
    saveDraft()
    setNote(`"${S.name}" is now featured for everyone.`)
  } catch (e) { setNote(e.message) }
  b.disabled = false; b.textContent = 'Publish'
  renderBuilder(); loadGalleryPrices()
})
$('pfComp').addEventListener('click', e => {
  const b = e.target.closest('[data-perf]'); if (!b) return
  S.perfTf = b.dataset.perf; saveDraft(); renderComp()
})
$('pfShare').addEventListener('click', async () => {
  const url = location.origin + '/portfolios#p=' + encodeShare()
  history.replaceState(null, '', '#p=' + encodeShare())
  try { await navigator.clipboard.writeText(url); flash($('pfShare'), 'Link copied') } catch { flash($('pfShare'), 'Link in the address bar') }
})
$('pfNew').addEventListener('click', () => { S.items = []; S.name = 'My portfolio'; S.desc = ''; S.weighting = 'equal'; S.featuredId = null; history.replaceState(null, '', location.pathname); changed() })

const openPortfolio = (p, featuredId = null) => {
  S.name = p.name; S.desc = p.desc ?? ''; S.items = p.items.map(i => ({ ...i })); S.weighting = 'custom'; S.featuredId = featuredId
  changed()
  $('pfBuilderSec').scrollIntoView({ behavior: 'smooth', block: 'start' })
}
const armDelete = (ref) => {
  if (delArmed === ref) return true
  delArmed = ref; clearTimeout(delT); delT = setTimeout(() => { delArmed = null; renderGallery() }, 3000); renderGallery()
  return false
}
async function galleryClick(e) {
  const saved = store.get(SAVED_KEY, [])
  if (e.target.closest('[data-featured-retry]')) { featuredState = 'loading'; renderGallery(); loadFeatured(); return }
  if (e.target.closest('[data-dev-in]')) { devSignIn(); return }
  if (e.target.closest('[data-dev-out]')) { try { localStorage.removeItem('hliq_dev') } catch {} ; renderBuilder(); return }
  const del = e.target.closest('[data-del]')
  if (del) {
    // Two taps: the first arms it, the second acts. A card is easy to brush past.
    const ref = del.dataset.del
    if (!armDelete(ref)) return
    delArmed = null
    if (ref.startsWith('f:')) {
      try { await featuredWrite('delete', { id: ref.slice(2) }); if (S.featuredId === ref.slice(2)) S.featuredId = null } catch (err) { setNote(err.message) }
      renderBuilder(); return
    }
    saved.splice(Number(ref.slice(2)), 1); store.set(SAVED_KEY, saved); renderGallery()
    return
  }
  const pub = e.target.closest('[data-pub]')
  if (pub) {
    const p = saved[Number(pub.dataset.pub.slice(2))]
    if (!p) return
    pub.disabled = true; pub.textContent = 'Publishing…'
    try { await featuredWrite('save', { portfolio: { name: p.name, desc: p.desc, items: p.items } }); setNote(`"${p.name}" is now featured for everyone.`) }
    catch (err) { setNote(err.message) }
    renderBuilder(); loadGalleryPrices(); return
  }
  if (e.target.closest('[data-new]')) { $('pfNew').click(); $('pfBuilderSec').scrollIntoView({ behavior: 'smooth', block: 'start' }); $('pfName').select(); return }
  const card = e.target.closest('[data-load]')
  if (!card) return
  const ref = card.dataset.load
  if (ref.startsWith('f:')) { const p = (featured ?? []).find(x => x.id === ref.slice(2)); if (p) openPortfolio(p, p.id) }
  else { const p = saved[Number(ref.slice(2))]; if (p) openPortfolio(p) }
}
/**
 * Phone: the gallery is a grid of small cards, and pressing one zooms it.
 *
 * Asked: "in mobile make the portfolio cards smaller so that the user can see at glance a few
 * portfolios like lets say 9, when pressing one it should zoom the cards to make it more readable,
 * with an x exit button". Below 760px the cards are three to a row with the essentials (CSS:
 * .pf-gal on a phone). A tap opens that same card full size over the page — description, details,
 * delete and publish included — with × to close and Open in builder to do what a tap used to.
 * Everything inside goes through galleryClick, so it behaves exactly as the card always did.
 */
const PHONE = () => window.matchMedia('(max-width: 760px)').matches
let zoomRef = null
function zoomClose() {
  document.getElementById('pfZoom')?.remove()
  document.removeEventListener('keydown', zoomKey)
  zoomRef = null
}
function zoomKey(e) { if (e.key === 'Escape') zoomClose() }
const zoomSrc = (ref) => [...document.querySelectorAll('#pfGallery [data-load], #pfFeatured [data-load]')].find(c => c.dataset.load === ref)
function zoomOpen(ref) {
  const src = zoomSrc(ref)
  if (!src) return
  zoomClose()
  zoomRef = ref
  const ov = document.createElement('div')
  ov.id = 'pfZoom'
  ov.className = 'pf-zoom'
  ov.setAttribute('role', 'dialog')
  ov.innerHTML = `<div class="pf-zoom-box">
      <button type="button" class="pf-zoom-x" aria-label="Close">×</button>
      <div class="pf-zoom-card"></div>
      <button type="button" class="pf-btn pf-zoom-open">Open in builder</button>
    </div>`
  ov.querySelector('.pf-zoom-card').appendChild(src.cloneNode(true))
  ov.addEventListener('click', async (e) => {
    if (e.target === ov || e.target.closest('.pf-zoom-x')) return zoomClose()
    const card = ov.querySelector('[data-load]')
    // The open button and the card body both open it; delete and publish act on it in place.
    const opening = e.target.closest('.pf-zoom-open') || (!e.target.closest('[data-del], [data-pub]') && e.target.closest('[data-load]'))
    if (opening) {
      zoomClose()
      await galleryClick({ target: card })
      document.getElementById('pfBuilderSec')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
    const name = card.querySelector('.pf-gc-name b')?.textContent
    await galleryClick(e)
    // A first tap on delete arms it ("Delete?"); the gallery redrew, so show the redrawn card.
    // Gone closes — and "gone" is checked by NAME: a saved portfolio's ref is its position, so
    // after a delete the same ref is the NEXT portfolio, which the zoom would quietly show.
    const again = zoomSrc(ref)
    if (!again || again.querySelector('.pf-gc-name b')?.textContent !== name) return zoomClose()
    ov.querySelector('.pf-zoom-card').replaceChildren(again.cloneNode(true))
  })
  document.addEventListener('keydown', zoomKey)
  document.body.appendChild(ov)
}
function galleryTap(e) {
  // A phone tap on a card in the grid zooms it; buttons and everything else behave as before.
  if (PHONE() && !e.target.closest('[data-del], [data-pub], [data-new], [data-featured-retry], [data-dev-in], [data-dev-out]')) {
    const card = e.target.closest('#pfGallery [data-load], #pfFeatured [data-load]')
    if (card) { zoomOpen(card.dataset.load); return }
  }
  return galleryClick(e)
}

for (const id of ['pfGallery', 'pfFeatured', 'pfDevNote']) {
  $(id).addEventListener('click', galleryTap)
  $(id).addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-load]')) { e.preventDefault(); e.target.click() } })
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-hide]'); if (!b) return
  const k = b.dataset.hide
  galHidden = { ...galHidden, [k]: !galHidden[k] }
  store.set(HIDE_KEY, galHidden)
  renderGallery(); loadGalleryPrices()
})
$('pfGalSort').addEventListener('change', e => { galSort = e.target.value; store.set(SORT_KEY, galSort); renderGallery() })
$('pfGalTf').addEventListener('click', e => {
  const b = e.target.closest('button[data-g]'); if (!b) return
  galTf = b.dataset.g; store.set(GAL_TF_KEY, galTf)
  renderGallery(); loadGalleryPrices()
})

// The app's dev mode, entered here too: the PIN is checked by the server before it is kept.
async function devSignIn() {
  const pin = (window.prompt('Developer PIN') ?? '').trim()
  if (!pin) return
  try {
    const r = await fetch('/api/leaderboard/verify-pin', { method: 'POST', headers: { 'x-lb-pin': pin } })
    if (!r.ok) { setNote(r.status === 403 ? 'That PIN was not accepted.' : 'Could not check the PIN right now.'); return }
    localStorage.setItem('hliq_lb_pin', pin); localStorage.setItem('hliq_dev', '1')
    setNote('Developer mode on.')
  } catch { setNote('Could not check the PIN right now.') }
  renderBuilder()
}
// One line under the builder's name for what Save will do, and for anything that went wrong.
let noteMsg = '', noteT
function setNote(msg) { noteMsg = msg; clearTimeout(noteT); noteT = setTimeout(() => { noteMsg = ''; renderMode() }, 6000); renderMode() }
function renderMode() {
  const el = $('pfMode')
  if (!el) return
  const dev = isDev()
  $('pfSave').textContent = S.featuredId ? (dev ? 'Update featured' : 'Save a copy') : 'Save'
  // Publish what is in the builder — for the developer, and only when it is not featured already
  // (then Save is "Update featured").
  $('pfPublish').hidden = !(dev && !S.featuredId)
  const base = S.featuredId
    ? (dev ? 'Featured portfolio. <b>Update featured</b> publishes your changes to everyone.'
           : 'Featured portfolio. Change anything and test it: nothing here changes it for anyone else. <b>Save a copy</b> keeps your version on this device.')
    : ''
  el.innerHTML = [base, noteMsg ? esc(noteMsg) : ''].filter(Boolean).join(' · ')
  el.hidden = !el.innerHTML
}

function flash(btn, text) { const t0 = btn.textContent; btn.textContent = text; btn.disabled = true; setTimeout(() => { btn.textContent = t0; btn.disabled = false }, 1400) }

// Run settings.
$('pfPeriod').addEventListener('click', e => { const b = e.target.closest('button[data-p]'); if (!b) return; S.period = b.dataset.p; S.from = S.to = null; changed() })
$('pfFrom').addEventListener('change', e => { if (e.target.value) { S.from = e.target.value; S.to = $('pfTo').value || null; changed() } })
$('pfTo').addEventListener('change', e => { if (e.target.value) { S.from = $('pfFrom').value; S.to = e.target.value; changed() } })
$('pfLev').addEventListener('click', e => { const b = e.target.closest('button[data-l]'); if (!b) return; S.lev = b.dataset.l === 'max' ? 'max' : Number(b.dataset.l); changed() })
// Any leverage Hyperliquid offers (1–50); each market is still capped at its own maximum.
$('pfLevIn').addEventListener('change', e => { const v = Math.round(Number(e.target.value)); if (v >= 1) { S.lev = Math.min(50, v); changed() } })
$('pfMargin').addEventListener('click', e => { const b = e.target.closest('button[data-m]'); if (!b) return; S.margin = b.dataset.m; changed() })
$('pfAllocCards').addEventListener('change', e => {
  const t = e.target
  const [, key] = (t.dataset.bp ?? t.dataset.bpsel ?? '').split('|')
  const fd = ALLOC_FIELD[key]
  if (!fd) return
  const v = Number(t.value)
  if (!Number.isFinite(v)) return
  S[key] = Math.min(fd.max ?? Infinity, Math.max(fd.min ?? -Infinity, v))
  changed()
})
$('pfBotCards').addEventListener('change', e => {
  const t = e.target
  const [id, key] = (t.dataset.bp ?? t.dataset.bpoff ?? t.dataset.bpsel ?? '').split('|')
  if (!id || !key) return
  S.botParams = { ...(S.botParams ?? {}), [id]: { ...(S.botParams?.[id] ?? {}) } }
  if (t.dataset.bpoff) S.botParams[id][key] = t.checked
  else if (t.dataset.bpsel) S.botParams[id][key] = key === 'gridGeometric' ? t.value === '1' : t.value
  else { const v = Number(t.value); if (Number.isFinite(v)) S.botParams[id][key] = v }
  changed()
})
const onFlip = e => {
  const b = e.target.closest('[data-flip]')
  if (!b) return
  const id = b.dataset.flip
  flipped.has(id) ? flipped.delete(id) : flipped.add(id)
  const card = b.closest('.pf-botcard'), on = flipped.has(id)
  card.classList.toggle('is-flipped', on)
  card.querySelector('.pf-botcard-front').inert = on
  card.querySelector('.pf-botcard-back').inert = !on
  card.querySelector(on ? '.pf-botcard-back .pf-flip' : '.pf-botcard-front .pf-flip')?.focus({ preventScroll: true })
}
$('pfBotCards').addEventListener('click', onFlip)
$('pfAllocCards').addEventListener('click', onFlip)
$('pfAllocToggle').addEventListener('click', () => {
  allocCardsOpen = !allocCardsOpen
  try { localStorage.setItem(ALLOCCARDS_KEY, allocCardsOpen ? '1' : '0') } catch {}
  renderAllocCards()
})
$('pfBotToggle').addEventListener('click', () => {
  botCardsOpen = !botCardsOpen
  try { localStorage.setItem(BOTCARDS_KEY, botCardsOpen ? '1' : '0') } catch {}
  renderBotCards()
})
const num = (id, key, min, max) => $(id).addEventListener('change', e => { const v = Number(e.target.value); if (Number.isFinite(v)) { S[key] = Math.min(max, Math.max(min, v)); changed() } })
num('pfCapital', 'capital', 100, 1e9); num('pfFee', 'fee', 0, 1); 

$('pfTf').addEventListener('change', e => { S.tf = e.target.value; changed() })
$('pfBench').addEventListener('change', e => { S.bench = e.target.checked; changed() })
$('pfWait').addEventListener('change', e => { S.listingWait = e.target.checked; changed() })
$('pfCosts').addEventListener('change', e => { S.costs = e.target.checked; changed() })
// Price data is one setting for the whole page: every card, the test, the asset rows.
$('pfSrc').addEventListener('click', e => {
  const b = e.target.closest('button[data-src]'); if (!b || b.dataset.src === srcMode()) return
  S.source = b.dataset.src
  galPerf = {}; galPerfSrc = null
  changed()
  loadFeatured()            // the server's cards for this mode, then whatever is left to work out
})
$('pfBoth').addEventListener('change', e => { S.both = e.target.checked; changed() })
$('pfStrats').addEventListener('click', e => { const b = e.target.closest('[data-strat]'); if (!b) return; const id = b.dataset.strat; S.strats = S.strats.includes(id) ? S.strats.filter(x => x !== id) : [...S.strats, id]; changed() })
$('pfBots').addEventListener('click', e => { const b = e.target.closest('[data-bot]'); if (!b) return; const id = b.dataset.bot; S.bots = S.bots.includes(id) ? S.bots.filter(x => x !== id) : [...S.bots, id]; changed() })
$('pfResults').addEventListener('click', e => {
  const th = e.target.closest('th[data-rsort]')
  if (th) {
    // The same column again flips it; a new one starts best-first (or A–Z for the name).
    // (Highest first: the smallest drawdown is the highest of those negative numbers.)
    const k = th.dataset.rsort
    resSort = resSort.key === k ? { key: k, asc: !resSort.asc } : { key: k, asc: k === 'label' }
    renderResults(); return
  }
  const b = e.target.closest('[data-focus]'); if (!b) return; focus = b.dataset.focus; renderResults()
})
let rw = 0
window.addEventListener('resize', () => { if (innerWidth !== rw) { rw = innerWidth; clearTimeout(runT); runT = setTimeout(renderResults, 150) } })

// Nav (same behaviour as the landing)
const nav = $('lnNav'), burger = $('lnBurger')
burger?.addEventListener('click', () => burger.setAttribute('aria-expanded', String(nav.classList.toggle('is-open'))))
for (const a of document.querySelectorAll('[data-launch]')) a.addEventListener('click', () => { try { localStorage.setItem('hliq_app_entered', '1') } catch {} })

// ── go ───────────────────────────────────────────────────────────────────────
renderBuilder()
renderRunControls()
run()
loadFeatured()
loadMeta()
loadMarkets().catch(() => setStatus('Hyperliquid did not answer — reload to try again')).finally(() => marketsDone())
window.__pf = { get state() { return S }, get last() { return last } }     // tests/portfolio-browser.mjs

// "What do these do?" under each strategy section.
for (const [btn, el, kind] of [['pfAllocGuideBtn', 'pfAllocGuide', 'alloc'], ['pfBotGuideBtn', 'pfBotGuide', 'bot']]) {
  $(btn)?.addEventListener('click', () => { const g = $(el); g.hidden = !g.hidden; renderGuide(kind) })
}
