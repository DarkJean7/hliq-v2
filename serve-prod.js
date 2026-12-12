#!/usr/bin/env node
// Production static server with API proxy.
// Serves dist/ with long-lived cache headers for hashed assets,
// and forwards /api/* to the strategy server on port 3001.

import { createServer, request as httpRequest } from 'node:http'
import { createReadStream, statSync, existsSync, writeFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, openSync, closeSync } from 'node:fs'
import { join, extname, dirname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { coinGeckoUpgrade } from './src/iconpick.js'
import { EXT_MARKETS, extYahoo, extChartUrl, parseChart, EXT_TF, extChartUrlTf, parseSeries } from './src/extmarkets.js'
import { SEC_CONCEPTS, SEC_TICKERS_URL, secConceptUrl, companyRevenue } from './src/secrev.js'
import { llamaSummaryUrl, sumDaily } from './src/llama.js'
import { cleanPortfolio, upsertFeatured } from './src/pfshared.js'
import { createPaperHost, loadMarket, marketFor, ownerOf } from './src/paperhost.js'
import { createPaperViews } from './src/paperview.js'
import { hlMetricsAll, paperMetricsAll } from './src/lbseries.js'
import { dailyFunding, mergeDaily, fundingInfo, FUND_DAYS } from './src/pffunding.js'
import { isAllowedYahoo, yahooUrl, cgChartUrl, parseYahooDaily, parseCgChart, toUsd, FX_PER_USD, needsUsd, planFor, closesFor, wantsCg } from './src/pfsources.js'
import { coinsOf, coinFile, stalest, buildPerf, HIST_FROM as PFC_FROM } from './src/pfgallery.js'
import { buildRevenue, verifyRevenue, cgForHyperliquid, cgMarketsUrl, CG_PAGES, LLAMA_FEES_URL, LLAMA_LITE_URL, LLAMA_FEESPAID_URL } from './src/llama.js'
import { buildDexes, buildCexes, LLAMA_DEXVOL_URL, CEX_CIK, secFactsUrl, sharesFromFacts } from './src/exchanges.js'
import { refreshMacro, buildMacro, macroHasData, MACRO_UA } from './src/macro.js'
import { KNOWN, knownRow } from './src/lbknown.js'
import { BTC_KNOWN } from './src/btcknown.js'
import { snapOf, addSnap, hlFlows, byCoin, btcFlows, WINDOWS as FLOW_WINDOWS } from './src/flowcalc.js'
import { emptyLog, cleanSubmission, addEntry, dueEntries, gradeDue, recordOf, compact, hasEntry, callAt, OL_HOURS } from './src/outlooklog.js'
import { createOracleLogger } from './src/oraclelogger.js'
import { rowsOf, addSample, seriesFor, OI_EVERY_MS } from './src/oipulse.js'
import { createAgentRunner, latestReadings } from './src/agentrunner.js'
import { paperBoard, isAgentName } from './src/paperboard.js'
import { fetchQuotes, normAnyAddr, normTokenAddr, pickDeepest, normNet, quoteKey, dsFindUrl, pickNetwork, MAX_PER_REQUEST as OFFEX_MAX } from './src/offex.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DIST      = join(__dirname, 'dist')
const PORT        = 5175
// Where the three servers listen: loopback, behind nginx. HLIQ_LISTEN_HOST overrides it (a dev box
// reaching it from another machine); production never sets it.
const LISTEN_HOST = process.env.HLIQ_LISTEN_HOST || '127.0.0.1'
const API_PORT    = 3002
const NOTIFY_PORT = 3001

// TradingView symbol search (see the /tvsearch route). query|exchange → { at, body }.
const tvSearchCache = new Map()
const TV_SEARCH_TTL = 10 * 60_000

// External market quotes (see the /extquote route). TradingView symbol -> { at, q }.
const extQuoteCache = new Map()
// Off-exchange token prices, by lower-cased contract address → { at, t } where t is the parsed
// quote, or null for "GeckoTerminal does not know this token" (remembered too, so an unknown
// address is not re-asked on every poll).
const offexCache = new Map()
const OFFEX_TTL = 60_000
// addr -> { at, net } — which network an address trades on. Changes rarely; asked once per paste.
const offexFindCache = new Map()
const OFFEX_FIND_TTL = 10 * 60_000

// ── /markets-meta: revenue and fees by token (DefiLlama) + market caps (CoinGecko) ───────
// src/llama.js has the rules. DefiLlama: three feeds, ~15 MB, boiled down to a few KB and
// held for half an hour. CoinGecko: its top 2,000 coins, which say which coin a ticker MEANS
// (so Strike's revenue is not shown on Starknet's STRK) and give perps a market cap. Its free
// API throttles hard (429 after five quick pages), so the pages are fetched slowly, every six
// hours, and kept on disk, shared by every worker and surviving a restart.
// A stale copy is served while a fresh one is fetched; a failed refresh keeps the last good.
// Revenue is NOT served until CoinGecko has loaded once: unverified, it would put the wrong
// project's revenue back on a ticker.
const LLAMA_TTL = 30 * 60_000
const CG_TTL    = 6 * 60 * 60_000
const CG_FILE   = join(__dirname, 'data', 'cgtop.json')
let llamaData = null           // { at, bySym }
let llamaInflight = null
let cgData = null              // { at, top }
let cgInflight = null
let metaBody = null            // { key, body } — composed once per data change
// pm2 runs several workers. ONE fetches (CG_LOCK); the rest read what it wrote. Two fetching
// at once each tripped CoinGecko's limit for the other, and a worker that had started its own
// slow fetch kept answering 503 long after the file it needed was on disk.
const CG_LOCK = CG_FILE + '.lock'
const CG_LOCK_TTL = 15 * 60_000
function cgFromDisk() {
  try {
    const d = JSON.parse(readFileSync(CG_FILE, 'utf8'))
    if (d?.top && d.at && (!cgData || d.at > cgData.at)) cgData = d
  } catch {}
  return !!cgData
}
cgFromDisk()
function llamaRefresh() {
  if (llamaInflight) return llamaInflight
  const get = (u) => fetch(u, { signal: AbortSignal.timeout(45_000) }).then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
  llamaInflight = Promise.all([get(LLAMA_FEES_URL), get(LLAMA_LITE_URL), get(LLAMA_FEESPAID_URL).catch(() => null), get(LLAMA_DEXVOL_URL).catch(() => null)])
    .then(([rev, lite, paid, vol]) => { llamaData = { at: Date.now(), bySym: buildRevenue(rev, lite, paid).bySym, dexes: buildDexes(rev, paid, lite, vol) }; exBody = null })
    .catch(e => console.warn('[markets-meta] DefiLlama refresh failed:', e.message))
    .finally(() => { llamaInflight = null })
  return llamaInflight
}
// /markets-exchanges (src/exchanges.js): DEX revenue from the feeds above, CEX holdings from
// DefiLlama's /cexs on the same half-hour clock. A failed CEX read keeps the last good one.
let cexData = null, cexInflight = null, exBody = null
// Shares behind Coinbase's and Robinhood's market cap. They change once a quarter, so a day is plenty;
// a failed read keeps the last good count, and with none the cell falls back to unknown.
let cexShares = null, cexSharesAt = 0
async function cexSharesRefresh() {
  if (Date.now() - cexSharesAt < 24 * 3600e3) return
  cexSharesAt = Date.now()
  const out = { ...(cexShares ?? {}) }
  for (const [tk, cik] of Object.entries(CEX_CIK)) {
    try {
      const r = await fetch(secFactsUrl(cik), { headers: { 'User-Agent': SEC_UA }, signal: AbortSignal.timeout(30_000) })
      const v = r.ok ? sharesFromFacts(await r.json()) : null
      if (v) out[tk] = v
    } catch {}
    await new Promise(r => setTimeout(r, 170))
  }
  cexShares = out; exBody = null
}
function cexRefresh() {
  cexSharesRefresh().catch(() => {})
  if (cexInflight) return cexInflight
  cexInflight = fetch('https://api.llama.fi/cexs', { signal: AbortSignal.timeout(45_000) })
    .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then(j => { const rows = buildCexes(j); if (rows.length) { cexData = { at: Date.now(), rows }; exBody = null } })
    .catch(e => console.warn('[markets-exchanges] DefiLlama CEX refresh failed:', e.message))
    .finally(() => { cexInflight = null })
  return cexInflight
}
// /macro-data (src/macro.js): economic reports, rates, sentiment and release dates. One worker fetches
// (lock) and all read the file, so a restart does not start from nothing and four workers do not each
// ask FRED for twenty series. Refreshed only when someone is looking.
const MACRO_FILE = join(__dirname, 'data', 'macro.json')
const MACRO_LOCK = MACRO_FILE + '.lock'
const MACRO_TTL = 10 * 60_000
let macroRaw = null, macroInflight = null, macroBody = null
function macroFromDisk() {
  try { const d = JSON.parse(readFileSync(MACRO_FILE, 'utf8')); if (d?.at && (!macroRaw || d.at > macroRaw.at)) { macroRaw = d; macroBody = null } } catch {}
}
macroFromDisk()
function macroRefresh() {
  if (macroInflight) return macroInflight
  macroInflight = (async () => {
    macroFromDisk()
    if (macroRaw && Date.now() - macroRaw.at < MACRO_TTL) return
    try { if (Date.now() - statSync(MACRO_LOCK).mtimeMs < 3 * 60_000) return } catch {}
    try { mkdirSync(dirname(MACRO_FILE), { recursive: true }); writeFileSync(MACRO_LOCK, String(process.pid)) } catch {}
    const getText = (u) => fetch(u, { headers: { 'User-Agent': MACRO_UA }, signal: AbortSignal.timeout(25_000) }).then(r => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    const raw = await refreshMacro(macroRaw, getText)
    macroRaw = raw; macroBody = null
    try { writeAtomic(MACRO_FILE, JSON.stringify(raw)) } catch {}
  })().finally(() => { macroInflight = null; try { if (readFileSync(MACRO_LOCK, 'utf8') === String(process.pid)) unlinkSync(MACRO_LOCK) } catch {} }).catch(e => console.warn('[macro-data] refresh failed:', e.message)).finally(() => { macroInflight = null })
  return macroInflight
}
// /lb-known (src/lbknown.js): the leaderboard's Popular board -- a curated list of publicly known
// accounts, each row LIVE from Hyperliquid (portfolio + clearinghouseState), in the Real board's
// row shape. It spends from this box's /info budget, which the bots share, so: one worker fetches
// (lock) and every worker reads the file; only while someone is looking; at most every three
// minutes; one request at a time, 1.5s apart (~22 weight per account, ~13 weight/s at peak, under
// the ~20/s refill). A 429 stops the round and keeps what it had. An account that fails keeps
// its previous row rather than dropping off the board.
const POP_FILE = join(__dirname, 'data', 'lb-known.json')
const POP_LOCK = POP_FILE + '.lock'
const POP_TTL = 3 * 60_000
const POP_GAP = 1500
let popData = null, popInflight = null, popBody = null
function popFromDisk() {
  try { const d = JSON.parse(readFileSync(POP_FILE, 'utf8')); if (d?.at && d.rows && (!popData || d.at > popData.at)) { popData = d; popBody = null } } catch {}
}
popFromDisk()
async function popInfo(body) {
  const r = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
  if (r.status === 429) { const e = new Error('rate limited'); e.rateLimited = true; throw e }
  if (!r.ok) throw new Error('HTTP ' + r.status)
  return r.json()
}
function popRefresh() {
  // Cleared in the finally below. Without that this guard holds a SETTLED promise for the life
  // of the process and every later call returns early: the round ran once at boot and never
  // again, so the Popular board -- its rows, not only its chart -- froze at whatever it was when
  // the server last restarted, and POP_TTL was dead code. Found as a Popular round 53 minutes old
  // against a 3-minute TTL, which is simply how long that container had been up.
  if (popInflight) return popInflight
  popInflight = (async () => {
    popFromDisk()
    if (popData && Date.now() - popData.at < POP_TTL) return
    try { if (Date.now() - statSync(POP_LOCK).mtimeMs < 3 * 60_000) return } catch {}
    try { mkdirSync(dirname(POP_FILE), { recursive: true }); writeFileSync(POP_LOCK, String(process.pid)) } catch {}
    const prev = popData?.rows ?? {}, prevSeries = popData?.series ?? {}
    const rows = {}, series = {}
    let first = true
    for (const { addr } of KNOWN) {
      try {
        if (!first) await new Promise(r => setTimeout(r, POP_GAP))
        const portfolio = await popInfo({ type: 'portfolio', user: addr })
        await new Promise(r => setTimeout(r, POP_GAP))
        const cs = await popInfo({ type: 'clearinghouseState', user: addr })
        rows[addr] = knownRow(addr, portfolio, cs) ?? prev[addr] ?? null
        series[addr] = hlMetricsAll(portfolio)
      } catch (e) {
        rows[addr] = prev[addr] ?? null
        if (prevSeries[addr]) series[addr] = prevSeries[addr]
        if (e.rateLimited) { for (const k of KNOWN) if (!(k.addr in rows)) rows[k.addr] = prev[k.addr] ?? null; break }
      }
      first = false
    }
    if (!Object.values(rows).some(Boolean)) throw new Error('no account answered')
    for (const k of KNOWN) if (!series[k.addr] && prevSeries[k.addr]) series[k.addr] = prevSeries[k.addr]
    popData = { at: Date.now(), rows, series }; popBody = null
    try { writeAtomic(POP_FILE, JSON.stringify(popData)) } catch {}
  })().finally(() => { popInflight = null; try { if (readFileSync(POP_LOCK, 'utf8') === String(process.pid)) unlinkSync(POP_LOCK) } catch {} }).catch(e => console.warn('[lb-known] refresh failed:', e.message)).finally(() => { popInflight = null })
  return popInflight
}
// ── Whale Flows (Research → src/flowsview.js; maths in src/flowcalc.js) ─────────────────────
// What known entities MOVED -- net flow, never "sold" (see flowcalc.js for why).
// Hyperliquid: one clearinghouseState (weight 2) per Popular-board account (src/lbknown.js), 1.5 s
// apart, every 15 minutes -- about 18 weight a round -- kept as eight days of position snapshots;
// the flow is the change in position. On a TIMER, not on demand like the Popular round: a 24-hour
// flow needs a snapshot from 24 hours ago, which nobody asks for in advance.
// On-chain BTC (src/btcknown.js): every 30 minutes from mempool.space -- not Hyperliquid's budget --
// each address and its newest confirmed transactions, a page (25) at a time, 1 s apart, until past
// seven days or FLOWS_BTC_PAGES; a window the walk did not reach is reported partial.
// One worker fetches (lock file), every worker reads the file. A 429 stops that half's round.
const FLOWS_FILE = join(__dirname, 'data', 'whale-flows.json')
const FLOWS_LOCK = FLOWS_FILE + '.lock'
const FLOWS_HL_EVERY = 15 * 60_000, FLOWS_BTC_EVERY = 30 * 60_000, FLOWS_BTC_PAGES = 8
let flowsData = null, flowsInflight = null, flowsBody = null, flowsMtime = 0
const flowsSleep = (ms) => new Promise(r => setTimeout(r, ms))
function flowsFromDisk() {
  try {
    const m = statSync(FLOWS_FILE).mtimeMs
    if (m === flowsMtime && flowsData) return
    const d = JSON.parse(readFileSync(FLOWS_FILE, 'utf8'))
    flowsMtime = m
    if (d && (!flowsData || (d.savedAt ?? 0) >= (flowsData.savedAt ?? 0))) { flowsData = d; flowsBody = null }
  } catch {}
}
async function mempoolJson(path) {
  const r = await fetch('https://mempool.space/api' + path, { signal: AbortSignal.timeout(15_000) })
  if (r.status === 429) { const e = new Error('rate limited'); e.rateLimited = true; throw e }
  if (!r.ok) throw new Error('HTTP ' + r.status)
  return r.json()
}
function flowsRefresh() {
  // Cleared in the first finally, like popRefresh's (tests/suites/inflight.test.mjs).
  if (flowsInflight) return flowsInflight
  flowsInflight = (async () => {
    flowsFromDisk()
    const d = flowsData ? structuredClone(flowsData) : { hl: { at: 0, snaps: {}, failed: [] }, btc: { at: 0, rows: {}, px: null } }
    const dueHl = Date.now() - (d.hl?.at ?? 0) >= FLOWS_HL_EVERY - 30_000
    const dueBtc = Date.now() - (d.btc?.at ?? 0) >= FLOWS_BTC_EVERY - 30_000
    if (!dueHl && !dueBtc) return
    try { if (Date.now() - statSync(FLOWS_LOCK).mtimeMs < 5 * 60_000) return } catch {}
    try { mkdirSync(dirname(FLOWS_FILE), { recursive: true }); writeFileSync(FLOWS_LOCK, String(process.pid)) } catch {}
    if (dueHl) {
      const snaps = { ...(d.hl?.snaps ?? {}) }, failed = []
      let i = 0
      for (const { addr } of KNOWN) {
        try {
          if (i++) await flowsSleep(POP_GAP)
          const cs = await popInfo({ type: 'clearinghouseState', user: addr })
          const t = Date.now()
          snaps[addr] = addSnap(snaps[addr], t, snapOf(cs), t)
        } catch (e) {
          failed.push(addr)
          if (e.rateLimited) { for (const k of KNOWN.slice(i)) failed.push(k.addr); break }
        }
      }
      d.hl = { at: Date.now(), snaps, failed }
    }
    if (dueBtc) {
      const rows = { ...(d.btc?.rows ?? {}) }
      let px = d.btc?.px ?? null
      try { px = parseFloat((await popInfo({ type: 'allMids' })).BTC) || px } catch {}
      for (const k of BTC_KNOWN) {
        try {
          const a = await mempoolJson('/address/' + k.addr)
          const bal = ((a.chain_stats?.funded_txo_sum ?? 0) - (a.chain_stats?.spent_txo_sum ?? 0)) / 1e8
          const txs = []
          let complete = false, last = null
          for (let p = 0; p < FLOWS_BTC_PAGES; p++) {
            await flowsSleep(1000)
            const page = await mempoolJson('/address/' + k.addr + '/txs/chain' + (last ? '/' + last : ''))
            txs.push(...page)
            const oldest = page.at(-1)
            // Fewer than a page: the start of its history. Or past the longest window: enough.
            if (page.length < 25 || !oldest || oldest.status?.block_time * 1000 < Date.now() - FLOW_WINDOWS['7d']) { complete = true; break }
            last = oldest.txid
          }
          rows[k.addr] = { at: Date.now(), bal, flows: btcFlows(txs, k.addr, Date.now(), complete), complete }
        } catch (e) {
          // Keep what it had, marked stale: not dropped, and not shown as current.
          if (rows[k.addr]) rows[k.addr] = { ...rows[k.addr], stale: true }
          if (e.rateLimited) break
        }
        await flowsSleep(1000)
      }
      d.btc = { at: Date.now(), rows, px }
    }
    d.savedAt = Date.now()
    flowsData = d; flowsBody = null
    try { writeAtomic(FLOWS_FILE, JSON.stringify(d)) } catch {}
  })().finally(() => { flowsInflight = null; try { if (readFileSync(FLOWS_LOCK, 'utf8') === String(process.pid)) unlinkSync(FLOWS_LOCK) } catch {} }).catch(e => console.warn('[whale-flows] refresh failed:', e.message)).finally(() => { flowsInflight = null })
  return flowsInflight
}
/** What /whale-flows sends: flows computed now from the snapshots, the sources with each row. */
function flowsPayload(d) {
  const now = Date.now()
  const failed = new Set(d.hl?.failed ?? [])
  const hl = KNOWN.map(k => {
    const snaps = d.hl?.snaps?.[k.addr] ?? []
    return { addr: k.addr, name: k.name, tag: k.tag, src: k.src, url: k.url, flows: hlFlows(snaps, now),
      since: snaps[0]?.[0] ?? null, stale: failed.has(k.addr) }
  })
  const btc = BTC_KNOWN.map(k => ({ ...k, ...(d.btc?.rows?.[k.addr] ?? { flows: null }) }))
  return { at: d.savedAt ?? null, hlAt: d.hl?.at || null, btcAt: d.btc?.at || null, hl, coins: byCoin(hl), btc, btcPx: d.btc?.px ?? null }
}
setTimeout(() => { flowsRefresh() }, 20_000).unref?.()
setInterval(() => { flowsRefresh() }, 5 * 60_000).unref?.()

// ── Open interest per market, over time (src/oipulse.js; read by src/tradesuggest.js) ─────────
// Hyperliquid has no OI history, and the Trade tab's suggestion needs to know whether positions
// are opening or closing into a move. One metaAndAssetCtxs for the main dex (weight 20) every 15
// minutes, and the builder dexes' (weight 20 each) once an hour: ~2 weight a minute, against the
// 100 a minute the Oracle logger allows itself. Three days kept. One worker samples (lock file),
// every worker reads the file.
const OIP_FILE = join(__dirname, 'data', 'oi-pulse.json')
const OIP_LOCK = OIP_FILE + '.lock'
const OIP_HIP3_EVERY = 60 * 60_000
let oipData = null, oipMtime = 0, oipInflight = null
function oipFromDisk() {
  try {
    const m = statSync(OIP_FILE).mtimeMs
    if (m === oipMtime && oipData) return
    oipData = JSON.parse(readFileSync(OIP_FILE, 'utf8')); oipMtime = m
  } catch {}
}
function oipRefresh() {
  if (oipInflight) return oipInflight
  oipInflight = (async () => {
    oipFromDisk()
    const d = oipData ? structuredClone(oipData) : { coins: {}, at: 0, hip3At: 0 }
    if (Date.now() - (d.at ?? 0) < OI_EVERY_MS - 30_000) return
    try { if (Date.now() - statSync(OIP_LOCK).mtimeMs < 5 * 60_000) return } catch {}
    try { mkdirSync(dirname(OIP_FILE), { recursive: true }); writeFileSync(OIP_LOCK, String(process.pid)) } catch {}
    const t = Date.now()
    addSample(d, t, rowsOf(await popInfo({ type: 'metaAndAssetCtxs' })))
    if (t - (d.hip3At ?? 0) >= OIP_HIP3_EVERY - 60_000) {
      try {
        const names = ((await popInfo({ type: 'perpDexs' })) ?? []).map(x => x?.name).filter(Boolean)
        for (const dex of names) {
          await new Promise(r => setTimeout(r, POP_GAP))
          addSample(d, t, rowsOf(await popInfo({ type: 'metaAndAssetCtxs', dex })))
        }
        d.hip3At = t
      } catch (e) { if (!e.rateLimited) console.warn('[oi-pulse] builder dexes:', e.message) }
    }
    oipData = d
    try { writeAtomic(OIP_FILE, JSON.stringify(d)) } catch {}
  })().finally(() => { oipInflight = null; try { if (readFileSync(OIP_LOCK, 'utf8') === String(process.pid)) unlinkSync(OIP_LOCK) } catch {} }).catch(e => console.warn('[oi-pulse] refresh failed:', e.message)).finally(() => { oipInflight = null })
  return oipInflight
}
setTimeout(() => { oipRefresh() }, 30_000).unref?.()
setInterval(() => { oipRefresh() }, 60_000).unref?.()

// The Real board's performance lines (/lb-series?board=real): a round like Popular's, over the
// wallets the board lists (hliq-strat's /api/leaderboard, hidden ones never), one portfolio call
// each. An account that fails keeps the line it had.
// 4 s apart, not Popular's 1.5: a portfolio is weight 20, this IP is the one the bots trade from,
// and the board can list sixty wallets. 5 weight/s is a quarter of the refill; a round of sixty
// takes four minutes, once in fifteen, and only while someone is looking.
const LBS_FILE = join(__dirname, 'data', 'lb-series-real.json')
const LBS_LOCK = LBS_FILE + '.lock'
const LBS_TTL = 15 * 60_000
const LBS_GAP = 4000
let lbsData = null, lbsInflight = null, paperSeriesMemo = null
function lbsFromDisk() {
  try { const d = JSON.parse(readFileSync(LBS_FILE, 'utf8')); if (d?.at && d.series && (!lbsData || d.at > lbsData.at)) lbsData = d } catch {}
}
// Hidden wallets: hliq-strat lists them only to a PIN-holder, so a round started by one (pin) learns
// them and keeps them in `hid`; a round started by anyone else keeps drawing them from that list.
// `pub` is the public board at the last round, and all anyone without the PIN is ever sent.
function lbsRefresh(pin = null, force = false) {
  // Same as popRefresh: cleared in the finally, or this runs once per process. See the note there.
  if (lbsInflight) return lbsInflight
  lbsInflight = (async () => {
    lbsFromDisk()
    if (!force && lbsData && Date.now() - lbsData.at < LBS_TTL) return
    try { if (Date.now() - statSync(LBS_LOCK).mtimeMs < 5 * 60_000) return } catch {}
    try { mkdirSync(dirname(LBS_FILE), { recursive: true }); writeFileSync(LBS_LOCK, String(process.pid)) } catch {}
    const r = await fetch(`http://127.0.0.1:${API_PORT}/api/leaderboard`, { signal: AbortSignal.timeout(10_000), headers: pin ? { 'x-lb-pin': pin } : {} })
    if (!r.ok) throw new Error('board HTTP ' + r.status)
    const addrOf = (e) => String(typeof e === 'string' ? e : e?.addr ?? '').toLowerCase()
    const list = (await r.json()).filter(e => /^0x[0-9a-f]{40}$/.test(addrOf(e)))
    const pub = list.filter(e => !e?.hidden).map(addrOf)
    const hid = pin ? list.filter(e => e?.hidden).map(addrOf) : (lbsData?.hid ?? []).filter(a => !pub.includes(a))
    const addrs = [...new Set([...pub, ...hid])].slice(0, 60)
    const prev = lbsData?.series ?? {}, series = {}
    let first = true
    for (const addr of addrs) {
      try {
        if (!first) await new Promise(res => setTimeout(res, LBS_GAP))
        first = false
        series[addr] = hlMetricsAll(await popInfo({ type: 'portfolio', user: addr }))
      } catch (e) {
        if (prev[addr]) series[addr] = prev[addr]
        if (e.rateLimited) { for (const a of addrs) if (!(a in series) && prev[a]) series[a] = prev[a]; break }
      }
    }
    lbsData = { at: Date.now(), series, pub, hid, pinned: !!pin || !!lbsData?.pinned }
    try { writeAtomic(LBS_FILE, JSON.stringify(lbsData)) } catch {}
  })().finally(() => { lbsInflight = null; try { if (readFileSync(LBS_LOCK, 'utf8') === String(process.pid)) unlinkSync(LBS_LOCK) } catch {} }).catch(e => console.warn('[lb-series] refresh failed:', e.message)).finally(() => { lbsInflight = null })
  return lbsInflight
}

// /outlook-log and /outlook-record (src/outlooklog.js): the Outlook tab's live track record.
// Browsers report the score they showed; THIS server stamps the time and the price (Hyperliquid
// mids) and grades with its own price once the horizon has passed. Nothing identifies who was
// looking. Two workers share one file, so every write goes through an exclusive lock file
// (open 'wx' fails if it exists) and an atomic rename; a lock older than 20s is from a worker
// that died mid-write. Prices are allMids (weight 2), cached a minute per dex, and at most ten
// fetches a minute per worker whatever the requests ask for: this box's budget is the bots'.
const OL_FILE = join(__dirname, 'data', 'outlook-log.json')
const OL_LOCK = OL_FILE + '.lock'
let olMem = null, olMemAt = 0
function olRead() {
  try { const d = JSON.parse(readFileSync(OL_FILE, 'utf8')); if (Array.isArray(d?.entries)) { d.stats ??= {}; return d } } catch {}
  return emptyLog()
}
function olLoad() {
  if (!olMem || Date.now() - olMemAt > 30_000) { olMem = olRead(); olMemAt = Date.now() }
  return olMem
}
function olLocked(fn) {
  let fd
  try { mkdirSync(dirname(OL_FILE), { recursive: true }); fd = openSync(OL_LOCK, 'wx') }
  catch { try { if (Date.now() - statSync(OL_LOCK).mtimeMs > 20_000) unlinkSync(OL_LOCK) } catch {} ; return false }
  try {
    const log = olRead()
    // Every write compacts: the server logs every perp now, so only what the tab shows is kept and
    // the rest is folded into totals (outlooklog.js compact).
    const changed = fn(log); const squeezed = compact(log)
    if (changed || squeezed) { writeAtomic(OL_FILE, JSON.stringify(log)); olMem = log; olMemAt = Date.now() }
    return true
  } finally { try { closeSync(fd) } catch {} ; try { unlinkSync(OL_LOCK) } catch {} }
}
const olMids = new Map()    // dex ('' = main) → { at, mids }
let olFetches = []          // times of this worker's recent allMids calls
async function olMidsFor(coins) {
  const out = {}
  for (const dex of new Set(coins.map(c => c.includes(':') ? c.split(':')[0] : ''))) {
    let m = olMids.get(dex)
    if (!m || Date.now() - m.at > 60_000) {
      olFetches = olFetches.filter(t => Date.now() - t < 60_000)
      if (olFetches.length >= 10) continue
      olFetches.push(Date.now())
      try {
        const mids = await popInfo(dex ? { type: 'allMids', dex } : { type: 'allMids' })
        if (!mids || typeof mids !== 'object' || Array.isArray(mids)) continue
        m = { at: Date.now(), mids }
        olMids.set(dex, m)
        if (olMids.size > 50) olMids.delete(olMids.keys().next().value)
      } catch { continue }
    }
    Object.assign(out, m.mids)
  }
  return out
}
let olGrading = false
async function olGradeNow() {
  if (olGrading) return
  const due = dueEntries(olLoad(), Date.now())
  if (!due.length) return
  olGrading = true
  try {
    const mids = await olMidsFor(due.map(e => e.coin))
    olLocked(log => gradeDue(log, mids, Date.now()) > 0)
  } catch (e) { console.warn('[outlook] grading failed:', e.message) } finally { olGrading = false }
}
setInterval(() => { olGradeNow() }, 5 * 60_000).unref?.()
// "log every coin automatically even if nobody opens it" (src/oraclelogger.js): one worker, by
// lease, reads one perp every 10 seconds and logs its calls: ~190 main-dex perps first, then the
// ~180 HIP-3 ones, ~360 in an hour.
// Its own ceiling of 100 weight a minute keeps it well inside what the bots on this IP need.
const oracleLogger = createOracleLogger({
  dir: join(__dirname, 'data', 'oracle'),
  info: popInfo,
  addEntries: (list) => {
    // The lock is taken or it is not: a busy lock means another write is in progress, so try again.
    for (let i = 0; i < 3; i++) if (olLocked(log => { let n = 0; for (const e of list) if (addEntry(log, e, e.px, e.t)) n++; return n > 0 })) return
    throw new Error('outlook log busy')
  },
})
setInterval(() => { oracleLogger.tick() }, 10_000).unref?.()

function cgRefresh() {
  if (cgInflight) return cgInflight
  cgInflight = (async () => {
    // Another worker may have refreshed it since this one started, or be doing so now.
    if (cgFromDisk() && Date.now() - cgData.at < CG_TTL) return
    try { if (Date.now() - statSync(CG_LOCK).mtimeMs < CG_LOCK_TTL) return } catch {}
    try { mkdirSync(dirname(CG_FILE), { recursive: true }); writeFileSync(CG_LOCK, String(process.pid)) } catch {}
    const pages = []
    let retries = 0
    for (let p = 1; p <= CG_PAGES; p++) {
      if (p > 1) await new Promise(r => setTimeout(r, 13_000))   // ~5 a minute: under the free limit
      try {
        const r = await fetch(cgMarketsUrl(p), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) })
        // Throttled: wait a minute and retry the same page — a few times, never forever.
        if (r.status === 429 && retries++ < 4) { await new Promise(r2 => setTimeout(r2, 60_000)); p--; continue }
        if (r.ok) pages.push(await r.json())
      } catch {}
    }
    // Half the list is not the list: a ticker missing from a partial fetch would go unchecked.
    if (pages.length < CG_PAGES / 2) throw new Error(`only ${pages.length} of ${CG_PAGES} pages`)
    cgData = { at: Date.now(), top: cgForHyperliquid(pages) }
    try { mkdirSync(dirname(CG_FILE), { recursive: true }); writeAtomic(CG_FILE, JSON.stringify(cgData)) } catch {}
  })().finally(() => { cgInflight = null; try { if (readFileSync(CG_LOCK, 'utf8') === String(process.pid)) unlinkSync(CG_LOCK) } catch {} }).catch(e => console.warn('[markets-meta] CoinGecko refresh failed:', e.message)).finally(() => { cgInflight = null })
  return cgInflight
}
// ── Stocks' reported revenue, from the SEC (src/secrev.js) ──────────────────────────────
// Once a day: Hyperliquid's stock tickers (perpCategories — one weight-20 call a day, next to
// nothing beside the bots), the SEC's ticker → CIK list, then each company's revenue concepts,
// paced at ~6 a second (the SEC allows 10). One worker fetches (lock); all read the file.
// The SEC asks callers to identify themselves; SEC_CONTACT overrides the default.
const SEC_TTL = 24 * 60 * 60_000
const SEC_FILE = join(__dirname, 'data', 'secrev.json')
const SEC_LOCK = SEC_FILE + '.lock'
const SEC_UA = process.env.SEC_CONTACT || 'InsolventTerminal/1.0 (+https://insolvent.trade)'
let secData = null             // { at, stocks: { TICKER: { name, q, qStart, qEnd, qDerived, ttm, yoy } }, sic: { TICKER: [code, name] } }
let secInflight = null
function secFromDisk() {
  // A file from before industry codes were fetched has no `sic`; it counts as stale.
  // A file from before industry codes, or before the quarter history (v2), counts as stale.
  try { const d = JSON.parse(readFileSync(SEC_FILE, 'utf8')); if (d?.stocks && d.at && (!secData || d.at > secData.at)) secData = d.sic && d.v >= 2 ? d : { ...d, at: 0 } } catch {}
  return !!secData
}
secFromDisk()
function secRefresh() {
  if (secInflight) return secInflight
  secInflight = (async () => {
    if (secFromDisk() && Date.now() - secData.at < SEC_TTL) return
    try { if (Date.now() - statSync(SEC_LOCK).mtimeMs < 30 * 60_000) return } catch {}
    try { mkdirSync(dirname(SEC_FILE), { recursive: true }); writeFileSync(SEC_LOCK, String(process.pid)) } catch {}
    const cats = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"type":"perpCategories"}', signal: AbortSignal.timeout(15_000) }).then(r => r.json())
    const tickers = [...new Set((Array.isArray(cats) ? cats : []).filter(([, k]) => /^stocks?$/i.test(String(k))).map(([c]) => String(c).replace(/^.*:/, '')))]
    const secList = await fetch(SEC_TICKERS_URL, { headers: { 'User-Agent': SEC_UA }, signal: AbortSignal.timeout(30_000) }).then(r => r.json())
    const byTicker = new Map(Object.values(secList ?? {}).map(x => [x.ticker, x]))
    const stocks = {}, sic = {}
    for (const tk of tickers) {
      const co = byTicker.get(tk)
      if (!co) continue                                  // not an SEC filer (Tencent, SK Hynix…) or an ETF
      const byConcept = {}
      for (const concept of SEC_CONCEPTS) {
        await new Promise(r => setTimeout(r, 170))
        try {
          const r = await fetch(secConceptUrl(co.cik_str, concept), { headers: { 'User-Agent': SEC_UA }, signal: AbortSignal.timeout(20_000) })
          if (r.ok) byConcept[concept] = (await r.json())?.units?.USD ?? []
        } catch {}
      }
      const v = companyRevenue(byConcept)
      if (v) stocks[tk] = { name: co.title, ...v }
      // The company's SEC industry code, for its sector on /markets (src/sectors.js sicSectors).
      await new Promise(r => setTimeout(r, 170))
      try {
        const r = await fetch(`https://data.sec.gov/submissions/CIK${String(co.cik_str).padStart(10, '0')}.json`, { headers: { 'User-Agent': SEC_UA }, signal: AbortSignal.timeout(20_000) })
        const sub = r.ok ? await r.json() : null
        if (sub?.sic) sic[tk] = [Number(sub.sic), String(sub.sicDescription ?? '')]
      } catch {}
    }
    if (!Object.keys(stocks).length) throw new Error('no company answered')
    secData = { at: Date.now(), stocks, sic, v: 2 }
    writeAtomic(SEC_FILE, JSON.stringify(secData))
  })().finally(() => { try { if (readFileSync(SEC_LOCK, 'utf8') === String(process.pid)) unlinkSync(SEC_LOCK) } catch {} })
    .catch(e => console.warn('[markets-meta] SEC refresh failed:', e.message))
    .finally(() => { secInflight = null })
  return secInflight
}

// ── /markets-revenue?sym=PUMP&type=revenue|fees: a token's daily history, for the chart ──
// Only a ticker the revenue table already carries (its DefiLlama slug comes from there), so
// the route never fetches what a caller names. An hour per slug and type; the newest day
// moves, the rest does not.
const REVHIST_TTL = 60 * 60_000
const revHist = new Map()        // 'slug|type' -> { at, pts }
async function revHistory(slugs, type) {
  const series = []
  for (const slug of slugs) {
    const k = slug + '|' + type
    const hit = revHist.get(k)
    if (hit && Date.now() - hit.at < REVHIST_TTL) { series.push(hit.pts); continue }
    const r = await fetch(llamaSummaryUrl(slug, type), { signal: AbortSignal.timeout(30_000) })
    if (!r.ok) throw new Error(String(r.status))
    const pts = (await r.json())?.totalDataChart ?? []
    if (revHist.size > 300) revHist.clear()
    revHist.set(k, { at: Date.now(), pts })
    series.push(pts)
  }
  return sumDaily(series)
}

function metaJson() {
  if (!llamaData || !cgData) return null
  const key = llamaData.at + ':' + cgData.at + ':' + (secData?.at ?? 0)
  if (metaBody?.key !== key) {
    const { bySym } = verifyRevenue(llamaData.bySym, cgData.top)
    // Ticker → [CoinGecko id, market cap]; the page uses the cap for perps HL gives none.
    const cg = Object.fromEntries(Object.entries(cgData.top).map(([s, v]) => [s, [v.id, v.mcap]]))
    // Stocks: null until the SEC list has loaded — the page then says so rather than show dashes as fact.
    metaBody = { key, body: JSON.stringify({ revenue: bySym, cg, stocks: secData?.stocks ?? null, sic: secData?.sic ?? null, at: llamaData.at, cgAt: cgData.at, secAt: secData?.at ?? null, source: 'DefiLlama, CoinGecko, SEC' }) }
  }
  return metaBody.body
}
const EXT_QUOTE_TTL = 60_000

// Compare-chart series (see /extcandles). "SYMBOL|TF" -> { at, pts }.
// A longer memory than the quote cache on purpose: a 1Y line built from weekly bars does not
// change between two people opening the same chart, and the window it describes moves by a
// day at a time. The 1D window is the only one that goes stale quickly.
const extSeriesCache = new Map()
const EXT_SERIES_TTL = { '1D': 60_000, '1W': 5 * 60_000 }
const EXT_SERIES_TTL_DEFAULT = 30 * 60_000

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.webp': 'image/webp',
  '.woff2':'font/woff2',
  '.woff': 'font/woff',
  '.ttf':  'font/ttf',
}

// Hashed assets (e.g. index-AbCdEfGh.js) can be cached for 1 year
// Vite emits `index-CYtC1jGN.js` (hyphen before the hash), not `index.HASH.js`.
// The old pattern required a dot, so it never matched and every hashed bundle —
// including the ~1.1MB main chunk — was served `no-cache` and revalidated on
// every page load.
// Icon cache: hosts we're willing to fetch logos from (SSRF guard), and how long a
// "no artwork anywhere" result is remembered before we re-probe.
const ICON_HOSTS    = ['app.hyperliquid.xyz', 'coingecko.com', 's3-symbol-logo.tradingview.com', 's3.tradingview.com', 'flagcdn.com']
const ICON_MISS_TTL = 3 * 24 * 60 * 60 * 1000   // 3 days
// A logo-less coin returns this transparent 1×1 SVG with 200 (NOT a 404) so the client's
// letter-avatar base shows through and the console stays clean — no per-coin error spam.
const ICON_EMPTY    = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
const sendIconMiss  = res => res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' }).end(ICON_EMPTY)
const ICON_EXT      = ct => ct.includes('svg') ? '.svg' : ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : (ct.includes('jpeg') || ct.includes('jpg')) ? '.jpg' : '.img'

const HASH_RE = /[-.][A-Za-z0-9_-]{8,}\.(js|css)$/
// Self-hosted font files never change under a given name; fonts.css stays
// revalidated so it can point at new filenames if the families are regenerated.
const FONT_RE = /\.(woff2?|ttf)$/

// Write via a temp file + rename, because this process now runs as TWO cluster workers.
// writeFileSync truncates before it writes, so a plain write leaves a window where the other
// worker can read a half-written icon or a truncated meta JSON while serving the same coin.
// rename(2) is atomic within a filesystem, so a reader sees either the old file or the new
// one and never a partial. The temp name carries the pid so two workers cannot collide on it.
function writeAtomic(path, data) {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, data)
    renameSync(tmp, path)
  } catch (e) {
    try { unlinkSync(tmp) } catch {}   // don't leave debris behind on a failed write
    throw e
  }
}

// ── paper accounts on the server (src/paperhost.js) ─────────────────────────────────────
// So a paper account keeps trading with the app closed. The app syncs its paper keys to
// POST /paper/sync and holds the lease on the account it is running; the server advances
// every other store — resting orders, stops, funding, liquidation — with src/paper.js itself.
// One worker ticks (a lock file, like the trickles above); any worker answers a sync, and the
// host locks per owner. Prices are fetched only for what some paper account holds, since this
// box shares Hyperliquid's per-IP budget with the live bots.
const PAPER_DIR = join(__dirname, 'data', 'paper')
const paperHost = createPaperHost({ dir: PAPER_DIR, log: (m) => console.warn(m) })
const PAPER_TICK = 15_000
const PAPER_LOCK = join(PAPER_DIR, '.ticklock')
let paperMarket = null, paperBusy = false
async function paperTickOnce() {
  if (paperBusy) return
  try { const st = statSync(PAPER_LOCK); if (Date.now() - st.mtimeMs < 3 * PAPER_TICK && readFileSync(PAPER_LOCK, 'utf8') !== String(process.pid)) return } catch {}
  paperBusy = true
  try {
    writeFileSync(PAPER_LOCK, String(process.pid))
    const coins = paperHost.dueCoins()
    if (!coins.size) return
    const post = async (body) => {
      const r = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    }
    paperMarket = await loadMarket(post, coins, paperMarket)
    const out = paperHost.tick(paperMarket)
    if (out.events.length) console.log('[paper] ' + out.events.map(e => `${e.owner.slice(0, 6)}/${e.slot}: ${e.events.join('; ')}`).join(' | ').slice(0, 600))
  } catch (e) {
    console.warn('[paper] tick failed:', e.message)
  } finally { paperBusy = false }
}
setInterval(() => { paperTickOnce().catch(() => {}) }, PAPER_TICK).unref?.()

// ── the Agent Arena (src/agents.js, src/agentrunner.js) ──────────────────────────────────
// Shared paper agents, each its own paper account of a server-owned owner, traded through the
// paperHost above, so the tick above also fills their stops. Decisions come from what is on disk
// (the Oracle's log and its logger's candles); prices are allMids. One worker runs it, by lease.
const AGENTS_DIR = join(__dirname, 'data', 'agents')
// Paper accounts visited by name (src/paperview.js). The board rows, with their secrets, are
// hliq-strat's file in this same directory; read, never written, from here.
let _paperViews = null
function paperViews() {
  return _paperViews ??= createPaperViews({
    dir: PAPER_DIR,
    readOwner: (o) => paperHost.read(o),
    ownerOf,
    boardRows: () => { try { const r = JSON.parse(readFileSync(join(__dirname, 'leaderboard-paper.json'), 'utf8')); return Array.isArray(r) ? r : [] } catch { return [] } },
    agents: () => { try { return JSON.parse(readFileSync(agentRunner.boardFile, 'utf8')).agents ?? [] } catch { return [] } },
    agentOwner: () => ownerOf(agentRunner.secret()),
  })
}

const agentRunner = createAgentRunner({
  dir: AGENTS_DIR,
  paperHost,
  post: popInfo,
  readings: () => latestReadings(olLoad().entries, 24),
  fastReadings: () => latestReadings(olLoad().entries, 1),
  oracleDir: join(__dirname, 'data', 'oracle'),
  // The featured index a bot trades (src/indexbot.js), read live: null when it cannot be found.
  indexOf: (name) => pfRead().find(p => p.name === name)?.items ?? null,
})
setInterval(() => { agentRunner.tick() }, 60_000).unref?.()

// ── /portfolios-data: the featured portfolios on /portfolios (src/pfshared.js) ───────────
// Public to read; writes need the dev PIN. The PIN is not known here — the strategy server
// owns it (~/.hliq/lb_pin or LB_PIN) and answers /api/leaderboard/verify-pin, so this asks
// that instead of keeping a second copy of a secret. Kept in this server, not that one, so
// publishing a portfolio never needs a change to server.js, whose deploy restarts the bots.
const PF_FILE = join(__dirname, 'data', 'portfolios.json')
let pfCache = null                                   // { mtime, list } — both workers read the file
function pfRead() {
  try {
    const st = statSync(PF_FILE)
    if (pfCache?.mtime !== st.mtimeMs) pfCache = { mtime: st.mtimeMs, list: JSON.parse(readFileSync(PF_FILE, 'utf8')).portfolios ?? [] }
    return pfCache.list
  } catch { return [] }
}
// ── /portfolios gallery prices: one market per tick, never a list ────────────────────────
//
// Why a trickle and not a refresh: the 22 featured portfolios reference 102 distinct markets,
// a candleSnapshot is weight 20, and this box shares its Hyperliquid IP with the bots. 102 of
// them at once is 2,040 weight against a 1,200/minute budget, and the request throttled behind
// it could be a bot closing a position (CLAUDE.md). One a minute is 20 weight/minute — under
// 2% — and fills the whole set in under two hours.
//
// A market not in the cache yet is simply absent from the answer, and the browser works that
// card out for itself exactly as it did before. Absent is "no answer", never "nothing here".
const PFC_DIR  = join(__dirname, 'data', 'pfcandles')
const PFC_TTL  = 22 * 3600e3          // a market is refreshed at most once a day
const PFC_TICK = 60_000               // at most one candleSnapshot a minute, from this box
const PFC_LOCK = join(PFC_DIR, '.lock')
const PFC_LOCK_TTL = 5 * 60_000
const pfcMem = new Map()              // coin -> { at, closes }  (this worker's copy)

function pfcRead(coin) {
  const hit = pfcMem.get(coin)
  if (hit) return hit
  try {
    const j = JSON.parse(readFileSync(join(PFC_DIR, coinFile(coin) + '.json'), 'utf8'))
    const rec = { at: Number(j.at) || 0, closes: Array.isArray(j.closes) ? j.closes : [] }
    pfcMem.set(coin, rec)
    return rec
  } catch { return null }
}
const pfcAt = (coin) => pfcRead(coin)?.at ?? 0

let pfcBusy = false
async function pfcTick() {
  if (pfcBusy) return
  const coins = coinsOf(pfRead())
  if (!coins.length) return
  // Re-read from disk before choosing: another worker may have refreshed since this one's
  // memory was filled, and the two would otherwise take turns fetching the same market.
  for (const c of coins) pfcMem.delete(c)
  const coin = stalest(coins, pfcAt, PFC_TTL)
  if (!coin) return
  // One worker fetches. The cluster runs several and every one of them holds this timer.
  try { if (Date.now() - statSync(PFC_LOCK).mtimeMs < PFC_LOCK_TTL) return } catch {}
  pfcBusy = true
  try {
    mkdirSync(PFC_DIR, { recursive: true })
    writeFileSync(PFC_LOCK, String(process.pid))
    const r = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1d', startTime: PFC_FROM, endTime: Date.now() } }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const j = await r.json()
    const closes = (Array.isArray(j) ? j : [])
      .map(k => [Number(k.t), Number(k.c)]).filter(([t, c]) => Number.isFinite(t) && c > 0)
    // A market that answered with nothing is still RECORDED, with its time: otherwise it is
    // chosen again on the very next tick and starves every market behind it.
    writeAtomic(join(PFC_DIR, coinFile(coin) + '.json'), JSON.stringify({ coin, at: Date.now(), closes }))
    pfcMem.delete(coin)
    pfPerfBy.clear()
    console.log(`[portfolios] ${coin}: ${closes.length} daily closes`)
  } catch (e) {
    console.warn('[portfolios] ' + coin + ' refresh failed:', e.message)
  } finally {
    try { if (readFileSync(PFC_LOCK, 'utf8') === String(process.pid)) unlinkSync(PFC_LOCK) } catch {}
    pfcBusy = false
  }
}
setInterval(() => { pfcTick().catch(() => {}) }, PFC_TICK).unref?.()

// ── the outside histories behind "TradingView" and "Mixed" (src/pfsources.js) ─────────────
// The same trickle, for the exchange series and CoinGecko's, so those cards are priced once
// here too. Neither touches Hyperliquid's budget: exchange data is fetched one symbol every
// few seconds, CoinGecko one id a minute (its free API allows a handful), each kept on disk a
// day. Which outside series a market uses is planFor's answer from its id — the same function
// the browser calls — so a card cannot differ by who priced it.
const PFX_DIR  = join(__dirname, 'data', 'pfext')
const PFX_LOCK = join(PFX_DIR, '.lock')
const pfxMem = new Map()                  // key ('y:NVDA' | 'cg:zcash') -> { at, pts }
function pfxRead(key) {
  const hit = pfxMem.get(key)
  if (hit) return hit
  try {
    const j = JSON.parse(readFileSync(join(PFX_DIR, coinFile(key) + '.json'), 'utf8'))
    const rec = { at: Number(j.at) || 0, pts: Array.isArray(j.pts) ? j.pts : [] }
    pfxMem.set(key, rec)
    return rec
  } catch { return null }
}
const cgIdOf = (sym) => { if (!cgData) cgFromDisk(); return sym ? (cgData?.top?.[sym]?.id ?? null) : null }
/** The outside series each featured market needs, as cache keys. */
function pfxKeys() {
  const keys = new Set()
  for (const c of coinsOf(pfRead())) {
    const p = planFor(c)
    if (p.yahooTv) keys.add('y:' + p.yahooTv)
    const id = cgIdOf(p.cgSym)
    if (id && wantsCg(pfcRead(c)?.closes)) keys.add('cg:' + id)
  }
  return [...keys]
}
let pfxBusy = { y: false, cg: false }
async function pfxTick(kind) {
  if (pfxBusy[kind]) return
  const keys = pfxKeys().filter(k => k.startsWith(kind + ':'))
  for (const k of keys) pfxMem.delete(k)
  const key = stalest(keys, (k) => pfxRead(k)?.at ?? 0, PFC_TTL)
  if (!key) return
  const lock = PFX_LOCK + '.' + kind
  try { if (Date.now() - statSync(lock).mtimeMs < PFC_LOCK_TTL) return } catch {}
  pfxBusy[kind] = true
  try {
    mkdirSync(PFX_DIR, { recursive: true })
    writeFileSync(lock, String(process.pid))
    let pts = []
    try { pts = (kind === 'y' ? await pfhYahoo(key.slice(2)) : await pfhCg(key.slice(3))).pts ?? [] }
    catch (e) { console.warn('[portfolios] ' + key + ' failed:', e.message) }
    // Recorded even when empty, with its time, so one bad symbol cannot starve the rest.
    writeAtomic(join(PFX_DIR, coinFile(key) + '.json'), JSON.stringify({ key, at: Date.now(), pts }))
    pfxMem.delete(key)
    pfPerfBy.clear()
  } finally {
    try { if (readFileSync(lock, 'utf8') === String(process.pid)) unlinkSync(lock) } catch {}
    pfxBusy[kind] = false
  }
}
setInterval(() => { pfxTick('y').catch(() => {}) }, 8_000).unref?.()
setInterval(() => { pfxTick('cg').catch(() => {}) }, 60_000).unref?.()

// ── funding for the featured perps: one fundingHistory request a minute ────────────────────
// 500 hours (≈21 days) a request, weight ≈45 — at one a minute about 4% of the budget the bots
// share. Every market gets its recent weeks first; then each is extended backwards, a chunk at a
// time, to two years or its listing, and kept current. Days not in yet are estimated from the
// market's own average by the engine, and the page says how many (src/pffunding.js).
const PFF_DIR = join(__dirname, 'data', 'pffund')
const PFF_LOCK = join(PFF_DIR, '.lock')
const PFF_SPAN = 730 * 864e5
const pffMem = new Map()
function pffRead(coin) {
  const hit = pffMem.get(coin)
  if (hit) return hit
  try { const j = JSON.parse(readFileSync(join(PFF_DIR, coinFile(coin) + '.json'), 'utf8')); pffMem.set(coin, j); return j } catch { return null }
}
/** What to fetch next: [coin, startTime, endTime], or null when every market is complete. */
function pffNext() {
  const perps = coinsOf(pfRead()).filter(c => !c.startsWith('@'))
  const now = Date.now()
  const day0 = Math.floor(now / 864e5) * 864e5
  // Whole UTC days only (src/pffunding.js FUND_DAYS): a request never cuts a day in two.
  for (const c of perps) if (!pffRead(c)) return [c, day0 - (FUND_DAYS - 1) * 864e5, now]           // never fetched: its recent weeks
  for (const c of perps) { const f = pffRead(c); if (now - f.newest > 26 * 3600e3) return [c, Math.floor(f.newest / 864e5) * 864e5, now] }   // fallen behind: from the start of its last day, so that day is refetched whole
  for (const c of perps) {
    const f = pffRead(c), first = pfcRead(c)?.closes?.[0]?.[0] ?? 0
    if (!f.done && f.oldest > Math.max(first, now - PFF_SPAN)) return [c, f.oldest - FUND_DAYS * 864e5, f.oldest - 1]
  }
  return null
}
let pffBusy = false
async function pffTick() {
  if (pffBusy) return
  for (const c of coinsOf(pfRead())) pffMem.delete(c)
  const next = pffNext()
  if (!next) return
  try { if (Date.now() - statSync(PFF_LOCK).mtimeMs < PFC_LOCK_TTL) return } catch {}
  pffBusy = true
  const [coin, startTime, endTime] = next
  try {
    mkdirSync(PFF_DIR, { recursive: true })
    writeFileSync(PFF_LOCK, String(process.pid))
    const r = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'fundingHistory', coin, startTime: Math.floor(startTime), endTime: Math.floor(endTime) }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const j = await r.json()
    const got = Array.isArray(j) ? j : []
    const prev = pffRead(coin)
    const days = mergeDaily(prev?.days ?? [], dailyFunding(got))
    const times = got.map(e => Number(e.time)).filter(Number.isFinite)
    const rec = {
      coin, at: Date.now(), days,
      newest: Math.max(prev?.newest ?? 0, times.length ? Math.max(...times) : endTime, endTime > Date.now() - 3600e3 ? endTime : 0),
      oldest: Math.min(prev?.oldest ?? Infinity, startTime),
      // Asked for an older stretch and got nothing: the market did not exist yet. Stop there.
      done: !!prev?.done || (prev != null && endTime < (prev.oldest ?? Infinity) && !got.length),
    }
    writeAtomic(join(PFF_DIR, coinFile(coin) + '.json'), JSON.stringify(rec))
    pffMem.delete(coin)
    pfPerfBy.clear()
  } catch (e) {
    console.warn('[portfolios] funding ' + coin + ' failed:', e.message)
  } finally {
    try { if (readFileSync(PFF_LOCK, 'utf8') === String(process.pid)) unlinkSync(PFF_LOCK) } catch {}
    pffBusy = false
  }
}
setInterval(() => { pffTick().catch(() => {}) }, 60_000).unref?.()
/** A market's funding for the engine, or null: none for spot, none for exchange prices. */
function pfFunding(coin, mode) {
  if (mode === 'tv' || coin.startsWith('@')) return null
  const f = pffRead(coin), first = pfcRead(coin)?.closes?.[0]?.[0]
  if (!f?.days?.length || first == null) return null
  return fundingInfo(f.days, first)
}

/**
 * A market's closes in a mode, or null while something it needs is not cached yet — which
 * leaves its cards OUT of the answer (the browser then works them out), never priced on the
 * wrong data.
 */
function pfModeSeries(coin, mode) {
  const hl = pfcRead(coin)?.closes
  if (!hl?.length) return null
  // Hyperliquid's own closes, with any stock split repaired against the exchange series when
  // the market has one (and it is cached — until it is, they are served as Hyperliquid gives them).
  if (mode === 'hl') { const p = planFor(coin); return closesFor('hl', hl, p.yahooMixed ? pfxRead('y:' + p.yahooMixed)?.pts : null) }
  const p = planFor(coin)
  if (mode === 'tv') {
    if (!p.yahooTv) return closesFor('tv', hl, null)
    const ext = pfxRead('y:' + p.yahooTv)
    if (!ext) return null
    return closesFor('tv', hl, ext.pts)
  }
  if (p.yahooMixed) { const ext = pfxRead('y:' + p.yahooMixed); if (!ext) return null; return closesFor('mixed', hl, ext.pts, 'tv') }
  const id = cgIdOf(p.cgSym)
  if (id && wantsCg(hl)) { const ext = pfxRead('cg:' + id); if (!ext) return null; return closesFor('mixed', hl, ext.pts, 'cg') }
  return closesFor('mixed', hl, null)
}
const pfModeCloses = (coin, mode) => pfModeSeries(coin, mode)?.pts ?? null

// The computed cards, per price mode, rebuilt when the portfolios or the prices change, and
// once an hour so a window measured from "now" cannot drift a day behind.
const PF_MODES = ['hl', 'tv', 'mixed']
const pfPerfBy = new Map()
function pfPerfNow(mode = 'hl') {
  if (!PF_MODES.includes(mode)) mode = 'hl'
  const list = pfRead()
  const stamp = list.map(p => p.id).join(',') + '|' + list.length
  const hit = pfPerfBy.get(mode)
  if (hit && hit.stamp === stamp && Date.now() - hit.at < 3600e3) return hit
  const closes = {}
  for (const c of coinsOf(list)) { const v = pfModeCloses(c, mode); if (v?.length) closes[c] = v }
  const t0 = Date.now()
  const funding = {}
  for (const c of Object.keys(closes)) { const f = pfFunding(c, mode); if (f) funding[c] = f }
  const perf = buildPerf(list, closes, Date.now(), undefined, funding)
  const built = { stamp, at: Date.now(), perf, coins: Object.keys(closes).length }
  pfPerfBy.set(mode, built)
  console.log(`[portfolios] ${mode}: built ${Object.keys(perf).length}/${list.length} cards from ${built.coins} markets in ${Date.now() - t0}ms`)
  return built
}

function readJson(req, max = 64_000) {
  return new Promise((resolve) => {
    let n = 0; const chunks = []
    req.on('data', c => { n += c.length; if (n > max) { req.destroy(); resolve(null) } else chunks.push(c) })
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { resolve(null) } })
    req.on('error', () => resolve(null))
  })
}
// true / false, or null when the strategy server could not say (it is down) — not a "no".
function devPinOk(pin) {
  if (!pin) return Promise.resolve(false)
  return new Promise((resolve) => {
    const r = httpRequest({ host: '127.0.0.1', port: API_PORT, path: '/api/leaderboard/verify-pin', method: 'POST', headers: { 'x-lb-pin': String(pin).slice(0, 200) }, timeout: 5000 }, (res) => {
      res.resume()
      resolve(res.statusCode === 200 ? true : res.statusCode === 403 ? false : null)
    })
    r.on('error', () => resolve(null)); r.on('timeout', () => { r.destroy(); resolve(null) })
    r.end()
  })
}

// ── /pf-history: outside price history for /portfolios (src/pfsources.js) ────────────────
// ?src=yahoo&sym=005930.KS — exchange closes, converted to dollars when listed elsewhere.
// ?src=cg&id=zcash        — CoinGecko's year of daily prices.
// Only symbols in pfsources' allowlists and coin ids the CoinGecko table already matched are
// fetched, so the route is not a proxy for anything else. Daily data moves once a day: kept
// six hours in memory, CoinGecko's also on disk (its free API allows a few calls a minute,
// so they go one at a time, a few seconds apart, and both workers read what either fetched).
const PFH_TTL = 6 * 60 * 60_000
const pfhCache = new Map()                           // key -> { at, body }
const PFH_CG_DIR = join(__dirname, 'data', 'cghist')
let pfhCgChain = Promise.resolve(), pfhCgLast = 0
const UA_HDR = { 'User-Agent': 'Mozilla/5.0 (compatible; InsolventTerminal/1.0; +https://insolvent.trade)' }
async function yahooSeries(sym) {
  const r = await fetch(yahooUrl(sym), { headers: UA_HDR, signal: AbortSignal.timeout(20_000) })
  if (!r.ok) throw new Error(String(r.status))
  return parseYahooDaily(await r.json())
}
async function pfhYahoo(sym) {
  const { pts, currency } = await yahooSeries(sym)
  if (!pts.length) throw new Error('empty')
  if (!needsUsd(sym, currency)) return { pts, currency: currency || 'USD', from: currency }
  const fxSym = FX_PER_USD[currency]
  if (!fxSym) throw new Error('currency ' + currency)       // unconverted would be a different number, not an approximate one
  const fx = await yahooSeries(fxSym)
  const usd = toUsd(pts, fx.pts)
  if (!usd.length) throw new Error('fx')
  return { pts: usd, currency: 'USD', from: currency }
}
function pfhCg(id) {
  const file = join(PFH_CG_DIR, id.replace(/[^a-z0-9-]/g, '') + '.json')
  try { const d = JSON.parse(readFileSync(file, 'utf8')); if (Date.now() - d.at < 12 * 60 * 60_000 && d.pts?.length) return Promise.resolve({ pts: d.pts, currency: 'USD' }) } catch {}
  const job = pfhCgChain.then(async () => {
    const wait = 2600 - (Date.now() - pfhCgLast)
    if (wait > 0) await new Promise(r => setTimeout(r, wait))
    pfhCgLast = Date.now()
    const r = await fetch(cgChartUrl(id), { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) })
    if (!r.ok) throw new Error(String(r.status))
    const pts = parseCgChart(await r.json())
    if (!pts.length) throw new Error('empty')
    try { mkdirSync(PFH_CG_DIR, { recursive: true }); writeAtomic(file, JSON.stringify({ at: Date.now(), pts })) } catch {}
    return { pts, currency: 'USD' }
  })
  pfhCgChain = job.catch(() => {})
  return job
}

function serveFile(res, filePath, allowIndexFallback = true) {
  const ext      = extname(filePath).toLowerCase()
  const mime     = MIME[ext] ?? 'application/octet-stream'
  const immutable = HASH_RE.test(filePath) || FONT_RE.test(filePath)
  const cache     = immutable
    ? 'public, max-age=31536000, immutable'
    : 'no-cache'

  try {
    const stat = statSync(filePath)
    res.writeHead(200, {
      'Content-Type':   mime,
      'Cache-Control':  cache,
      'Content-Length': stat.size,
    })
    createReadStream(filePath).pipe(res)
  } catch {
    const fallbackPath = join(DIST, 'index.html')
    if (allowIndexFallback && filePath !== fallbackPath) {
      return serveFile(res, fallbackPath, false)
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('404 Not Found')
  }
}

function proxyTo(req, res, port, name) {
  const proxy = httpRequest({
    // 127.0.0.1, not "localhost": the servers listen on IPv4 loopback only, and on this box
    // "localhost" resolves to ::1 first.
    hostname: '127.0.0.1', port,
    path: req.url, method: req.method,
    headers: req.headers,
  }, upstream => {
    res.writeHead(upstream.statusCode, upstream.headers)
    upstream.pipe(res)
  })
  proxy.on('error', () => {
    res.writeHead(502, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: `${name} unreachable — is it running?` }))
  })
  req.pipe(proxy)
}

createServer((req, res) => {
  const url = req.url.split('?')[0]

  // Proxy API calls to the strategy server, push endpoints to the notify server.
  // (nginx normally routes these directly; this keeps standalone use working.)
  if (url.startsWith('/api/'))    return proxyTo(req, res, API_PORT, 'Strategy server')
  if (url.startsWith('/notify/')) return proxyTo(req, res, NOTIFY_PORT, 'Notify server')

  // Profile picture storage. Accepts a wallet address, or the "__all_accounts__"
  // sentinel used by the combined view (letters/underscores only, so filename-safe).
  if (url.startsWith('/pfp/')) {
    const addr = url.slice(5).toLowerCase()
    const valid = /^0x[0-9a-f]{40}$/.test(addr) || addr === '__all_accounts__'
    if (!valid) { res.writeHead(400).end(); return }
    const pfpDir  = join(__dirname, 'data', 'pfp')
    const imgPath = join(pfpDir, addr + '.jpg')
    if (req.method === 'GET') {
      if (existsSync(imgPath)) return serveFile(res, imgPath)
      res.writeHead(404).end(); return
    }
    // Uploads moved to POST /api/pfp on the strategy server, which is where the ownership
    // proof lives. This accepted ANY post for ANY address — the only thing stopping a
    // stranger replacing your picture was that the button was hidden. Reads stay here.
    res.writeHead(405, { 'Content-Type': 'application/json' })
       .end('{"error":"upload moved to POST /api/pfp"}')
    return
  }

  // ── Global-chat pictures ─────────────────────────────────────────────────────
  // Written by POST /api/chat on the strategy server, which is where the size cap, the
  // rate limit and the JPEG check live. This only SERVES them, the way /pfp/ above does.
  //
  // The id pattern is the whole path validation: it has no dot and no slash, so nothing
  // here can be talked into reading outside the directory. nosniff on top of an explicit
  // image/jpeg, because these are the one thing on this origin a stranger put there — a
  // browser that sniffed one as HTML would be running it on our domain.
  if (url.startsWith('/chatimg/')) {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const id = url.slice(9).replace(/\.jpg$/, '')
    if (!/^[a-z0-9]{8,24}$/.test(id)) { res.writeHead(400).end(); return }
    const imgPath = join(__dirname, 'data', 'chatimg', id + '.jpg')
    if (!existsSync(imgPath)) { res.writeHead(404).end(); return }
    const st = statSync(imgPath)
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': st.size,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      // The bytes never change under an id, so it can be cached hard. A deleted message's
      // picture is gone from the feed either way.
      'Cache-Control': 'public, max-age=31536000, immutable',
    })
    createReadStream(imgPath).pipe(res)
    return
  }

  // ── Coin icon cache/proxy ────────────────────────────────────────────────────
  // Logos were fetched by every client directly from external CDNs (Hyperliquid /
  // CoinGecko / TradingView) on every render — flaky (403/404s), slow, and console-noisy.
  // Now the browser asks OUR server for /icon/<coin> (with the resolved source URLs as ?u=
  // hints); we fetch it once, cache it on disk, and serve every future request first-party.
  // A "miss" is remembered (ICON_MISS_TTL) so we don't re-probe a logo-less coin forever.
  if (url.startsWith('/icon/')) {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    let coin
    try { coin = decodeURIComponent(url.slice(6)) } catch { res.writeHead(400).end(); return }
    if (!coin || coin.length > 64 || !/^[A-Za-z0-9:@._/-]+$/.test(coin)) { res.writeHead(400).end(); return }
    const safe     = coin.replace(/[^A-Za-z0-9]/g, '_').toLowerCase()
    const iconDir  = join(__dirname, 'data', 'icons')
    const metaPath = join(iconDir, safe + '.json')
    // Client candidate URLs, in the order the client sent (crypto = CoinGecko first, HL
    // fallback; TradFi = TradingView). Whitelisted hosts only.
    const query = (req.url.split('?')[1] || '')
    // Which generation of the client's icon-resolution logic asked. The client bumps its
    // _ICON_V whenever that logic changes, and its comment has always said the bump makes
    // stale icons re-fetch "against the corrected server" — but the bump only busted the
    // BROWSER's cache. We answered from the same file, so a coin cached under the old,
    // wrong resolution stayed wrong forever (NVDA held Robinhood's logo, from a CoinGecko
    // entry the client no longer offers). Stored in the meta rather than in the filename so
    // a bump re-probes each coin exactly once and overwrites in place, instead of orphaning
    // the whole icon directory every time.
    const iconVer = (query.match(/(?:^|&)v=(\d{1,4})(?:&|$)/) || [, '0'])[1]
    const cands = query.split('&').filter(p => p.startsWith('u=')).map(p => { try { return decodeURIComponent(p.slice(2)) } catch { return '' } }).filter(Boolean)
    const whitelisted = u => { try { const h = new URL(u).hostname; return ICON_HOSTS.some(x => h === x || h.endsWith('.' + x)) } catch { return false } }
    const fetchIcon = async (list) => {
      for (const srcUrl of list.slice(0, 6)) {
        if (!whitelisted(srcUrl)) continue
        try {
          const r = await fetch(srcUrl, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.tradingview.com/', 'Accept': 'image/*' } })
          if (!r.ok) continue
          const ct = (r.headers.get('content-type') || '').toLowerCase()
          if (!ct.startsWith('image/')) continue   // HL returns 200 HTML for missing icons
          const buf = Buffer.from(await r.arrayBuffer())
          if (buf.length < 80) continue            // too small to be real artwork
          return { buf, ct, ext: ICON_EXT(ct), src: srcUrl }
        } catch { /* try next */ }
      }
      return null
    }
    // Artwork first, then meta. Meta is what a reader trusts to decide the file is there, so
    // it must never land before the image it points at.
    const store = r => { mkdirSync(iconDir, { recursive: true }); writeAtomic(join(iconDir, safe + r.ext), r.buf); writeAtomic(metaPath, JSON.stringify({ ct: r.ct, ext: r.ext, src: r.src, v: iconVer })) }
    const serve = r => res.writeHead(200, { 'Content-Type': r.ct, 'Cache-Control': 'public, max-age=86400' }).end(r.buf)
    // ?ro=1 — READ-ONLY, for /markets. That page shows the icons the app already chose and
    // never chooses one itself: probing with its own sources would cache a worse logo (or a
    // miss, which the app then serves as a letter) over what the app resolves. Hit: serve it.
    // Anything else: the transparent miss, and NOTHING written.
    if (/(?:^|&)ro=1(?:&|$)/.test(query)) {
      try {
        const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : null
        const f = meta && !meta.miss && meta.ext ? join(iconDir, safe + meta.ext) : null
        if (f && existsSync(f)) { res.writeHead(200, { 'Content-Type': meta.ct, 'Cache-Control': 'public, max-age=86400' }); createReadStream(f).pipe(res); return }
      } catch {}
      sendIconMiss(res)
      return
    }
    ;(async () => {
      if (existsSync(metaPath)) {
        try {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
          // Cached under an older resolution than the client is running: what is on disk was
          // chosen from a candidate list this client would no longer send. Re-probe with the
          // list it did send. A miss is re-probed for the same reason — the old generation
          // may simply have been asking the wrong sources.
          const staleGen = String(meta.v ?? '') !== String(iconVer)
          if (meta.miss || staleGen) {
            if (staleGen) {
              const got = await fetchIcon(cands)
              if (got) { store(got); serve(got); return }
              try { writeAtomic(metaPath, JSON.stringify({ miss: true, at: Date.now(), v: iconVer })) } catch {}
              sendIconMiss(res); return
            }
            if (Date.now() - meta.at < ICON_MISS_TTL) { sendIconMiss(res); return }
            // stale miss → fall through and re-probe
          } else {
            // UPGRADE: if this coin was cached from a non-CoinGecko source (e.g. HL, because it
            // was first requested before the client's CoinGecko map had loaded) and a CoinGecko
            // candidate is now available, replace it with the real CoinGecko artwork. Fixes the
            // race where some cryptos stuck on the wrong/fallback icon.
            //
            // Only when the client RANKED CoinGecko above what we have, though — see
            // src/iconpick.js for why upgrading on mere presence put Robinhood's logo on NVDA.
            const cgCand = coinGeckoUpgrade(cands, meta.src)
            if (cgCand) {
              const up = await fetchIcon([cgCand])
              if (up) { store(up); serve(up); return }
            }
            const f = join(iconDir, safe + meta.ext)
            if (existsSync(f)) { res.writeHead(200, { 'Content-Type': meta.ct, 'Cache-Control': 'public, max-age=86400' }); createReadStream(f).pipe(res); return }
          }
        } catch { /* corrupt meta — re-probe */ }
      }
      const got = await fetchIcon(cands)
      if (got) { store(got); serve(got); return }
      // Nothing worked — remember the miss (so we don't re-probe every request) and return a
      // transparent 200 (not a 404) so the client's letter base shows with no console error.
      // Stamped with the generation that failed. Without it a miss reads as stale on the very
      // next request, and a logo-less coin would re-probe four external CDNs forever.
      try { mkdirSync(iconDir, { recursive: true }); writeAtomic(metaPath, JSON.stringify({ miss: true, at: Date.now(), v: iconVer })) } catch {}
      sendIconMiss(res)
    })()
    return
  }

  // ── TradingView symbol search proxy ──────────────────────────────────────────
  // The Analysis tab lets you chart any market TradingView carries, which needs a
  // symbol search. TradingView's search endpoint gates on Referer and answers a
  // browser on our origin with 403, so the lookup has to happen here. Only the
  // query text leaves the box — no wallet, no account, nothing user-identifying.
  // Answers are memoised for TV_SEARCH_TTL because the same handful of queries
  // ("dxy", "btc") come back constantly and the symbol list barely moves.
  if (url === '/tvsearch') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const qs   = new URLSearchParams(req.url.split('?')[1] || '')
    const text = (qs.get('q') || '').trim().slice(0, 64)
    // Exchange filter is an id like HYPERLIQUID; keep it to the shape TV uses so a
    // crafted value can't reach anything but the search endpoint's own parameter.
    const exch = (qs.get('exchange') || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 24)
    if (!text) { res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"symbols":[]}'); return }

    const key = text.toLowerCase() + '|' + exch
    const hit = tvSearchCache.get(key)
    if (hit && Date.now() - hit.at < TV_SEARCH_TTL) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' }).end(hit.body)
      return
    }
    ;(async () => {
      try {
        const u = 'https://symbol-search.tradingview.com/symbol_search/v3/?text=' + encodeURIComponent(text) +
                  '&hl=0&lang=en&domain=production' + (exch ? '&exchange=' + exch : '')
        const r = await fetch(u, {
          headers: { 'Referer': 'https://www.tradingview.com/', 'Origin': 'https://www.tradingview.com',
                     'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(8000),
        })
        if (!r.ok) { res.writeHead(502, { 'Content-Type': 'application/json' }).end('{"symbols":[]}'); return }
        const j = await r.json()
        // Hand the client only what it draws. The raw record carries a dozen logo and
        // provider fields that would triple the payload for nothing.
        const body = JSON.stringify({
          symbols: (j.symbols ?? []).slice(0, 40).map(s => ({
            // `prefix` wins when present: it is the id the widget wants, and it differs
            // from `source_id` on the broker feeds (Capital.com, Tickmill, …).
            full: (s.prefix || s.source_id || '') + ':' + String(s.symbol || '').replace(/<[^>]*>/g, ''),
            sym:  String(s.symbol || '').replace(/<[^>]*>/g, ''),
            ex:   s.exchange || s.source_id || '',
            desc: s.description || '',
            type: s.type || '',
          })).filter(s => s.full.includes(':') && !s.full.startsWith(':')),
        })
        if (tvSearchCache.size > 500) tvSearchCache.clear()
        tvSearchCache.set(key, { at: Date.now(), body })
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' }).end(body)
      } catch {
        res.writeHead(502, { 'Content-Type': 'application/json' }).end('{"symbols":[]}')
      }
    })()
    return
  }

  // ── External market quotes (DXY, gold, yields, forex) ────────────────────────
  // Hyperliquid has no feed for these, so the Watch tab used to draw them as a TradingView
  // embed: a different shape from a coin row, and nothing the home ticker strip could read.
  // This hands the client the same three things it has for a coin — a price, a change and a
  // series — so one renderer draws both. src/extmarkets.js has the why and the symbol map.
  //
  // The client names a MARKET, never a URL: anything outside that map is rejected, so this
  // cannot be turned into an open proxy. Answers are memoised for a minute because every
  // client with DXY watched asks for the same row on the same poll, and the underlying quote
  // does not move faster than that.
  if (url === '/extquote') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const qs   = new URLSearchParams(req.url.split('?')[1] || '')
    const want = (qs.get('s') || '').split(',').map(s => s.trim()).filter(s => EXT_MARKETS[s]).slice(0, 20)
    if (!want.length) { res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"quotes":{}}'); return }
    ;(async () => {
      const quotes = {}
      await Promise.all(want.map(async (sym) => {
        const hit = extQuoteCache.get(sym)
        if (hit && Date.now() - hit.at < EXT_QUOTE_TTL) { quotes[sym] = hit.q; return }
        try {
          const r = await fetch(extChartUrl(extYahoo(sym)), {
            headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000),
          })
          if (!r.ok) return
          const q = parseChart(await r.json())
          // A symbol that answers with no series is left OUT of the reply rather than sent as
          // a zero. The row then shows a dash, which is the truth: we do not know its price.
          if (q) { extQuoteCache.set(sym, { at: Date.now(), q }); quotes[sym] = q }
        } catch { /* leave it out */ }
      }))
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' })
         .end(JSON.stringify({ quotes }))
    })()
    return
  }

  // ── Off-exchange token prices (HyperEVM, via GeckoTerminal) ────────────────────
  // Tokens held outside Hyperliquid's spot book, typed into the Spot tab by hand. The client
  // names contract ADDRESSES — validated as 0x-hex before they go anywhere near a URL — so
  // this cannot be pointed at anything but GeckoTerminal's token endpoint. One minute of
  // cache, shared by every client, because GeckoTerminal allows about thirty calls a minute
  // and the same NEST row is asked for by everyone who holds it. src/offex.js has the why.
  if (url === '/markets-revenue') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const qs   = new URLSearchParams(req.url.split('?')[1] || '')
    const sym  = String(qs.get('sym') || '').toUpperCase().slice(0, 24)
    const type = qs.get('type') === 'fees' ? 'fees' : 'revenue'
    // pm2 runs several workers and each loads the revenue table on its own first request: a
    // chart asked of a worker that has not yet (any worker, right after a deploy) must load it
    // rather than answer 404 for a token the page is showing.
    ;(async () => {
      if (!cgData) cgFromDisk()
      if (!llamaData) await llamaRefresh()
      const tok = llamaData && cgData ? verifyRevenue(llamaData.bySym, cgData.top).bySym[sym] : null
      if (!tok?.slugs?.length) { res.writeHead(llamaData && cgData ? 404 : 503, { 'Content-Type': 'application/json' }).end('{"points":null}'); return }
      return revHistory(tok.slugs, type)
      .then(points => res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=900' })
        .end(JSON.stringify({ sym, type, name: tok.name, points })))
      .catch(() => res.writeHead(502, { 'Content-Type': 'application/json' }).end('{"points":null}'))
    })()
    return
  }

  // ── /pf-closes?src=mixed&coins=HYPE,xyz:NVDA: the daily closes the server already keeps, in a
  // price mode — so the asset rows and the backtest of a featured portfolio's markets are read
  // from here in ONE request, not fetched per market from Hyperliquid by every visitor. A
  // market the server does not keep, or whose outside history is not cached yet, is ABSENT: the
  // page fetches that one itself, as before.
  if (url === '/pf-closes') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const qs = new URLSearchParams(req.url.split('?')[1] || '')
    const mode = PF_MODES.includes(qs.get('src')) ? qs.get('src') : 'hl'
    const kept = new Set(coinsOf(pfRead()))
    const want = String(qs.get('coins') || '').split(',').map(s => s.trim()).filter(c => /^[A-Za-z0-9:@._/-]{1,40}$/.test(c) && kept.has(c)).slice(0, 40)
    const out = {}
    for (const c of want) {
      const s = pfModeSeries(c, mode)
      if (!s?.pts?.length) continue
      // With its funding by day, and where Hyperliquid's history starts (no funding before).
      const f = mode === 'tv' || c.startsWith('@') ? null : pffRead(c)
      out[c] = { ...s, funding: f?.days?.length ? { days: f.days, from: pfcRead(c)?.closes?.[0]?.[0] ?? null } : null }
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600' }).end(JSON.stringify({ src: mode, closes: out }))
    return
  }

  if (url === '/pf-history') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const qs = new URLSearchParams(req.url.split('?')[1] || '')
    const src = qs.get('src'), key = src === 'cg' ? String(qs.get('id') || '') : String(qs.get('sym') || '')
    const send = (code, obj, cache = false) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': cache ? 'public, max-age=3600' : 'no-store' }).end(typeof obj === 'string' ? obj : JSON.stringify(obj))
    if (src === 'yahoo' && !isAllowedYahoo(key)) return send(404, { pts: null })
    if (src === 'cg') {
      if (!cgData) cgFromDisk()
      const ids = new Set(Object.values(cgData?.top ?? {}).map(v => v?.id).filter(Boolean))
      if (!ids.has(key)) return send(404, { pts: null })
    }
    if (src !== 'yahoo' && src !== 'cg') return send(400, { pts: null })
    const ck = src + '|' + key, hit = pfhCache.get(ck)
    if (hit && Date.now() - hit.at < PFH_TTL) return send(200, hit.body, true)
    ;(src === 'yahoo' ? pfhYahoo(key) : pfhCg(key))
      .then(v => {
        const body = JSON.stringify({ src, key, ...v })
        if (pfhCache.size > 500) pfhCache.clear()
        pfhCache.set(ck, { at: Date.now(), body })
        send(200, body, true)
      })
      .catch(() => send(502, { pts: null }))
    return
  }

  // A person's own action on a paper account a server bot is running (src/paper.js setPaperRemote):
  // applied here by the same engine, with prices for the coin it names and what the account holds.
  if (url === '/paper/op') {
    const send = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj))
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    ;(async () => {
      const b = await readJson(req, 64_000)
      if (!b || !/^[a-z0-9]{1,40}$/.test(String(b.slot ?? ''))) return send(400, { ok: false, error: 'bad request' })
      try {
        const named = typeof b.args?.[1] === 'string' && b.fn === 'paperOrder' ? [b.args[1]] : typeof b.args?.[0] === 'string' ? [b.args[0]] : []
        const held = paperHost.withStore(b.secret, b.slot, null, (P) => [...P.paperStore().positions.map(p => p.coin), ...P.paperStore().orders.map(o => o.coin)])
        const post = async (body) => {
          const r = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) })
          if (!r.ok) throw new Error('HTTP ' + r.status)
          return r.json()
        }
        // Only the coin being traded must be priced to act; held ones refresh if they can.
        paperMarket = await marketFor(post, new Set(named), paperMarket)
        if (held.some(c => paperMarket.marks?.[c] == null)) paperMarket = await loadMarket(post, new Set([...named, ...held]), paperMarket).catch(() => paperMarket)
        return send(200, paperHost.op(b.secret, b.slot, b.fn, b.args, paperMarket))
      } catch (e) { return send(503, { ok: false, error: e.message }) }
    })()
    return
  }

  if (url === '/paper/sync') {
    const send = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj))
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    ;(async () => {
      // The first sync of a device carries every paper account it has: a few MB at most.
      const b = await readJson(req, 9_000_000)
      if (!b) return send(400, { ok: false, error: 'bad request' })
      try {
        const r = paperHost.sync({ secret: b.secret, client: b.client, hold: b.hold ?? null, release: !!b.release, seen: b.seen ?? {}, push: b.push ?? {} })
        return send(r.ok ? 200 : 400, r)
      } catch (e) { return send(503, { ok: false, error: e.message }) }
    })()
    return
  }

  if (url === '/portfolios-data' || url === '/portfolios-data/save' || url === '/portfolios-data/delete') {
    const send = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj))
    if (url === '/portfolios-data') {
      if (req.method !== 'GET') { res.writeHead(405).end(); return }
      // `perf` carries only the cards the cached prices can answer for. A portfolio missing
      // from it is one the browser still works out itself — see src/pfgallery.js.
      const mode = new URLSearchParams(req.url.split('?')[1] || '').get('src') || 'hl'
      let perf = {}, asOf = 0
      try { const b = pfPerfNow(mode); perf = b.perf; asOf = b.at } catch (e) { console.warn('[portfolios] perf failed:', e.message) }
      return send(200, { portfolios: pfRead(), perf, asOf, src: PF_MODES.includes(mode) ? mode : 'hl' })
    }
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    ;(async () => {
      const ok = await devPinOk(req.headers['x-lb-pin'])
      if (ok === null) return send(503, { error: 'could not check the PIN right now' })
      if (!ok) return send(403, { error: 'forbidden' })
      const b = await readJson(req)
      if (!b) return send(400, { error: 'bad request' })
      let list = pfRead()
      if (url === '/portfolios-data/save') {
        const p = cleanPortfolio(b.portfolio)
        if (!p) return send(400, { error: 'not a portfolio: it needs a name and at least one holding with a weight' })
        const next = upsertFeatured(list, p)
        if (!next) return send(409, { error: 'the featured list is full' })
        list = next
      } else {
        const id = String(b.id ?? '')
        if (!list.some(x => x.id === id)) return send(404, { error: 'no such portfolio' })
        list = list.filter(x => x.id !== id)
      }
      try { mkdirSync(dirname(PF_FILE), { recursive: true }); writeAtomic(PF_FILE, JSON.stringify({ portfolios: list })) }
      catch { return send(500, { error: 'could not save' }) }
      pfCache = null
      pfPerfBy.clear()
      return send(200, { portfolios: list })
    })()
    return
  }

  if (url === '/outlook-log') {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    ;(async () => {
      const sub = cleanSubmission(await readJson(req, 2_000))
      if (!sub) return res.writeHead(400).end()
      // Most main-dex calls are already in, logged by the server itself (oraclelogger.js): answer
      // those from memory rather than lock and rewrite the file to learn it was a duplicate.
      if (hasEntry(olLoad(), sub, Date.now())) return res.writeHead(204).end()
      const px = Number((await olMidsFor([sub.coin]))[sub.coin])
      if (!(px > 0)) return res.writeHead(422).end()      // no price for it here: not logged
      olLocked(log => addEntry(log, sub, px, Date.now()))
      res.writeHead(204).end()
    })().catch(() => { try { res.writeHead(500).end() } catch {} })
    return
  }

  // The Trade Journal: the Oracle's call at each trade's entry. ?h=24&q=COIN:t,COIN:t (up to 60).
  // Public data, read-only: the same log /outlook-record grades.
  if (url === '/outlook-at') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const q = new URL(req.url, 'http://x').searchParams
    const hours = Number(q.get('h'))
    if (!OL_HOURS.includes(hours)) { res.writeHead(400).end(); return }
    const asks = String(q.get('q') ?? '').split(',').filter(Boolean).slice(0, 60).map(x => {
      const i = x.lastIndexOf(':')
      return { coin: x.slice(0, i), t: Number(x.slice(i + 1)) }
    }).filter(a => a.coin && a.coin.length <= 40 && Number.isFinite(a.t))
    const log = olLoad()
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' })
      .end(JSON.stringify({ calls: asks.map(a => callAt(log, a.coin, hours, a.t)) }))
    return
  }

  if (url === '/outlook-record') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const q = new URL(req.url, 'http://x').searchParams
    const coin = String(q.get('coin') ?? ''), hours = Number(q.get('h'))
    if (!cleanSubmission({ coin, hours, score: 0, sigma: 0.01 }) || !OL_HOURS.includes(hours)) { res.writeHead(400).end(); return }
    olGradeNow()
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' }).end(JSON.stringify(recordOf(olLoad(), coin, hours)))
    return
  }

  if (url === '/agents-data') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    let body = null
    try { body = readFileSync(agentRunner.summaryFile, 'utf8') } catch {}
    // Not yet: the arena's first run is a minute after a start. Unknown, not empty.
    if (!body) { res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('{"agents":null}'); return }
    // Rekt-01 out of the arena (its "Enter the arena" setting off) is shown to dev mode only.
    if (!body.includes('"hidden":true')) { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30' }).end(body); return }
    ;(async () => {
      const dev = req.headers['x-lb-pin'] ? await devPinOk(req.headers['x-lb-pin']) === true : false
      let out = body
      if (!dev) { try { const j = JSON.parse(body); j.agents = j.agents.filter(a => !a.hidden); out = JSON.stringify(j) } catch {} }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' }).end(out)
    })()
    return
  }

  // Rekt-01's settings: "its settings should be only changeable by users with dev mode on".
  if (url === '/agents-config') {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    const send = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj))
    ;(async () => {
      const ok = await devPinOk(req.headers['x-lb-pin'])
      if (ok === null) return send(503, { error: 'could not check the PIN right now' })
      if (!ok) return send(403, { error: 'dev mode only' })
      const b = await readJson(req)
      if (!b?.config || typeof b.config !== 'object') return send(400, { error: 'bad request' })
      try { return send(200, { ok: true, config: agentRunner.saveConfig(b.config) }) }
      catch (e) { return send(500, { error: e.message }) }
    })()
    return
  }

  // Rekt-01's controls: start, pause, stop, restart, clear its track. Dev mode only, like its settings.
  if (url === '/agents-control') {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    const send = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj))
    ;(async () => {
      const ok = await devPinOk(req.headers['x-lb-pin'])
      if (ok === null) return send(503, { error: 'could not check the PIN right now' })
      if (!ok) return send(403, { error: 'dev mode only' })
      const b = await readJson(req)
      let config
      try { config = agentRunner.control(String(b?.action ?? '')) } catch (e) { return send(400, { error: e.message }) }
      // Applied now when this worker holds the lease and is not mid-run; otherwise within a minute.
      try { await agentRunner.tick() } catch {}
      return send(200, { ok: true, config })
    })()
    return
  }

  // ── /paper-view: a paper account visited like a real one (src/paperview.js) ──────────────
  //   GET  /paper-view?name=…   the account behind a board name: positions, orders, every trade
  //   POST /paper-view/link     its owner's app: { name, boardSecret, ownerSecret, slot }
  if (url === '/paper-view' || url === '/paper-view/link') {
    const send = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj))
    if (url === '/paper-view') {
      if (req.method !== 'GET') { res.writeHead(405).end(); return }
      const r = paperViews().view(new URL(req.url, 'http://x').searchParams.get('name')?.slice(0, 64) ?? '')
      return send(r.ok ? 200 : r.code, r)
    }
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    ;(async () => {
      const b = await readJson(req)
      if (!b) return send(400, { ok: false, error: 'bad request' })
      try {
        const r = paperViews().link({ name: String(b.name ?? '').slice(0, 64), boardSecret: String(b.boardSecret ?? ''), ownerSecret: String(b.ownerSecret ?? ''), slot: String(b.slot ?? '') })
        return send(r.ok ? 200 : r.code, r)
      } catch (e) { return send(503, { ok: false, error: e.message }) }
    })()
    return
  }

  // ── /paper-board: the paper leaderboard, as the app reads it (src/paperboard.js) ──────────
  // hliq-strat keeps the posted rows (/api/leaderboard/paper, which nginx sends straight there);
  // this adds the arena agents and leaves quiet accounts off. Here rather than in server.js so
  // shipping it never restarts a bot. Posting, hiding and removing still go to /api.
  if (url === '/paper-board' || url === '/paper-board/one') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const send = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj))
    const q = new URL(req.url, 'http://x').searchParams
    const pin = req.headers['x-lb-pin'] ? { 'x-lb-pin': String(req.headers['x-lb-pin']).slice(0, 200) } : {}
    let board = null
    try { board = JSON.parse(readFileSync(agentRunner.boardFile, 'utf8')) } catch {}
    const agents = (board?.agents ?? []).filter(a => !a.hidden)
    ;(async () => {
      if (url === '/paper-board/one') {
        const name = String(q.get('name') ?? '').slice(0, 64)
        if (isAgentName(name)) {
          const a = agents.find(x => x.row.name.toLowerCase() === name.trim().toLowerCase())
          if (!a) return send(404, { error: 'no such paper account' })
          const since = Number(q.get('since') ?? 0) || 0
          return send(200, { ok: true, row: a.row, fills: a.fills.filter(x => x.time > since), simulated: true, agent: true })
        }
        try {
          const r = await fetch(`http://127.0.0.1:${API_PORT}/api/leaderboard/paper/one?${q}`, { headers: pin })
          return send(r.status, await r.json())
        } catch { return send(502, { error: 'paper board unreachable' }) }
      }
      let posted
      try {
        const r = await fetch(`http://127.0.0.1:${API_PORT}/api/leaderboard/paper`, { headers: pin })
        if (!r.ok) throw new Error()
        posted = await r.json()
      } catch {
        // Not "the agents are the whole board": the people's rows are unknown, so say so.
        return send(502, { error: 'paper board unreachable' })
      }
      const { rows, quiet } = paperBoard(posted.rows, agents.map(a => a.row), Date.now())
      return send(200, { rows, quiet, simulated: true, updatedAt: posted.updatedAt ?? Date.now() })
    })()
    return
  }

  // ── /lb-series?board=real|popular|paper: the leaderboard's mini chart (src/lbchart.js) ─────
  // One % line per account (src/lbseries.js). Popular: from the portfolio its own round already
  // fetches. Real: a round of its own over the board's wallets, paced gentler than Popular's, at
  // most every fifteen minutes and only while someone is looking. Paper: from the stores this
  // server already holds (linked accounts and the agents; src/paperview.js), no Hyperliquid call.
  // ── /whale-flows: Research → Whale Flows (src/flowsview.js) ─────────────────────────────────
  // The Trade tab's suggestion (src/tradesuggest.js): this market's open interest over the last
  // three days, and the Oracle's newest calls on it. Public market data, read-only, no address.
  if (url === '/coin-pulse') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const coin = String(new URL(req.url, 'http://x').searchParams.get('coin') ?? '')
    if (!coin || coin.length > 40 || !/^[A-Za-z0-9:@._/-]+$/.test(coin)) { res.writeHead(400).end(); return }
    oipFromDisk()
    const now = Date.now(), log = olLoad()
    // The newest call up to 12 hours old, with its time. callAt() allows one cadence slot (five
    // hours for a 24h call), which is right for "what did it say when I traded" but too tight for
    // "what does it say now": the logger cycles ~370 markets and the builder-dex ones come round
    // less often, so oil's 24h call was seven hours old and the card said there was none.
    const oracle = {}
    for (const h of [1, 4, 24]) {
      let best = null
      for (const e of log.entries) if (e.coin === coin && e.hours === h && e.t <= now && now - e.t <= 12 * 3600e3 && (!best || e.t > best.t)) best = e
      oracle['h' + h] = best ? { t: best.t, score: best.score, lean: best.lean } : null
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' })
      .end(JSON.stringify({ coin, at: oipData?.at ?? null, oi: seriesFor(oipData, coin), oracle }))
    return
  }

  if (url === '/whale-flows') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    flowsFromDisk()
    // null, not empty rows: "the first round has not run" is not "nobody moved anything".
    if (!flowsData) { flowsRefresh(); return res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('{"hl":null,"btc":null}') }
    flowsBody ??= JSON.stringify(flowsPayload(flowsData))
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' }).end(flowsBody)
    return
  }

  if (url === '/lb-series') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const send = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj))
    const board = new URL(req.url, 'http://x').searchParams.get('board')
    if (board === 'popular') {
      if (!popData?.series) popFromDisk()
      if (!popData || Date.now() - popData.at > POP_TTL) popRefresh()
      return popData?.series ? send(200, { at: popData.at, series: popData.series }) : send(503, { series: null })
    }
    if (board === 'real') {
      ;(async () => {
        const pin = req.headers['x-lb-pin'] ? String(req.headers['x-lb-pin']).slice(0, 200) : null
        const dev = pin ? (await devPinOk(pin)) === true : false
        lbsFromDisk()
        // A PIN-holder's first look: a round that can see the hidden wallets, once.
        if (dev && lbsData && !lbsData.pinned) lbsRefresh(pin, true)
        else if (!lbsData || Date.now() - lbsData.at > LBS_TTL) lbsRefresh(dev ? pin : null)
        if (!lbsData) return send(503, { series: null })
        const pub = new Set(lbsData.pub ?? [])
        // A round from before `pub` existed only ever saw the public board.
        const series = dev || !lbsData.pub ? lbsData.series : Object.fromEntries(Object.entries(lbsData.series).filter(([a]) => pub.has(a)))
        return send(200, { at: lbsData.at, series })
      })()
      return
    }
    if (board === 'paper') {
      ;(async () => {
        // Hidden rows only to a PIN-holder, as on the board itself; a memo for each.
        const pin = req.headers['x-lb-pin'] ? String(req.headers['x-lb-pin']).slice(0, 200) : null
        const dev = pin ? (await devPinOk(pin)) === true : false
        paperSeriesMemo ??= {}
        const memo = paperSeriesMemo[dev ? 'dev' : 'pub']
        if (memo && Date.now() - memo.at < 60_000) return send(200, memo)
        let names = []
        try { const r = await fetch(`http://127.0.0.1:${API_PORT}/api/leaderboard/paper`, { headers: dev ? { 'x-lb-pin': pin } : {} }); if (r.ok) names = ((await r.json()).rows ?? []).map(x => x.name) } catch {}
        try { names.push(...(JSON.parse(readFileSync(agentRunner.boardFile, 'utf8')).agents ?? []).filter(a => dev || !a.hidden).map(a => a.row?.name)) } catch {}
        const series = {}
        for (const n of names.filter(Boolean)) { const v = paperViews().view(n, { hidden: dev }); if (v.ok) { const s = paperMetricsAll(v.store); if (Object.keys(s).length) series[n.toLowerCase()] = s } }
        return send(200, (paperSeriesMemo[dev ? 'dev' : 'pub'] = { at: Date.now(), series }))
      })()
      return
    }
    return send(400, { error: 'board must be real, popular or paper' })
  }

  if (url === '/lb-known') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const send = () => {
      // null, not {}: "not loaded yet" is not "none of them trade".
      if (!popData?.rows) return res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"rows":null}')
      popBody ??= JSON.stringify({ at: popData.at, rows: popData.rows })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' }).end(popBody)
    }
    const stale = !popData || Date.now() - popData.at > POP_TTL
    if (stale) popFromDisk()
    if (popData?.rows) { if (Date.now() - popData.at > POP_TTL) popRefresh(); return send() }
    popRefresh().then(send)
    return
  }

  if (url === '/macro-data') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const send = () => {
      if (!macroHasData(macroRaw)) return res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"items":null}')
      macroBody ??= JSON.stringify(buildMacro(macroRaw))
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' }).end(macroBody)
    }
    const stale = !macroRaw || Date.now() - macroRaw.at > MACRO_TTL
    if (stale) macroFromDisk()
    if (macroHasData(macroRaw)) { if (stale) macroRefresh(); return send() }     // stale data refreshes behind
    macroRefresh().then(send)
    return
  }

  if (url === '/markets-exchanges') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const send = () => {
      if (!llamaData?.dexes && !cexData) return res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"dex":null,"cex":null}')
      // null, not [], for a half that has not loaded: the page says so instead of "none".
      exBody ??= JSON.stringify({ dex: llamaData?.dexes ?? null, cex: cexData?.rows ?? null, shares: cexShares, at: llamaData?.at ?? null, cexAt: cexData?.at ?? null, source: 'DefiLlama' })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' }).end(exBody)
    }
    const waits = []
    if (!cexData || Date.now() - cexData.at > LLAMA_TTL) waits.push(cexRefresh())
    if (!llamaData || Date.now() - llamaData.at > LLAMA_TTL) waits.push(llamaRefresh())
    if (llamaData?.dexes && cexData) return send()          // stale halves refresh behind
    Promise.all(waits).then(send)
    return
  }

  if (url === '/markets-meta') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const send = () => {
      const body = metaJson()
      return body
        ? res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' }).end(body)
        // Unknown, not empty: the page shows dashes and says revenue did not load.
        : res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"revenue":null}')
    }
    // CoinGecko takes minutes to fetch politely; never make a visitor wait for it.
    // Pick up what another worker fetched — cheap, and the reason a worker is not left at 503.
    if (!cgData || Date.now() - cgData.at > CG_TTL) cgFromDisk()
    if (!cgData || Date.now() - cgData.at > CG_TTL) cgRefresh()
    if (!secData || Date.now() - secData.at > SEC_TTL) secFromDisk()
    if (!secData || Date.now() - secData.at > SEC_TTL) secRefresh()
    if (llamaData && Date.now() - llamaData.at < LLAMA_TTL) return send()
    if (llamaData) { llamaRefresh(); return send() }       // stale: serve it, refresh behind
    llamaRefresh().then(send)
    return
  }

  if (url === '/offexprice') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const qs   = new URLSearchParams(req.url.split('?')[1] || '')
    // ?find=<addr> — which supported network it trades on (DexScreener, across chains). The
    // add sheet asks this when HyperEVM has no market for a pasted address.
    const find = normAnyAddr(qs.get('find') || '')
    if (find) {
      ;(async () => {
        const hit = offexFindCache.get(find)
        let net = hit && Date.now() - hit.at < OFFEX_FIND_TTL ? hit.net : undefined
        if (net === undefined) {
          try {
            const r = await fetch(dsFindUrl(find), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) })
            if (r.ok) { net = pickNetwork(await r.json(), find); offexFindCache.set(find, { at: Date.now(), net }) }
          } catch {}
          if (offexFindCache.size > 2000) offexFindCache.clear()
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ net: net ?? null }))
      })()
      return
    }
    // ?n=<network> — one of src/offex.js NETWORKS, anything else is HyperEVM. Never put in a
    // URL as typed: it only ever selects an id from that table.
    const net  = normNet(qs.get('n'))
    // Validated in the shape `net` uses: 0x hex, or a base58 mint on Solana (case kept).
    const want = [...new Set((qs.get('a') || '').split(',').map(a => normTokenAddr(net, a)).filter(Boolean))].slice(0, OFFEX_MAX)
    if (!want.length) { res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"prices":{}}'); return }
    ;(async () => {
      const prices = {}
      const stale  = []
      for (const a of want) {
        const hit = offexCache.get(quoteKey(net, a))
        if (hit && Date.now() - hit.at < OFFEX_TTL) { if (hit.t) prices[a] = hit.t }
        else stale.push(a)
      }
      if (stale.length) {
        try {
          // GeckoTerminal AND DexScreener, deepest pool wins — GeckoTerminal alone priced
          // EAGLE from an empty pool 40% under its real market. See src/offex.js.
          const { quotes: got, ok, both } = await fetchQuotes(stale, async (u) => {
            const r = await fetch(u, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) })
            if (!r.ok) throw new Error(String(r.status))
            return r.json()
          }, net)
          if (ok) {
            for (const a of stale) {
              const prev = offexCache.get(quoteKey(net, a))?.t ?? null
              // With one source down, the deeper of (what it just said, what we last knew)
              // wins — otherwise EAGLE flips between its real pool and an empty one each time
              // DexScreener blinks. And a half answer is kept only briefly, so the next poll
              // asks both again.
              const t = both ? (got[a] ?? null) : pickDeepest(prev, got[a] ?? null)
              offexCache.set(quoteKey(net, a), { at: both ? Date.now() : Date.now() - OFFEX_TTL + 10_000, t })
              if (t) prices[a] = t
            }
          }
          // When BOTH sources fail, nothing is cached: the next poll asks again rather than
          // holding a "no price" for a minute because the price services hiccupped once.
        } catch { /* leave them out — the row shows a dash, which is the truth */ }
        if (offexCache.size > 2000) offexCache.clear()
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' })
         .end(JSON.stringify({ prices }))
    })()
    return
  }

  // ── External market series, for the compare chart ────────────────────────────
  // /extquote hands back one window — the 24 hours the Watch row reports. The compare chart
  // has seven timeframe pills, and a market that could only answer one of them dropped off
  // the chart as soon as anyone pressed 1M. This answers any of them.
  //
  // Same shape as Hyperliquid's candleSnapshot rows, {t, c}, because that is what
  // computeCompare reads: the client puts a coin and a market into the same map and the
  // chart cannot tell which is which. Same whitelist too — the client names a market and a
  // timeframe, never a URL.
  if (url === '/extcandles') {
    if (req.method !== 'GET') { res.writeHead(405).end(); return }
    const qs   = new URLSearchParams(req.url.split('?')[1] || '')
    const tf   = (qs.get('tf') || '1D').trim()
    const want = (qs.get('s') || '').split(',').map(s => s.trim()).filter(s => EXT_MARKETS[s]).slice(0, 20)
    if (!want.length || !EXT_TF[tf]) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"series":{}}'); return
    }
    ;(async () => {
      const series = {}
      const ttl = EXT_SERIES_TTL[tf] ?? EXT_SERIES_TTL_DEFAULT
      await Promise.all(want.map(async (sym) => {
        const key = sym + '|' + tf
        const hit = extSeriesCache.get(key)
        if (hit && Date.now() - hit.at < ttl) { series[sym] = hit.pts; return }
        try {
          const r = await fetch(extChartUrlTf(extYahoo(sym), tf), {
            headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000),
          })
          if (!r.ok) return
          const pts = parseSeries(await r.json(), tf)
          // An EMPTY series is cached like any other: over a weekend the dollar index really
          // has no ticks in the last 24 hours, and re-asking Yahoo every minute for an answer
          // that cannot change until Monday is a fetch nobody needs. It is still sent, so the
          // client can say "closed" rather than "loading" forever.
          extSeriesCache.set(key, { at: Date.now(), pts })
          series[sym] = pts
        } catch { /* leave it out: absent means unknown, empty means shut */ }
      }))
      if (extSeriesCache.size > 400) extSeriesCache.clear()
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' })
         .end(JSON.stringify({ series }))
    })()
    return
  }

  // / is the landing page; the app lives at /app (see landing.html for who gets redirected
  // past it). /app is not a file, so the navigation fallback below serves it index.html —
  // that is the whole of the app's route. /app/ is sent to /app so the page has one URL.
  if (url === '/app/') {
    const qs = req.url.slice(url.length)
    res.writeHead(301, { Location: '/app' + qs }).end()
    return
  }
  if (url === '/index.html') {
    res.writeHead(301, { Location: '/app' }).end()
    return
  }

  // /markets — every Hyperliquid asset ranked (markets.html). Public, like the landing.
  if (url === '/markets/') {
    res.writeHead(301, { Location: '/markets' + req.url.slice(url.length) }).end()
    return
  }
  if (url === '/markets') return serveFile(res, join(DIST, 'markets.html'))
  // /portfolios — build a basket and backtest it (portfolio.html). Public, like /markets.
  if (url === '/portfolios/') {
    res.writeHead(301, { Location: '/portfolios' + req.url.slice(url.length) }).end()
    return
  }
  if (url === '/portfolios') return serveFile(res, join(DIST, 'portfolio.html'))

  // Static files — never outside dist/.
  //
  // join() resolves "..", so a path could climb out of dist/ and be served from anywhere this
  // process can read. A path that does not land inside DIST is refused, however it is spelled.
  const candidate = join(DIST, url === '/' ? 'landing.html' : url)
  if (candidate !== DIST && !candidate.startsWith(DIST + sep)) { res.writeHead(404).end(); return }
  // A FILE, not just a path that exists: join() drops a trailing slash, so "/assets/" passed the
  // old check as the assets DIRECTORY, and reading it threw EISDIR with no handler — one request
  // took the process down.
  let isFile = false
  try { isFile = statSync(candidate).isFile() } catch {}
  if (isFile) return serveFile(res, candidate)

  // SPA fallback — but ONLY for real navigations. Returning index.html with a 200
  // for a missing font/script/image makes the browser download 150KB of HTML and
  // then fail to parse it (Chrome reports it as a slow-network font intervention).
  // Sec-Fetch-Dest tells us what the request is for; clients that omit it (curl,
  // old browsers) fall back to "does the path look like a file?".
  // /app is the app's own route and is answered unconditionally. A page load that the
  // service worker re-fetches can arrive with Sec-Fetch-Dest: empty rather than document, and
  // judging /app by that header 404'd the whole app on the day it moved there from / (which
  // never hit this branch, being a real file). Sec-Fetch-Mode: navigate counts for the same reason.
  if (url === '/app') return serveFile(res, join(DIST, 'index.html'))
  const dest = req.headers['sec-fetch-dest']
  const isNavigation = req.headers['sec-fetch-mode'] === 'navigate' || (dest
    ? dest === 'document'
    : !/\.[a-z0-9]{2,8}$/i.test(url))

  if (!isNavigation) { res.writeHead(404).end(); return }
  serveFile(res, join(DIST, 'index.html'))
// Loopback only. nginx is the way in, with TLS; nothing should reach this port from outside.
}).listen(PORT, LISTEN_HOST, () => {
  console.log(`Insolvent Trade — serving on http://${LISTEN_HOST}:${PORT}`)
})
