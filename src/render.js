import { hlInfo as _hlInfo } from './hlbudget.js'
import { accountHealth, healthClass, approxHealth } from './health.js'
import { mtmDelta, mtmCarry } from './mtmbridge.js'
import { groupTrades, countTrades } from './tradegroup.js'
import { levOf, levLabel } from './levlog.js'
import { monthNotesHtml, dayNotesHtml, noteDays, loadNotes, hydrateImages } from './calnotes.js'
import { panelHtml as calChartPanel, drawMonthChart, drawDayChart, chartData as monthChartData,
         accumSeries as monthAccumSeries, maxDrawdown as curveDrawdown,
         monthBounds, dayBounds, MONTH as CHART_MONTH, DAY as CHART_DAY } from './monthchart.js'
import { fmtUSD, fmtPrice, fmtSize, fmtPnL, fmtPct, fmtCompact, fmtTime, esc, isSpotCoin } from './format.js'
import { pairTrades, drawdownFor } from './drawdown.js'
import { maxRunupUsd } from './runup.js'
import { partRoe, fmtRoe } from './roe.js'
import { pnlCurveFactor } from './pfnet.js'
import { aggregateFillsByCoin, coinLabel } from './api.js'
import { renderOverviewChart } from './charts.js'
import { aggregatePosGroup, groupPositions, posHealthPct, posSideOf } from './posgroup.js'
import { posCmp, ordCmp, ordSideCmp, POS_FIRST_DIR, ORD_FIRST_DIR, featuredMember } from './sortrules.js'
import { groupOrders, aggregateOrderGroup, nearestAwayPct, ORDER_KIND_LABEL,
         expectedPnl, groupExpectedPnl } from './ordergroup.js'
import { setLedgerPeers, isPeerTransfer, isPeerMirror, peerRoute, peerAmount } from './ledgerpeers.js'
export { setLedgerPeers, isPeerTransfer, isPeerMirror, peerRoute, peerAmount }

// Outcome-aware coin label: resolves prediction-market "#N"/"+N" codes to their
// market name + side via main.js's ocTokenMap (window._ocCoinLabel). Falls back to
// the plain HIP-3-stripped label. Use this for any user-facing coin name.
function _lbl(coin) {
  // Spot markets arrive as an index, "@107", which names nothing to a reader. Only
  // main.js holds the map that resolves one to a ticker, so ask it rather than keeping a
  // second copy of that table here. Falls through when it cannot answer -- an index is
  // still better than a blank.
  if (typeof coin === 'string' && coin.charCodeAt(0) === 64 && typeof window !== 'undefined') {
    const spot = window._spotLabel?.(coin)
    if (spot) return spot
  }
  return (typeof window !== 'undefined' && window._ocCoinLabel) ? window._ocCoinLabel(coin) : coinLabel(coin)
}

// Time of day for a calendar row. The day is already known from the cell that was
// clicked, so the date would be noise -- the hour and minute are the new information.
const _calTime = (ms) => !ms ? '' : new Date(ms).toLocaleTimeString(undefined,
  { hour: '2-digit', minute: '2-digit' })
// Escape for a single-quoted JS string inside a double-quoted HTML onclick attr.
const _jss = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;')

// dir-badge colour. Closes stay yellow (dir-close); OPENS are coloured by side —
// long = green, short = red. A flip ("Long > Short") is coloured by its NEW side.
function _dirBadgeCls(dir) {
  const d = (dir || '').toLowerCase()
  if (d.includes('close')) return 'dir-close'          // close long / close short → yellow
  const side = d.includes('>') ? d.split('>').pop() : d // flip → colour by resulting side
  if (side.includes('short')) return 'dir-short'        // open short → red
  if (side.includes('long'))  return 'dir-long'         // open long → green
  return 'dir-close'                                    // settlement / other → neutral
}

// Overview hero chart period/type + cached data for the switchers
let _ovPeriod = 'week'
let _ovChartType = 'value'   // 'value' | 'accumulated' | 'realized'
let _ovHead = null           // the Equity headline as rendered, so switching back restores it
let _ovPortfolio = []
let _ovFills = []
// 'positions' | 'orders' | 'spot' | 'outcomes', shown one at a time — and remembered, like
// the sort below it. A tab that resets on every refresh is the same annoyance twice.
let _ovPosTab = (() => {
  try {
    const v = localStorage.getItem('ovPosTab')
    return ['positions', 'orders', 'spot', 'outcomes'].includes(v) ? v : 'positions'
  } catch { return 'positions' }
})()
let _ovPosBody = ''
let _ovOrdBody = ''
/**
 * Sort choices survive a reload.
 *
 * Mobile has done this since it shipped (mobPosSortBy / mobPosSortDir in localStorage) and
 * desktop simply never did, so every refresh threw the reader back to PnL-descending — most
 * annoying for the person who sorts by Market or by Liq. Price precisely because they are
 * watching one thing across reloads.
 *
 * Wrapped: localStorage throws in a private window with site data blocked, and a sort
 * preference is not worth taking the panel down for.
 */
const _ovSortLoad = (k, dflt) => {
  try { return localStorage.getItem(k) ?? dflt } catch { return dflt }
}
const _ovSortLoadDir = (k, dflt = POS_FIRST_DIR) => {
  try { const v = parseInt(localStorage.getItem(k) ?? String(dflt), 10); return v === 1 ? 1 : -1 } catch { return dflt }
}
function _ovSortSave(keyName, dirName, key, dir) {
  try {
    if (key == null) localStorage.removeItem(keyName)
    else localStorage.setItem(keyName, key)
    localStorage.setItem(dirName, String(dir))
  } catch {}
}

let _ovPosSortKey = _ovSortLoad('ovPosSortBy', 'pnl')   // default: unrealized PnL, ▼ lowest first, as the phone opens
let _ovPosSortDir = _ovSortLoadDir('ovPosSortDir')
let _ovPosData = null                          // { positions, allMids, tpslMap } for re-sort without full re-render
let _ovOrdSortKey = _ovSortLoad('ovOrdSortBy', 'market')   // default: coin A→Z, as the phone opens
let _ovOrdSortDir = _ovSortLoadDir('ovOrdSortDir', ORD_FIRST_DIR)
let _ovOrdData = null                          // { orders, allMids } for re-sort without full re-render
const _ovExpanded = new Set()   // sanitized coin ids whose action row is open (survives re-renders)
const _OV_PERIOD_KEY = { '1D': 'day', '1W': 'week', '1M': 'month', 'All': 'allTime' }
// The hero's caption used to read "· today" whatever range was selected, and the range
// DEFAULTS to a week — so the headline change was a week's and the line under it said today.
// On a phone that is the same card the mobile view labels "today" for real, so rotating it
// looked like the same period reporting two different numbers.
const _OV_PERIOD_LABEL = { day: 'today', week: 'this week', month: 'this month', allTime: 'all time' }

// ─── SORT / EXPAND STATE ─────────────────────────────────────────────────────
let _tradesPage = 0
let _lastUnrealPnl  = null
let _ordSortKey  = null, _ordSortDir  = 1
let _mPosSortKey = 'pnl', _mPosSortDir = POS_FIRST_DIR
let _mOrdSortKey  = 'coin', _mOrdSortDir  = ORD_FIRST_DIR

export function setSortOrd(key) {
  if (_ordSortKey === key) _ordSortDir *= -1
  else { _ordSortKey = key; _ordSortDir = 1 }
}
export function setSortMPos(key) {
  if (_mPosSortKey === key) _mPosSortDir *= -1
  else { _mPosSortKey = key; _mPosSortDir = POS_FIRST_DIR }
}
export function setSortMOrd(key) {
  if (_mOrdSortKey === key) _mOrdSortDir *= -1
  else { _mOrdSortKey = key; _mOrdSortDir = ORD_FIRST_DIR }
}
export function setTradesPage(p) { _tradesPage = p }
export function getTradesPage()  { return _tradesPage }

export function renderSummaryCards(fills, perpState) {
  const el = document.getElementById('tradesSummary')
  if (!el) return
  const positions   = perpState?.assetPositions ?? []
  const totalUnreal = positions.reduce((s, p) => s + parseFloat(p.position.unrealizedPnl ?? 0), 0)
  const totalVolume = fills.reduce((s, f) => s + f.notional, 0)
  const totalFees   = fills.reduce((s, f) => s + f.fee, 0)
  const ONE_HOUR_T  = 60 * 60 * 1000
  const tradeWindows = {}
  for (const f of fills.filter(f => f.closedPnl !== 0)) {
    const bucket = Math.floor(f.time / ONE_HOUR_T)
    const key    = `${f.coin}_${bucket}`
    if (!tradeWindows[key]) tradeWindows[key] = { netPnl: 0 }
    tradeWindows[key].netPnl += f.closedPnl - f.fee
  }
  const twList  = Object.values(tradeWindows)
  const winners = twList.filter(w => w.netPnl > 0).length
  const winRate = twList.length > 0 ? (winners / twList.length * 100).toFixed(1) : '—'
  const unreal  = fmtPnL(totalUnreal)
  el.innerHTML = `
    <div class="stat-card"><div class="stat-label">Total Volume</div><div class="stat-value neu">$${fmtCompact(totalVolume)}</div></div>
    <div class="stat-card"><div class="stat-label">Unrealized PnL</div><div class="stat-value ${unreal.cls}">${unreal.text}</div></div>
    <div class="stat-card"><div class="stat-label">Total Fees</div><div class="stat-value neg">-$${fmtUSD(totalFees)}</div></div>
    <div class="stat-card"><div class="stat-label">Win Rate</div><div class="stat-value neu">${winRate}${twList.length > 0 ? '%' : ''}</div></div>`
}

function _sortArrow(key, activeKey, dir) {
  if (key !== activeKey) return `<span style="color:var(--muted);font-size:9px;margin-left:3px;opacity:0.4">^</span>`
  return `<span style="color:var(--accent);font-size:9px;margin-left:3px">${dir === 1 ? '^' : 'v'}</span>`
}
function _thOrd(key, label, activeKey, dir) {
  return `<th style="cursor:pointer;user-select:none" onclick="window.__sortOrders('${key}')">${label}${_sortArrow(key, activeKey, dir)}</th>`
}
function _thMPos(key, label, activeKey, dir) {
  return `<th style="cursor:pointer;user-select:none" onclick="window.__sortMPos('${key}')">${label}${_sortArrow(key, activeKey, dir)}</th>`
}
function _thMOrd(key, label, activeKey, dir) {
  return `<th style="cursor:pointer;user-select:none" onclick="window.__sortMOrd('${key}')">${label}${_sortArrow(key, activeKey, dir)}</th>`
}

// ─── DURATION & STREAK HELPERS ────────────────────────────────────────────────

function computeAvgHoldTime(coinFills) {
  const sorted   = [...coinFills].sort((a, b) => a.time - b.time)
  const durations = []
  const openTimes = { long: [], short: [] }
  for (const f of sorted) {
    const dir = (f.dir ?? '').toLowerCase()
    if      (dir.includes('open long'))        { openTimes.long.push(f.time) }
    else if (dir.includes('open short'))       { openTimes.short.push(f.time) }
    else if (dir.includes('close long')  && openTimes.long.length)  { durations.push(f.time - openTimes.long.shift()) }
    else if (dir.includes('close short') && openTimes.short.length) { durations.push(f.time - openTimes.short.shift()) }
  }
  return durations.length ? durations.reduce((s, d) => s + d, 0) / durations.length : null
}

function fmtDuration(ms) {
  if (!ms || ms <= 0) return '—'
  const mins  = Math.floor(ms / 60000)
  const hours = Math.floor(mins / 60)
  const days  = Math.floor(hours / 24)
  if (days > 0)  return days + 'd ' + (hours % 24) + 'h'
  if (hours > 0) return hours + 'h ' + (mins % 60) + 'm'
  return mins + 'm'
}

export function computeCurrentStreak(fills) {
  const ONE_HOUR = 60 * 60 * 1000
  const windows  = {}
  for (const f of fills.filter(f => f.closedPnl !== 0)) {
    const bucket = Math.floor(f.time / ONE_HOUR)
    const key    = `${f.coin}_${bucket}`
    if (!windows[key]) windows[key] = { time: f.time, netPnl: 0 }
    windows[key].netPnl += f.closedPnl - f.fee
    if (f.time > windows[key].time) windows[key].time = f.time
  }
  const sorted = Object.values(windows).sort((a, b) => b.time - a.time)
  if (!sorted.length) return 0
  const isWin = sorted[0].netPnl > 0
  let streak = 0
  for (const w of sorted) {
    if ((w.netPnl > 0) === isWin) streak++
    else break
  }
  return isWin ? streak : -streak
}

// ─── SKELETON HELPERS ─────────────────────────────────────────────────────────
export function skeletonStatCards(n) {
  return Array.from({ length: n }, () => `
    <div class="stat-card skeleton-card">
      <div class="skeleton-line" style="height:9px;width:45%"></div>
      <div class="skeleton-line" style="height:22px;width:70%;margin-top:2px"></div>
      <div class="skeleton-line" style="height:9px;width:55%;margin-top:2px"></div>
    </div>`
  ).join('')
}

export function skeletonRows(cols, n = 5) {
  const widths = [60, 80, 50, 70, 55, 65, 75]
  return Array.from({ length: n }, (_, row) =>
    `<tr>${Array.from({ length: cols }, (__, col) =>
      `<td><div class="skeleton-line" style="height:11px;width:${widths[(row * cols + col) % widths.length]}%"></div></td>`
    ).join('')}</tr>`
  ).join('')
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────
function portfolioLatest(portfolio, period, key) {
  const entry   = (portfolio ?? []).find(p => p[0] === period)
  const history = entry?.[1]?.[key] ?? []
  const last    = history.at(-1)
  return last ? parseFloat(last[1]) : null
}

// Live unified account value. The portfolio endpoint is HL's own "Portfolio
// Value" but the app only refetches it once a minute — meanwhile uPnL flows
// 1:1 into the unified balance, so add the perp-equity delta since the
// snapshot (_perpAnchor is stamped on the portfolio at fetch time in main.js).
// Last good Portfolio Value, so a momentarily-empty portfolio response doesn't
// swap in a different (double-counting) formula and jolt the displayed equity.
let _lastGoodAcctVal = null

/**
 * The account value the card is currently showing, or null before the first paint.
 *
 * Deliberately the RENDERED figure rather than a re-derivation: the point is for another
 * panel to agree with what the reader can see, and a second computation of "the same" number
 * is how they came to disagree in the first place.
 */
let _shownEquity = null
export function shownAccountValue() { return _shownEquity }

function liveAccountValue(portfolio, perpAcctVal, spotUSDCTotal, livePositions = null) {
  const snap = portfolioLatest(portfolio, 'allTime', 'accountValueHistory')
  if (snap == null) {
    // `perp + spot` double-counts on a unified account (the USDC balance already
    // holds perp equity) — measured $69–$237 too high on real wallets. Falling back
    // to it mid-session is what made the value spike and snap back, so prefer the
    // last good reading.
    //
    // On a COLD START there is no in-memory reading yet: the account card paints in
    // phase 1, but the portfolio snapshot only lands in phase 2b, so every app open
    // showed the double-counted sum for a second or two before settling. Seed from
    // the value persisted for this address last session instead, and if even that is
    // missing fall back to perp equity alone — low rather than inflated, since an
    // over-reported balance is the one that misleads.
    if (_lastGoodAcctVal != null) return _lastGoodAcctVal
    return perpAcctVal
  }
  // By price on what was held when the snapshot was read, when it carries that book. The perp
  // bridge moved on every spot/perp transfer and order reserve, and a detector for each of
  // those never closed the gap; price acting on positions cannot see them. src/mtmbridge.js
  // `_mtm` is the book ADVANCED as positions were seen, so it also carries what closing a
  // position banked; `_mtmBook` is the fixed book a portfolio stamped before that existed.
  const mtm = portfolio?._mtm ? mtmCarry(portfolio._mtm, livePositions)
            : portfolio?._mtmBook ? mtmDelta(portfolio._mtmBook, livePositions) : null
  const anchor = portfolio?._perpAnchor
  const val = mtm != null ? snap + mtm : anchor != null ? snap + (perpAcctVal - anchor) : snap
  _lastGoodAcctVal = val
  _persistAcctVal(val)
  return val
}

const _acctKey = a => 'hliq_lastacct_' + String(a || '').toLowerCase()
let _acctAddr = null
let _acctAt   = 0

// Throttled so a 5s refresh loop isn't writing localStorage on every tick.
function _persistAcctVal(val) {
  if (!_acctAddr || !Number.isFinite(val)) return
  const now = Date.now()
  if (now - _acctAt < 10000) return
  _acctAt = now
  try { localStorage.setItem(_acctKey(_acctAddr), String(val)) } catch {}
}

// A different account is being shown — drop the cached value so it can't leak across.
// Pass the address being loaded to seed the cold-start fallback from its last known
// good value; called with no address (paper, combined view) it just clears.
export function resetLiveAccountValue(addr = null) {
  _lastGoodAcctVal = null
  _acctAddr = addr
  _acctAt   = 0
  if (!addr) return
  try {
    const c = parseFloat(localStorage.getItem(_acctKey(addr)))
    if (Number.isFinite(c) && c > 0) _lastGoodAcctVal = c
  } catch {}
}

// ─── ACCOUNT STATS ───────────────────────────────────────────────────────────
/**
 * Open notional and maintenance margin across EVERY dex.
 *
 * marginSummary.totalNtlPos and crossMaintenanceMarginUsed are the MAIN dex's only, and HIP-3
 * positions (xyz:…, stocks, oil) live on builder dexes. Reported as Leverage 0.09× here against
 * Hyperdash's 1.80× on a $1,815 account trading HIP-3, with Maint. "—": nearly all of its book was
 * left out. The positions list already has every dex in it (src/api.js), each with its own
 * positionValue, and _dexStates has each dex's maintenance — so sum those, and fall back to the
 * main-dex figures only when they are not there.
 */
export function allDexNotional(perpState) {
  const positions = perpState?.assetPositions ?? []
  let sum = 0, any = false
  for (const p of positions) {
    const v = Math.abs(parseFloat(p.position?.positionValue))
    if (Number.isFinite(v)) { sum += v; any = true }
  }
  return any ? sum : parseFloat(perpState?.marginSummary?.totalNtlPos ?? 0)
}
export function allDexMaint(perpState) {
  const ds = perpState?._dexStates
  if (Array.isArray(ds) && ds.length) return ds.reduce((a, d) => a + (parseFloat(d.crossMaintenanceMarginUsed) || 0), 0)
  return parseFloat(perpState?.crossMaintenanceMarginUsed ?? perpState?.marginSummary?.totalMarginUsed ?? 0)
}

export function computeAcctStats(perpState, spotState, fills, portfolio = [], funding = [], allMids = {}) {
  const margin     = perpState?.marginSummary ?? {}
  const positions  = perpState?.assetPositions ?? []

  const totalNtl      = allDexNotional(perpState)
  const maintMargin   = allDexMaint(perpState)
  // Collateral actually backing open positions — NOT the same as maintenance margin
  // (typically ~10x larger). Summed from the positions so it always matches what the
  // position cards and the allocation wheel show.
  const marginUsed    = positions.reduce((s, p) => s + Math.abs(parseFloat(p.position?.marginUsed ?? 0)), 0)
    || parseFloat(margin.totalMarginUsed ?? 0)
  const perpWithdraw  = parseFloat(perpState?.withdrawable  ?? 0)
  const spotUSDC      = (spotState?.balances ?? []).find(b => b.coin === 'USDC')
  const spotUSDCFree  = spotUSDC ? Math.max(0, parseFloat(spotUSDC.total ?? 0) - parseFloat(spotUSDC.hold ?? 0)) : 0
  const spotUSDCTotal = spotUSDC ? parseFloat(spotUSDC.total ?? 0) : 0
  const withdrawable  = perpWithdraw + spotUSDCFree
  const perpAcctVal   = parseFloat(margin.accountValue ?? 0)
  // HL "Portfolio Value": unified account value (on unified accounts the USDC
  // balance already contains perp equity, so perp+spot would double-count).
  const accountValue  = liveAccountValue(portfolio, perpAcctVal, spotUSDCTotal, perpState?.assetPositions)

  const perpUnrealized = positions.reduce((s, p) => s + parseFloat(p.position?.unrealizedPnl ?? 0), 0)
  // Spot/outcome holdings move in value too, and that was counted nowhere: an account
  // holding a token down 65% still reported Net PnL +$0.00. Each holding carries its
  // cost basis (entryNtl), so unrealized = market value − cost. Only counted when both
  // a live mark and a real basis exist; USDC is cash, not a position.
  const spotUnrealized = (spotState?.balances ?? []).reduce((s, b) => {
    if (b.coin === 'USDC') return s
    const total = parseFloat(b.total ?? 0)
    const basis = parseFloat(b.entryNtl ?? 0)
    const px    = parseFloat(allMids?.[b.coin] ?? 0)
    if (!(total > 0) || !(basis > 0) || !(px > 0)) return s
    return s + (total * px - basis)
  }, 0)
  // Off-exchange holdings, when "Count in balance" is on. They are the same kind of thing as a
  // spot holding — priced live, bought for a known amount — so once the switch says they are
  // part of the balance, their result is part of what the account has made. Asked for in those
  // words: "i want to know my real total pnl, profit factor, etc". Zero when the switch is off,
  // and a holding with no price or no cost basis contributes nothing (src/offexui.js pnlTotal).
  const offexUnrealized = (typeof window !== 'undefined' && window.__offexPnlAdd)
    ? (window.__offexPnlAdd() || 0) : 0
  const unrealizedPnl = perpUnrealized + spotUnrealized + offexUnrealized
  const realizedPnl   = (fills ?? []).reduce((s, f) => s + (f.closedPnl ?? 0), 0)
  // Net PnL counts what the account actually kept: trading result MINUS the fees paid
  // and PLUS/MINUS funding. Leaving those out (as this did) put every surface using
  // this helper roughly a hundred dollars above the Portfolio page and the leaderboard,
  // which already included them — the same label meaning two different things.
  const totalFees     = (fills ?? []).reduce((s, f) => s + (f.fee ?? 0), 0)
  const netFunding    = (funding ?? []).reduce((s, f) => s + (f.usdc ?? parseFloat(f.delta?.usdc ?? 0) ?? 0), 0)
  const netPnl        = realizedPnl + unrealizedPnl + netFunding - totalFees

  // Health = 100 − HL's "Unified Account Ratio" = perps maintenance margin ÷ Portfolio
  // Value (the unified account value: perp + spot + vaults, NOT the perp-only account
  // value). This is the exact number HL shows in its Unified Account Summary.
  const marginBase = accountValue
  // Health is 100 − Hyperliquid's Unified Account Ratio, computed the way their docs compute
  // it: maintenance margin summed across EVERY dex, over the spot balance of the collateral
  // token less isolated margin. Reported as ours saying 89.1% while HL said 16.10% (= 83.9%).
  // The old form — main-dex maintenance over portfolio value — was wrong in both halves and
  // optimistic in both, which is the one direction a liquidation gauge must not be wrong in.
  const _dexStates = perpState?._dexStates
    ?? [{ crossMaintenanceMarginUsed: maintMargin, assetPositions: positions }]
  const _hlHealth  = accountHealth(_dexStates, spotState?.balances)
  // Falls back to the old approximation only when there is no spot balance to divide by — a
  // failed read, a cold cache. Degraded, not equivalent: it flatters an account holding spot.
  const healthPct  = _hlHealth ?? approxHealth(maintMargin, marginBase) ?? 100
  const healthCls  = healthClass(healthPct)
  const healthStr  = accountValue > 0 ? healthPct.toFixed(1) + '%' : '—'

  const accountLeverage = accountValue > 0 ? totalNtl / accountValue : 0

  return { accountValue, unrealizedPnl, perpUnrealized, spotUnrealized, offexUnrealized, realizedPnl, netPnl, totalFees, netFunding, maintMargin, marginUsed, withdrawable, healthPct, healthStr, healthCls, accountLeverage }
}

// ─── OVERVIEW ────────────────────────────────────────────────────────────────
export function renderOverview({ perpState, spotState, fills, funding = [], openOrders, allMids = {}, portfolio = [], webData = null, sessionStart = null, firstFillTime = null, addr = null, ledger = [], comboValue = null, comboPending = false, headlineNet = null }) {
  const margin    = perpState.marginSummary ?? {}
  const positions = perpState.assetPositions ?? []

  const totalNtl    = allDexNotional(perpState)
  const marginUsed  = parseFloat(margin.totalMarginUsed ?? 0)

  // Withdrawable: perp + any free spot USDC
  const perpWithdrawable = parseFloat(perpState.withdrawable ?? 0)
  const spotUSDC         = (spotState?.balances ?? []).find(b => b.coin === 'USDC')
  const spotUSDCFree     = spotUSDC ? Math.max(0, parseFloat(spotUSDC.total ?? 0) - parseFloat(spotUSDC.hold ?? 0)) : 0
  const spotUSDCTotal    = spotUSDC ? parseFloat(spotUSDC.total ?? 0) : 0
  const withdrawable     = perpWithdrawable + spotUSDCFree
  const perpAcctVal      = parseFloat(margin.accountValue ?? 0)
  // HL "Portfolio Value" — see liveAccountValue; unified USDC already contains perp equity.
  //
  // In All Accounts the caller hands us the server-anchored combined figure instead, and it
  // wins. This view has no idea it is showing nine wallets: it summed perpState like a single
  // account, which is the PER-DEVICE SUM that comboequity.js and the mobile headline both
  // discarded as a third basis. Rotating a phone past the breakpoint swapped the mobile shell
  // for this one and so swapped the basis, and the headline changed with it.
  const _localAcctVal    = liveAccountValue(portfolio, perpAcctVal, spotUSDCTotal, perpState?.assetPositions)
  const accountValue     = Number.isFinite(comboValue) && comboValue > 0 ? comboValue : _localAcctVal
  // "and then the old sum is still better than nothing" is what this used to say, and it was
  // wrong. Both _combinedServerValue and _combinedHeldValue refuse to answer when a wallet
  // ERRORED -- they filter the failed row out and then find the count no longer matches the
  // snapshot. The local sum left behind is missing that wallet: an understated total that
  // reads as a real balance drop, which is exactly what the mobile headline withholds rather
  // than show. So print nothing here too, or a rotation turns an honest dash into a wrong
  // number. Ratios below still use the local basis -- a share of a smaller whole is off by
  // far less than a total that silently dropped a wallet.
  // "Count in balance" (off-exchange holdings, opt-in, off by default) moves the HEADLINE
  // only. accountValue itself stays the Hyperliquid figure: health, ROE and the allocation
  // cross-check below all read it. See src/offexui.js.
  const _oxAdd           = (typeof window !== 'undefined' && window.__offexBalanceAdd) ? (window.__offexBalanceAdd() || 0) : 0
  const acctValStr       = comboPending ? '—' : '$' + fmtUSD(accountValue + _oxAdd)
  const _oxSub           = _oxAdd > 0 ? ' · incl. $' + fmtUSD(_oxAdd) + ' off-exchange' : ''
  // The number ON SCREEN, published for anything that has to agree with it. The allocation
  // wheel is built from live parts while this is a server snapshot carried forward by a perp
  // delta — two honest constructions of the same quantity that land a fraction of a percent
  // apart, which reads as "the allocation total does not match my account equity" because
  // that is exactly what it is. Reported at $6,814.39 against $6,880.03.
  _shownEquity = Number.isFinite(accountValue) ? accountValue : null

  const totalUnrPnl = positions.reduce((s, p) => s + parseFloat(p.position.unrealizedPnl ?? 0), 0)
  const totalVolume = fills.reduce((s, f) => s + f.notional, 0)

  // Convert fees to USD — Hyperliquid can charge in USDC or HYPE
  const totalFees = fills.reduce((s, f) => {
    if (!f.fee) return s
    if (f.feeToken === 'USDC' || !f.feeToken) return s + f.fee
    const tokenPx = parseFloat(allMids[f.feeToken] ?? 0)
    return s + (tokenPx > 0 ? f.fee * tokenPx : 0)
  }, 0)

  // ── Net deposited from webData2.cumLedger ────────────────────────────────
  // cumLedger = HL's authoritative all-time net money in: bridge deposits AND
  // received sends AND cross-chain token deposits, minus withdrawals. Do NOT add
  // ledger transfers on top — they're already inside it (verified against the HL
  // UI's deposit history; adding them double-counts). The combined All-Accounts
  // view has no webData2, so its synthetic webData.cumLedger is built from each
  // wallet's ledger with the same all-inclusive semantics.
  const cumLedger = parseFloat(webData?.cumLedger ?? 0)

  // Realized PnL = literal sum of all closed trade PnL from fills
  const totalClosedPnl = fills.reduce((s, f) => s + f.closedPnl, 0)

  // All Time PnL = equity − net deposits (matches what HL shows on their portfolio page)
  const allTimePnl = cumLedger !== 0
    ? accountValue - cumLedger
    : portfolioLatest(portfolio, 'allTime', 'pnlHistory') ?? totalClosedPnl

  const allTimeFunding = funding.reduce((s, f) => s + f.usdc, 0)

  // Net PnL = realized + unrealized + funding − fees.
  //
  // `totalUnrPnl` is the open POSITIONS only. With "Count in balance" on, the off-exchange
  // holdings are part of the balance, so what they have made is part of what the account has
  // made — the same rule computeAcctStats applies (src/offexui.js pnlTotal). Zero when the
  // switch is off, so this figure is unchanged for anyone not using it.
  const offexPnl  = (typeof window !== 'undefined' && window.__offexPnlAdd) ? (window.__offexPnlAdd() || 0) : 0
  const unrealAll = totalUnrPnl + offexPnl
  const netPnl = totalClosedPnl + unrealAll + allTimeFunding - totalFees

  // ── Biggest loss: aggregate closing fills per asset per 1h window ─────────
  // Groups all closing fills for the same coin within a 1-hour bucket,
  // sums their net PnL (closedPnl - fee), finds the worst bucket.
  const ONE_HOUR = 60 * 60 * 1000
  const closingFills = fills.filter(f => f.closedPnl !== 0)
  const lossWindows  = {}   // key: "COIN_hourBucket" → { coin, time, netPnl }
  for (const f of closingFills) {
    const bucket = Math.floor(f.time / ONE_HOUR)
    const key    = `${f.coin}_${bucket}`
    if (!lossWindows[key]) lossWindows[key] = { coin: f.coin, time: f.time, netPnl: 0 }
    lossWindows[key].netPnl += f.closedPnl - f.fee
  }
  // Win rate: count grouped trade windows, not raw fills
  const allWindows    = Object.values(lossWindows)
  const closedTrades  = allWindows.length
  const winningTrades = allWindows.filter(w => w.netPnl > 0).length
  const winRate       = closedTrades > 0 ? (winningTrades / closedTrades * 100).toFixed(1) : '—'

  // ── Current streak & profit factor ───────────────────────────────────────
  const currentStreak = computeCurrentStreak(fills)
  // All-time, from net PnL ("i want profit factor to be based from all time, net pnl"): the
  // fills here are only the ones Hyperliquid still serves, and a wallet read 3.46 beside -$22M.
  // Without the portfolio curve it falls back to those closing fills.
  const _curve     = pnlCurveFactor(portfolio)
  const _grossWin  = _curve ? _curve.gain : fills.reduce((s, f) => f.closedPnl > 0 ? s + f.closedPnl : s, 0)
  const _grossLoss = _curve ? _curve.loss : fills.reduce((s, f) => f.closedPnl < 0 ? s + Math.abs(f.closedPnl) : s, 0)
  const profitFactor = _grossLoss > 0 ? _grossWin / _grossLoss : _grossWin > 0 ? Infinity : 0

  const worstWindow = allWindows.reduce(
    (worst, w) => w.netPnl < worst.netPnl ? w : worst,
    { coin: '', time: 0, netPnl: 0 }
  )
  const biggestLoss     = worstWindow.netPnl
  const biggestLossCoin = worstWindow.coin
  const biggestLossTime = worstWindow.time
    ? new Date(worstWindow.time).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : ''

  const bestWindow = Object.values(lossWindows).reduce(
    (best, w) => w.netPnl > best.netPnl ? w : best,
    { coin: '', time: 0, netPnl: 0 }
  )
  const biggestWin     = bestWindow.netPnl
  const biggestWinCoin = bestWindow.coin
  const biggestWinTime = bestWindow.time
    ? new Date(bestWindow.time).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : ''

  // ── Member since: earliest activity ──────────────────────────────────────
  // firstFillTime is cached from a full desktop load — keeps mobile (90-day) accurate
  const earliestFill   = firstFillTime ?? (fills.length > 0 ? fills[fills.length - 1].time : null)
  const earliestTs     = earliestFill ?? Infinity
  const memberSince    = isFinite(earliestTs)
    ? new Date(earliestTs).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : '—'


  // ── Inline % helpers ─────────────────────────────────────────────────────
  /**
   * ROE, not "percent of account value".
   *
   * This divided by the CURRENT equity, which understates every winner: an account that
   * doubled shows +$1,000 on $2,000 and reported 50% when the money returned 100%. The basis
   * is what the account started with — its value today less everything it has made or lost.
   * Empty when that basis is not knowable, because a fresh account's return is unknown, not
   * zero.
   */
  const pctEq  = (n) => {
    const r = partRoe(n, { accountValue, netPnl })
    return r == null ? '' : '(' + fmtRoe(r, { decimals: 2 }) + ')'
  }

  // ── Hero row: the 3 numbers that matter most ──────────────────────────────
  const heroStats = [
    {
      label: 'Account Value',
      value: acctValStr,
      sub:   'Perp equity (cross + isolated)',
      cls:   'neu',
    },
    {
      label: 'Unrealized PnL',
      value: fmtPnL(unrealAll).text,
      sub:   positions.length + ' open position' + (positions.length !== 1 ? 's' : '')
           + (offexPnl ? ' · incl. off-exchange' : '')
           + (accountValue > 0 ? ' · ' + (unrealAll / (accountValue + _oxAdd) * 100).toFixed(2) + '%' : ''),
      cls:   fmtPnL(unrealAll).cls,
    },
    {
      label: 'Withdrawable',
      value: '$' + fmtUSD(withdrawable),
      sub:   (marginUsed > 0 ? '$' + fmtUSD(marginUsed) + ' in margin' : 'Free USDC')
           + (accountValue > 0 ? ' · ' + (withdrawable / accountValue * 100).toFixed(1) + '%' : ''),
      cls:   'pos',
    },
  ]

  // ── Stats row: performance breakdown ─────────────────────────────────────
  const netDeposited = cumLedger >= 0 ? cumLedger : 0
  const netWithdrawn = cumLedger < 0  ? Math.abs(cumLedger) : 0
  const roiStr       = cumLedger > 0  ? '(' + (allTimePnl / cumLedger * 100).toFixed(2) + '%)' : ''

  const perfStats = [
    // ── PnL ──────────────────────────────────────────────────────────────────
    {
      label: 'All Time PnL',
      value: fmtPnL(allTimePnl).text + roiStr,
      sub:   'Current equity minus net deposits',
      cls:   fmtPnL(allTimePnl).cls,
    },
    {
      label: 'Realized PnL',
      value: fmtPnL(totalClosedPnl).text + pctEq(totalClosedPnl),
      sub:   closedTrades + ' closed trade' + (closedTrades !== 1 ? 's' : ''),
      cls:   fmtPnL(totalClosedPnl).cls,
    },
    {
      label: 'Net PnL',
      value: fmtPnL(netPnl).text + pctEq(netPnl),
      sub:   'Realized + unrealized + funding − fees',
      cls:   fmtPnL(netPnl).cls,
    },
    // ── Fees & Funding ───────────────────────────────────────────────────────
    {
      label: 'Profit Factor',
      value: profitFactor === Infinity ? 'No losses' : profitFactor > 0 ? profitFactor.toFixed(2) : '—',
      sub:   _curve ? 'All-time PnL gains ÷ losses' : 'Closed trades: wins ÷ losses',
      cls:   profitFactor >= 1 ? 'pos' : profitFactor > 0 ? 'neg' : 'neu',
    },
    {
      label: 'All Time Funding',
      value: fmtPnL(allTimeFunding).text,
      sub:   funding.length + ' payments in last 30 days',
      cls:   allTimeFunding >= 0 ? 'pos' : 'neg',
    },
    {
      label: 'Total Fees Paid',
      value: '-$' + fmtUSD(totalFees),
      sub:   'Paid to exchange across all fills',
      cls:   'neg',
    },
    // ── Win rate & streak ────────────────────────────────────────────────────
    {
      label: 'Current Streak',
      value: currentStreak === 0 ? '—'
        : currentStreak > 0
          ? '+' + currentStreak + ' win' + (currentStreak !== 1 ? 's' : '')
          : Math.abs(currentStreak) + ' loss' + (Math.abs(currentStreak) !== 1 ? 'es' : ''),
      sub:   currentStreak > 0 ? 'Consecutive winning trades'
           : currentStreak < 0 ? 'Consecutive losing trades'
           : 'No closed trades yet',
      cls:   currentStreak > 0 ? 'pos' : currentStreak < 0 ? 'neg' : 'neu',
    },
    {
      label: 'Win Rate',
      value: winRate + (closedTrades > 0 ? '%' : ''),
      sub:   winningTrades + ' of ' + closedTrades + ' closed',
      cls:   'neu',
    },
    // ── Best / worst ─────────────────────────────────────────────────────────
    {
      label: 'Biggest Win',
      value: biggestWin > 0 ? fmtPnL(biggestWin).text : '—',
      sub:   biggestWin > 0 ? biggestWinCoin + ' · ' + biggestWinTime : 'No winning trades yet',
      cls:   biggestWin > 0 ? 'pos' : 'neu',
    },
    {
      label: 'Biggest Loss',
      value: biggestLoss < 0 ? fmtPnL(biggestLoss).text : '—',
      sub:   biggestLoss < 0 ? biggestLossCoin + ' · ' + biggestLossTime : 'No losing trades yet',
      cls:   biggestLoss < 0 ? 'neg' : 'neu',
    },
    // ── Account ──────────────────────────────────────────────────────────────
    {
      label: 'Net Deposited',
      value: cumLedger !== 0 ? '$' + fmtUSD(netDeposited) : '—',
      sub:   'Bridge + transfers, minus outflows',
      cls:   'neu',
    },
    {
      label: 'Total Withdrawn',
      value: cumLedger !== 0 ? '$' + fmtUSD(netWithdrawn) : '—',
      sub:   'Net USDC out (bridge + transfers)',
      cls:   netWithdrawn > 0 ? 'neg' : 'neu',
    },
    {
      label: 'Total Volume',
      value: '$' + fmtCompact(totalVolume),
      sub:   fills.length + ' fills',
      cls:   'neu',
      id:    'statTotalVolume',
    },
    {
      label: 'Member Since',
      value: memberSince,
      sub:   isFinite(earliestTs) ? Math.floor((Date.now() - earliestTs) / (1000 * 60 * 60 * 24)) + ' days ago' : '—',
      cls:   'neu',
    },
  ]

  const maintMargin = allDexMaint(perpState)
  // Health = 100 − HL's Unified Account Ratio (maintenance margin ÷ Portfolio Value)
  const _healthBase = accountValue
  const health      = _healthBase > 0
    ? Math.max(0, Math.min(100, (1 - maintMargin / _healthBase) * 100))
    : 100
  const healthColor = health > 50 ? 'var(--green)' : health > 25 ? 'var(--yellow)' : health > 10 ? '#ff9444' : 'var(--red)'

  // ── Period change for the hero (from portfolio account-value history) ──────
  _ovPortfolio = portfolio
  _ovFills = fills
  _ovLiveVal = accountValue
  const periodChg = _ovComputeChange(_ovPeriod)
  const chgCls    = periodChg.diff >= 0 ? 'pos' : 'neg'
  const chgFull   = _ovChgText(periodChg)

  const inMarginPct = accountValue > 0 ? (marginUsed / accountValue * 100) : 0

  // ── Selected stats for the strip (the 6 from the mockup) ──────────────────
  const ringColor = health > 70 ? 'var(--green)' : health > 40 ? 'var(--yellow)' : health > 20 ? '#ff9444' : 'var(--red)'
  const strip = [
    { label: 'Unrealized PnL', value: fmtPnL(unrealAll).text, sub: (accountValue > 0 ? (unrealAll >= 0 ? '+' : '') + (unrealAll / (accountValue + _oxAdd) * 100).toFixed(2) + '% of equity' : 'open positions') + (offexPnl ? ' · incl. off-exchange' : ''), cls: fmtPnL(unrealAll).cls },
    // The headline figure the mobile shell shows (main.js _headlineNetPnl), not the itemised
    // sum: that re-derives from fills and missed spot sales and some funding, so the two
    // shells said +$811 and +$749 for the same wallets. The itemised sum keeps its own tile
    // on Performance, where it is labelled as that sum.
    (() => {
      const h = typeof headlineNet === 'function' ? headlineNet(_localAcctVal) : undefined
      if (h === null) return { label: 'Net PnL', value: '—', sub: 'waiting for every wallet', cls: 'neu' }
      const n = Number.isFinite(h) ? h : netPnl
      const r = partRoe(n, { accountValue, netPnl: n })
      const roe = r == null ? '' : '(' + fmtRoe(r, { decimals: 2 }) + ')'
      return { label: 'Net PnL', value: fmtPnL(n).text, sub: (roe ? 'ROE ' + roe : 'incl. funding') + (offexPnl ? ' · incl. off-exchange' : ''), cls: fmtPnL(n).cls }
    })(),
    { label: 'Win Rate',      value: winRate + (closedTrades > 0 ? '%' : ''), sub: winningTrades + ' / ' + closedTrades, cls: 'neu' },
    { label: 'Profit Factor', value: profitFactor === Infinity ? '∞' : profitFactor > 0 ? profitFactor.toFixed(2) : '—', sub: _curve ? 'all-time PnL gains ÷ losses' : 'wins ÷ losses', cls: profitFactor >= 1 ? 'pos' : profitFactor > 0 ? 'neg' : 'neu' },
    { label: 'Total Volume',  value: '$' + fmtCompact(totalVolume), sub: fills.length + ' fills', cls: 'neu', id: 'statTotalVolume' },
    { label: 'Current Streak', value: currentStreak === 0 ? '—' : Math.abs(currentStreak) + (currentStreak > 0 ? ' win' : ' loss') + (Math.abs(currentStreak) !== 1 ? (currentStreak > 0 ? 's' : 'es') : ''), sub: 'consecutive', cls: currentStreak > 0 ? 'pos' : currentStreak < 0 ? 'neg' : 'neu' },
  ]

  // TP/SL map from open orders (for the per-position Edit modal)
  const tpslMap = {}
  for (const o of (openOrders ?? [])) {
    const ot = o.orderType ?? ''
    const isTp = ot.startsWith('Take Profit') || o.triggerCondition === 'tp'
    const isSl = ot.startsWith('Stop')        || o.triggerCondition === 'sl'
    if (!isTp && !isSl) continue
    const px = parseFloat(o.triggerPx ?? 0) > 0 ? parseFloat(o.triggerPx) : parseFloat(o.limitPx ?? 0)
    if (!tpslMap[o.coin]) tpslMap[o.coin] = {}
    if (isTp) { tpslMap[o.coin].tpPx = px; tpslMap[o.coin].tpOid = o.oid }
    if (isSl) { tpslMap[o.coin].slPx = px; tpslMap[o.coin].slOid = o.oid }
  }

  // Position / Order tab bodies (one shown at a time via __ovSetPosTab)
  _ovPosData = { positions, allMids, tpslMap }
  _ovPosBody = _ovBuildPosBody(positions, allMids, tpslMap)
  _ovOrdData = { orders: openOrders ?? [], allMids }
  _ovOrdBody = _ovBuildOrdBody(openOrders ?? [], allMids)

  // ── Recent activity from fills ────────────────────────────────────────────
  const activity = _ovRecentActivity(fills)

  const rangeBtns = ['1D','1W','1M','All'].map(r => {
    const active = _OV_PERIOD_KEY[r] === _ovPeriod
    return `<button class="ov-range-btn${active ? ' active' : ''}" onclick="window.__ovSetRange('${r}')">${r}</button>`
  }).join('')

  // Preserve scroll across the full re-render (a live PnL update re-runs this and
  // would otherwise snap the page — and the positions list — back to the top).
  const _ovStatsEl = document.getElementById('overviewStats')
  const _ovWinY    = window.scrollY
  const _ovPosTop  = _ovStatsEl?.querySelector('.ov-pos-scroll')?.scrollTop ?? 0
  // The chart survives the swap too. Reported: "the desktop chart is flickering. mobile is fine".
  // Every live tick rebuilt this whole block, so the chart got a NEW canvas each time; charts.js
  // only updates in place when the canvas is the same one, so it destroyed the chart and drew a
  // fresh one — a blank frame in between, up to twice a second in All Accounts. Kept is the
  // wrapper, not just the canvas: Chart.js watches the wrapper's size, and a canvas moved into a
  // new parent would stop resizing with the window.
  const _ovChartWrapOld = _ovStatsEl?.querySelector('.ov-chart-wrap:has(#overviewChart)') ?? null

  _ovStatsEl.innerHTML = `
    <div class="ov-grid">
      <div class="ov-main">

        <div class="ov-top-row">
          <div class="ov-card ov-equity">
            <div class="ov-eq-head">
              <div style="display:flex;align-items:flex-start;gap:12px;min-width:0">
                <div class="ov-acct-av">${(typeof window !== 'undefined' && window._mobVAvatarHtml) ? window._mobVAvatarHtml(addr, 44) : ''}</div>
                <div style="min-width:0">
                <div class="ov-label">Account Value · Perp Equity</div>
                <div class="ov-eq-val">${acctValStr}</div>
                <div style="display:flex;align-items:center;gap:10px;margin-top:6px">
                  <span class="ov-chg ${chgCls}" id="ovChgPill">${chgFull}</span>
                </div>
                <div class="ov-eq-sub" id="ovEqSub">${positions.length} open position${positions.length !== 1 ? 's' : ''} · cross + isolated${_oxSub} · ${_OV_PERIOD_LABEL[_ovPeriod] ?? 'today'}</div>
                </div>
              </div>
              <div class="ov-range" id="ovRange">${rangeBtns}</div>
            </div>
            <div class="ov-chart-tabs" id="ovChartTabs">
              ${[['value','Equity'],['accumulated','Acc. PnL'],['realized','Realized']].map(([t,l]) =>
                `<button class="ov-ct-btn${_ovChartType===t?' active':''}" data-ct="${t}" onclick="window.__ovSetChartType('${t}')">${l}</button>`).join('')}
            </div>
            <div class="ov-chart-wrap"><canvas id="overviewChart"></canvas></div>
          </div>

          <div class="ov-card ov-health">
            <div class="ov-health-head"><span class="ov-label">Account Health</span></div>
            <!-- Health is a number about margin; Allocation is the picture of where that
                 margin went. The ring is the obvious way in, so it is the way in -- rather
                 than a sidebar row for something you only want after looking at this. -->
            <!-- No caption. .ov-ring-wrap is a flex ROW, so a label beside the ring took up
                 width even at opacity 0 and pushed the donut off centre; on hover it then
                 appeared to the right of it rather than under it. The hover background is
                 enough to say the ring is pressable. -->
            <div class="ov-ring-wrap health-open" title="See where this margin is deployed"
                 role="button" tabindex="0"
                 onclick="window.__openAllocation()"
                 onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();window.__openAllocation()}">
              ${_ovRing(health, ringColor)}
            </div>
            <div class="ov-health-rows">
              <div class="ov-hr"><span>Leverage</span><b>${(accountValue > 0 ? totalNtl / accountValue : 0).toFixed(2)}×</b></div>
              <div class="ov-hr"><span>Withdrawable</span><b class="pos">$${fmtUSD(withdrawable)}</b></div>
              <div class="ov-hr"><span>In margin · ${inMarginPct.toFixed(1)}%</span><b>$${fmtUSD(marginUsed)}</b></div>
              <div class="ov-hr"><span>Maint. margin</span><b>$${fmtUSD(maintMargin)}</b></div>
            </div>
          </div>
        </div>

        <div class="ov-stat-strip">
          ${strip.map(s => `
            <div class="ov-stat">
              <div class="ov-stat-label">${esc(s.label)}</div>
              <div class="ov-stat-val ${s.cls}"${s.id ? ` id="${s.id}"` : ''}>${esc(s.value)}</div>
              <div class="ov-stat-sub">${esc(s.sub)}</div>
            </div>`).join('')}
        </div>

        <div class="ov-card ov-positions">
          <div class="ov-card-head">
            <div class="ov-postabs">
              <button class="ov-postab${_ovPosTab === 'positions' ? ' active' : ''}" data-pt="positions" onclick="window.__ovSetPosTab('positions')">Positions <span class="count-pill">${positions.length}</span></button>
              <button class="ov-postab${_ovPosTab === 'orders' ? ' active' : ''}" data-pt="orders" onclick="window.__ovSetPosTab('orders')">Orders <span class="count-pill">${(openOrders ?? []).length}</span></button>
              <button class="ov-postab${_ovPosTab === 'spot' ? ' active' : ''}" data-pt="spot" onclick="window.__ovSetPosTab('spot')">Spot <span class="count-pill">${_ovSpotCount()}</span></button>
              <button class="ov-postab${_ovPosTab === 'outcomes' ? ' active' : ''}" data-pt="outcomes" onclick="window.__ovSetPosTab('outcomes')">Outcomes <span class="count-pill">${_ovOcCount()}</span></button>
            </div>
            <!-- Desktop's way into Allocation besides the health ring, which nothing says is pressable. -->
            <button class="mob-pill mob-pill-alloc ov-alloc-btn" onclick="window.__openAllocation()" title="Where your margin is deployed">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 8 8"/></svg><span>Allocation</span>
            </button>
            <button class="manage-btn close" id="ovPosAction" style="padding:4px 12px;font-size:11px;display:${(_ovPosTab === 'outcomes' || _ovPosTab === 'spot') ? 'none' : ''}" onclick="window.__ovPosAction()">${_ovPosTab === 'positions' ? 'Close all' : 'Cancel all'}</button>
          </div>
          <div id="ovPosBody">${_ovTabBody(_ovPosTab)}</div>
        </div>

      </div>

      <div class="ov-side">
        <div class="ov-winloss">
          <div class="ov-card ov-wl">
            <div class="ov-stat-label">Biggest Win</div>
            <div class="ov-wl-val pos">${biggestWin > 0 ? fmtPnL(biggestWin).text : '—'}</div>
            <div class="ov-stat-sub">${biggestWin > 0 ? esc(biggestWinCoin) + ' · ' + esc(biggestWinTime) : 'No wins yet'}</div>
          </div>
          <div class="ov-card ov-wl">
            <div class="ov-stat-label">Biggest Loss</div>
            <div class="ov-wl-val neg">${biggestLoss < 0 ? fmtPnL(biggestLoss).text : '—'}</div>
            <div class="ov-stat-sub">${biggestLoss < 0 ? esc(biggestLossCoin) + ' · ' + esc(biggestLossTime) : 'No losses yet'}</div>
          </div>
        </div>

        <div class="ov-card ov-activity">
          <div class="ov-card-head">
            <div class="ov-card-title">Recent activity</div>
            <span class="ov-link" onclick="window.switchTab('trades',null)">History →</span>
          </div>
          ${activity || '<div class="ov-empty">No recent activity</div>'}
        </div>

        <div class="ov-card ov-footer">
          <div class="ov-hr"><span>Net deposited</span><b>${cumLedger !== 0 ? '$' + fmtUSD(netDeposited) : '—'}</b></div>
          <div class="ov-hr"><span>All-time funding</span><b class="${allTimeFunding >= 0 ? 'pos' : 'neg'}">${fmtPnL(allTimeFunding).text}</b></div>
          <div class="ov-hr"><span>Member since</span><b>${esc(memberSince)}</b></div>
        </div>

        <!-- Straight to the ticket. The Overview is where someone decides to trade; every
             other route from here is the tab bar at the top of the page. -->
        <button class="ov-card ov-cta" onclick="window.__ovGoTrade()">
          <span class="ov-cta-ic">⚡</span>
          <span class="ov-cta-txt"><b>Trade</b><small>Open the trade ticket</small></span>
          <span class="ov-cta-go">→</span>
        </button>
      </div>
    </div>`

  // Put the previous chart back in place of the fresh, empty one.
  if (_ovChartWrapOld) _ovStatsEl.querySelector('.ov-chart-wrap:has(#overviewChart)')?.replaceWith(_ovChartWrapOld)
  // Restore scroll (window + inner positions list) after the innerHTML swap.
  const _newPosScroll = _ovStatsEl.querySelector('.ov-pos-scroll')
  if (_newPosScroll && _ovPosTop) _newPosScroll.scrollTop = _ovPosTop
  if (_ovWinY) window.scrollTo(0, _ovWinY)

  if (_ovPosTab === 'outcomes') _ovRefreshOcMarks()   // fetch live marks for the outcomes body

  // Draw / update the hero chart
  // The Equity headline as rendered, kept so switching back to it restores exactly this and
  // not a re-derived approximation.
  _ovHead = {
    label: 'Account Value · Perp Equity',
    value: acctValStr,
    chg: chgFull, chgCls,
    sub: `${positions.length} open position${positions.length !== 1 ? 's' : ''} · cross + isolated · ${_OV_PERIOD_LABEL[_ovPeriod] ?? 'today'}`,
  }
  try { _ovPaintHead(renderOverviewChart(portfolio, _ovPeriod, _ovChartType, fills)) } catch (e) { console.warn('overview chart', e) }

  const wrap = document.getElementById('overviewPositionsWrap')
  if (wrap) wrap.innerHTML = ''
}

// Period change from cached portfolio account-value history
// The live equity the Overview shows; the pill measures to it (main.js _periodChange).
let _ovLiveVal = null
function _ovComputeChange(period) {
  // The one rule every screen uses — live equity against the period's base.
  const shared = typeof window !== 'undefined' && window.__periodChange ? window.__periodChange(period, _ovLiveVal) : null
  if (shared) return { diff: shared.diff, pct: shared.pct }
  const entry = (_ovPortfolio || []).find(p => p[0] === period) ?? (_ovPortfolio || []).find(p => p[0] === 'allTime')
  const hist  = entry?.[1]?.accountValueHistory ?? []
  if (hist.length < 2) return { diff: 0, pct: null }
  const first = parseFloat(hist[0][1]), last = parseFloat(hist[hist.length - 1][1])
  const diff  = last - first
  // A percentage against a near-zero baseline is noise, not information: an all-time
  // series starts when the account held $0, which rendered as "+$2,372.80 · +0.00%".
  // `pct: null` tells the caller to show the dollar change on its own.
  const meaningful = first > 0 && first >= Math.abs(last) * 0.01
  return { diff, pct: meaningful ? diff / first * 100 : null }
}

// "▲ +$12.34 · +1.23%", or just "▲ +$12.34" when the baseline can't support a %.
function _ovChgText(chg) {
  const up = chg.diff >= 0
  const money = `${up ? '▲' : '▼'} ${up ? '+$' : '-$'}${fmtUSD(Math.abs(chg.diff))}`
  return chg.pct == null ? money : `${money} · ${up ? '+' : ''}${chg.pct.toFixed(2)}%`
}

// SVG donut ring for account health — starts at 12 o'clock and sweeps CLOCKWISE
// (top → right → bottom → left). Parametrized so direction is unambiguous:
//   x = cx + r·sin(θ),  y = cy − r·cos(θ),  θ = 2π·fraction  (θ=0 → top, θ grows clockwise)
function _ovRing(pct, color) {
  const p = Math.max(0, Math.min(100, pct)) / 100
  const cx = 65, cy = 65, r = 52
  let arc
  if (p >= 0.999) {
    arc = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="10"/>`
  } else {
    const end = 2 * Math.PI * p
    const x1 = cx - r * Math.sin(end), y1 = cy - r * Math.cos(end)
    const large = p > 0.5 ? 1 : 0
    arc = `<path d="M ${cx} ${(cy - r).toFixed(2)} A ${r} ${r} 0 ${large} 0 ${x1.toFixed(2)} ${y1.toFixed(2)}" fill="none" stroke="${color}" stroke-width="10" stroke-linecap="round"/>`
  }
  return `<svg viewBox="0 0 130 130" width="150" height="150" class="ov-ring">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--border)" stroke-width="10"/>
    ${arc}
    <text x="65" y="72" text-anchor="middle" fill="${color}" font-size="27" font-weight="800" font-family="var(--font-mono)">${(p * 100).toFixed(1)}%</text>
  </svg>`
}

// Real token icon (same renderer as mobile), wrapped in a sized circle.
function _ovCoinIcon(coin) {
  const inner = (typeof window !== 'undefined' && window._coinIconHtml)
    ? window._coinIconHtml(coin)
    : esc((String(coin)[0] || '?').toUpperCase())
  return `<div class="ov-av-img">${inner}</div>`
}

// Mark price for a position row. Prefer the live mid, but HIP-3 (dex) coins and the combined
// "All Accounts" view are often missing from allMids — fall back to the position's own
// notional, since HL computes positionValue = |szi| × mark, so the division recovers it
// exactly. Without this the Mark column (and liq-distance health) read 0 / "—".
/**
 * A price for the positions table, where eleven columns share the width.
 *
 * fmtPrice pads sub-cent prices to eight decimals, so PUMP reads "$0.00299900" — wider than
 * the column, and the trailing zeros carry no information. Trimmed to the last significant
 * digit (never below two decimals) it fits, and nothing true is lost. Only this table
 * trims: fmtPrice itself is used by the order forms, where a padded price lines up with the
 * tick size the user is typing against.
 */
function _ovPx(n) {
  const f = parseFloat(n) || 0
  // Sub-cent coins get eight decimals from fmtPrice, and a weighted average entry produces
  // all eight as noise ("$0.00299687" for a group whose members are at $0.0029–$0.0031).
  // Four significant figures is 0.03% resolution on a $0.003 coin — finer than any decision
  // taken from this table, and it fits the column.
  const s = (f !== 0 && Math.abs(f) < 0.01) ? Number(f.toPrecision(4)).toFixed(8) : fmtPrice(n)
  if (!s.includes('.')) return s
  const [i, d] = s.split('.')
  const kept = d.replace(/0+$/, '')
  return i + '.' + (kept.length >= 2 ? kept : d.slice(0, 2))
}

/** Size for the table. A million-unit position does not need two decimal places, and the
 *  ".00" is what pushes it past the column. */
function _ovSz(n) {
  const f = parseFloat(n) || 0
  return Math.abs(f) >= 1000
    ? Math.round(f).toLocaleString('en-US')
    : fmtSize(f)
}

function _posMark(p, allMids) {
  const m = parseFloat(allMids?.[p.coin] ?? 0)
  if (m > 0) return m
  const sz = Math.abs(parseFloat(p.szi ?? 0))
  const pv = Math.abs(parseFloat(p.positionValue ?? 0))
  return sz > 0 && pv > 0 ? pv / sz : 0
}

/**
 * The account that holds a position and the bots managing it, as one line under the market
 * name. Both come from main.js: the bot list is per-wallet in the combined view, and only
 * main.js has it.
 */
function _ovPosMeta(p) {
  const pill = p._acct
    ? `<span class="acct-pill notranslate">${esc(p._acct)}</span>` : ''
  const bots = (typeof window !== 'undefined' && window._botBadgeHtml)
    ? window._botBadgeHtml(p.coin, p._acctAddr ?? null, true) : ''
  // Liq Guard / Lev Brake / price alerts. Mobile has shown these under the mark price since
  // they shipped; the desktop rows showed nothing, so a guarded position looked unguarded.
  const guards = (typeof window !== 'undefined' && window.__guardBadgeHtml)
    ? (window.__guardBadgeHtml(p.coin) || '') : ''
  if (!pill && !bots && !guards) return ''
  return `<i class="ov-pos-meta">${pill}${bots}${guards}</i>`
}

function _ovPositionRow(p, allMids, tpslMap = {}, member = false) {
  const szi    = parseFloat(p.szi ?? 0)
  const isLong = szi > 0
  const mark   = _posMark(p, allMids)
  const entry  = parseFloat(p.entryPx ?? 0)
  const liq    = parseFloat(p.liquidationPx ?? 0)
  const uPnl   = parseFloat(p.unrealizedPnl ?? 0)
  const roe    = parseFloat(p.returnOnEquity ?? 0) * 100
  const lev    = p.leverage?.value ?? 1
  const isIso  = (p.leverage?.type ?? 'cross') === 'isolated'
  const levT   = isIso ? 'iso' : 'cross'
  const side   = isLong ? 'LONG' : 'SHORT'
  const sideCls = isLong ? 'pos' : 'neg'
  const notional = parseFloat(p.positionValue ?? 0) || Math.abs(szi) * mark
  const margin   = parseFloat(p.marginUsed ?? 0)
  const funding  = -parseFloat(p.cumFunding?.sinceOpen ?? 0)   // positive = received
  // Health: liq-distance (100% at entry → 0% at liq). Shared with mobile and with the
  // merged group row, so all three rank a position's risk identically.
  const hp = posHealthPct(szi, entry, liq, mark)
  const hpColor = hp > 70 ? 'var(--green)' : hp > 40 ? 'var(--yellow)' : hp > 20 ? '#ff9444' : 'var(--red)'
  const pnlCls  = uPnl >= 0 ? 'pos' : 'neg'
  // In the combined view two wallets hold the same coin, so the id must carry the owner or
  // both rows answer to one expand toggle — and the second one silently opens the first.
  const sid = String(p.coin + (p._acctAddr ? '_' + p._acctAddr.slice(2, 8) : '')).replace(/[^a-z0-9]/gi, '_')
  const t   = tpslMap[p.coin] ?? {}
  const px  = mark || entry
  const open = _ovExpanded.has(sid)
  // Every action is routed to the wallet that OWNS this position. Desktop used to pass no
  // account at all, so in All Accounts a Close on wallet four was signed by whichever
  // account happened to be selected — the modals have taken an owner all along.
  const acct    = p._acctAddr ?? null
  const acctArg = acct ? `'${esc(acct)}'` : 'null'
  const canAct  = typeof window !== 'undefined' && window.__acctCanTrade ? window.__acctCanTrade(acct) : true
  const dis     = canAct ? '' : ` disabled title="No agent key for ${esc(p._acct ?? 'this account')}"`
  const actions = `
    <div class="ov-pos-actions" id="ovpa-${sid}" style="display:${open ? 'flex' : 'none'}">
      <button class="manage-btn"${dis} onclick="event.stopPropagation();window.__openEditModal('${esc(p.coin)}','${side}','${p.szi}','${p.entryPx}',${t.tpPx ?? 0},${t.slPx ?? 0},${t.tpOid ?? 0},${t.slOid ?? 0},${lev},${acctArg})">✏ TP/SL · Leverage</button>
      <button class="manage-btn" onclick="event.stopPropagation();window.__openShareCard({coin:'${esc(p.coin)}',title:'${esc(_lbl(p.coin))}',side:'${side}',lev:${lev},roePct:${roe.toFixed(2)},entry:'$${fmtPrice(entry)}',mark:'$${fmtPrice(mark)}'})">↗ Share PnL</button>
      <button class="manage-btn" data-pos-trade onclick="event.stopPropagation();window.__posTrade('${esc(p.coin)}',${acctArg})">Trade</button>
      <button class="manage-btn"${dis} data-pos-flip title="One market order for twice the size, the other way: closes this position and opens the same size ${side === 'LONG' ? 'short' : 'long'}" onclick="event.stopPropagation();window.__posFlip(this,'${esc(p.coin)}',${acctArg})">⇅ Flip</button>
      ${isIso ? `<button class="manage-btn margin"${dis} onclick="event.stopPropagation();window.__openAdjustMarginModal('${esc(p.coin)}','${side}',${margin},${notional},${lev},${acctArg})">⊕ Margin</button>
      <button class="manage-btn"${dis} onclick="event.stopPropagation();window.__openGuardModal('liqguard','${esc(p.coin)}','${side}',${acctArg})">🛡 Liq Guard</button>
      <button class="manage-btn"${dis} onclick="event.stopPropagation();window.__openGuardModal('levbrake','${esc(p.coin)}','${side}',${acctArg})">🛑 Lev Brake</button>` : ''}
    </div>`
  // Who holds it and what is managing it. Mobile has shown both on every card since the
  // combined view shipped; desktop showed neither, so a bot-run position and a hand-held one
  // looked identical and there was no way to tell four wallets' rows apart.
  const meta = _ovPosMeta(p)
  return `<div class="ov-pos-item${member ? ' ov-pos-member' : ''}">
    <div class="ov-pos-row" onclick="window.__ovTogglePos('${sid}')">
      <span class="ov-pos-mkt">${_ovCoinIcon(p.coin)}<span class="ov-pos-info"><b>${esc(_lbl(p.coin))}</b><i>${lev}× ${levT}</i>${meta}</span></span>
      <span class="ov-side-badge ${sideCls}">${side}</span>
      <span class="ov-r ov-pos-size"><b>${_ovSz(Math.abs(szi))}</b><i>$${fmtUSD(notional)}</i></span>
      <span class="ov-r mono">$${_ovPx(entry)}</span>
      <span class="ov-r mono">$${_ovPx(mark)}</span>
      <span class="ov-r mono neg">${liq > 0 ? '$' + _ovPx(liq) : '—'}${(() => {
        // Where liquidation really sits once the armed guard has fired everything it has
        // left — the same figure the position cards carry (main.js _guardedLiqCell).
        const gl = typeof window !== 'undefined' && window.__guardedLiq ? window.__guardedLiq(p) : null
        return gl ? `<i class="ov-roe" style="color:var(--accent)" title="After the guard's remaining fires">🛡 $${_ovPx(gl.liq)}</i>` : ''
      })()}</span>
      <span class="ov-r mono">$${fmtUSD(margin)}</span>
      <span class="ov-r mono ${funding >= 0 ? 'pos' : 'neg'}">${funding >= 0 ? '+' : '-'}$${fmtUSD(Math.abs(funding))}</span>
      <span class="ov-r ov-hp"><span class="ov-hp-bar"><i style="width:${hp.toFixed(0)}%;background:${hpColor}"></i></span><em>${hp.toFixed(0)}%</em></span>
      <span class="ov-r mono ${pnlCls}">${fmtPnL(uPnl).text}<i class="ov-roe">${roe >= 0 ? '+' : ''}${roe.toFixed(2)}%</i></span>
      <span class="ov-r"><button class="ov-close-x"${dis || ' title="Close position"'} onclick="event.stopPropagation();window.__openCloseModal('${esc(p.coin)}','${side}','${p.szi}',${px},${acctArg})">✕</button></span>
    </div>
    ${actions}
  </div>`
}

window.__ovTogglePos = function(sid) {
  const el = document.getElementById('ovpa-' + sid)
  const open = !_ovExpanded.has(sid)
  if (open) _ovExpanded.add(sid); else _ovExpanded.delete(sid)
  if (el) el.style.display = open ? 'flex' : 'none'
}

// ── Overview positions — sortable column headers ────────────────────────────
const _OV_SORT_COLS = [
  ['market', 'Market', false], ['side', 'Side', false], ['size', 'Size', true],
  ['entry', 'Entry', true], ['mark', 'Mark', true], ['liq', 'Liq. Price', true],
  ['margin', 'Margin', true], ['funding', 'Funding', true], ['health', 'Health', true], ['pnl', 'PnL', true],
]

function _ovPosSortVal(ap, key, allMids) {
  const p    = ap.position
  const szi  = parseFloat(p.szi ?? 0)
  const mark = _posMark(p, allMids)
  const entry = parseFloat(p.entryPx ?? 0)
  const liq   = parseFloat(p.liquidationPx ?? 0)
  switch (key) {
    case 'market':  return String(_lbl(p.coin)).toUpperCase()
    case 'side':    return szi >= 0 ? 1 : 0
    case 'size':    return parseFloat(p.positionValue ?? 0) || Math.abs(szi) * mark
    case 'entry':   return entry
    case 'mark':    return mark
    case 'liq':     return liq
    case 'margin':  return parseFloat(p.marginUsed ?? 0)
    case 'funding': return -parseFloat(p.cumFunding?.sinceOpen ?? 0)
    case 'health': return posHealthPct(szi, entry, liq, mark)
    case 'pnl':     return parseFloat(p.unrealizedPnl ?? 0)
    default:        return Math.abs(parseFloat(p.positionValue ?? 0))
  }
}

// The normalised shape posgroup.js folds. Built from a raw HL position so the desktop and
// the mobile card add the same numbers up — the grouping arithmetic lives in one place now.
function _ovPosMember(ap, allMids) {
  const p     = ap.position
  const szi   = parseFloat(p.szi ?? 0)
  const mark  = _posMark(p, allMids)
  const entry = parseFloat(p.entryPx ?? 0)
  const liq   = parseFloat(p.liquidationPx ?? 0)
  return {
    ap, p,
    coin: p.coin, side: posSideOf(szi),
    absSz: Math.abs(szi), entryPx: entry, liqPx: liq, markPx: mark,
    posVal:  parseFloat(p.positionValue ?? 0) || Math.abs(szi) * mark,
    uPnl:    parseFloat(p.unrealizedPnl ?? 0),
    margin:  parseFloat(p.marginUsed ?? 0),
    funding: -parseFloat(p.cumFunding?.sinceOpen ?? 0),   // positive = received
    healthPct: posHealthPct(szi, entry, liq, mark),
    lev:   p.leverage?.value ?? 1,
    isIso: (p.leverage?.type ?? 'cross') === 'isolated',
    acct: p._acct || '', acctAddr: p._acctAddr ?? null,
  }
}

const _ovGroupExpanded = new Set()   // group ids whose member rows are open (survives re-render)
const _ovGid = (coin, side) => `${String(coin).replace(/[^a-z0-9]/gi, '_')}-${side}`

window.__ovToggleGroup = function(gid) {
  const el = document.getElementById('ovgb-' + gid)
  const open = !_ovGroupExpanded.has(gid)
  if (open) _ovGroupExpanded.add(gid); else _ovGroupExpanded.delete(gid)
  if (el) el.style.display = open ? 'block' : 'none'
  const chev = document.getElementById('ovgc-' + gid)
  if (chev) chev.textContent = open ? '▾' : '▸'
}

/**
 * One row for a position held on several accounts.
 *
 * Every column shows the merged figure EXCEPT liquidation and health, which are per-account
 * and do not merge: those show the worst member and name the account carrying it. An
 * averaged liq price would describe no wallet and no risk anyone actually holds.
 */
// The line a merged row carries on the phone: which account the sort is about. "Top PnL · Near
// +$0.12 · Health 100%" is what explains a row reading −$27 at the top of a biggest-first list.
// It sits under the column it is about (PnL, Size, Health), not under the market name: "Top PnL"
// in the market column read as a fact about the coin, and the PnL figure it explains was far away.
// Returns the html and which column carries it.
function _ovFeatLine(g) {
  const metric = _ovPosSortKey === 'pnl' ? 'pnl' : _ovPosSortKey === 'size' ? 'value' : 'health'
  const { mode, top, member: m } = featuredMember(g.members, metric, _ovPosSortDir, g.worst)
  if (!m) return { col: null, html: '', hp: '' }
  const acct = esc(m.acct || '—')
  const hp = (m.healthPct ?? 100).toFixed(0) + '%'
  // Two short lines: the PnL and Size columns are narrow, and "· 100% health" on the end of the
  // figure was cut off there. That account's health goes under the Health column beside it.
  // <em> for the coloured figure, so it does not take the cell's own colour class.
  const lines = mode === 'pnl'
    ? [`${top ? 'Top PnL' : 'Lowest PnL'} · ${acct}`, `<em style="font-style:normal;color:var(--${m.uPnl >= 0 ? 'green' : 'red'})">${fmtPnL(m.uPnl).text}</em>`]
    : mode === 'value'
      ? [`${top ? 'Top value' : 'Lowest value'} · ${acct}`, `$${fmtUSD(m.posVal)}`]
      : [`Worst · ${acct}`]
  const wrap = (l) => `<i class="ov-pos-feat">${l}</i>`
  return { col: mode, html: lines.map(wrap).join(''), hp: mode === 'health' ? '' : wrap(`${acct} · ${hp}`) }
}

function _ovMergedPosRow(g, allMids, tpslMap) {
  const gid     = _ovGid(g.coin, g.side)
  const open    = _ovGroupExpanded.has(gid)
  const isLong  = g.side === 'LONG'
  const sideCls = isLong ? 'pos' : 'neg'
  const hpColor = g.healthPct > 70 ? 'var(--green)' : g.healthPct > 40 ? 'var(--yellow)' : g.healthPct > 20 ? '#ff9444' : 'var(--red)'
  const pnlCls  = g.totUPnl >= 0 ? 'pos' : 'neg'
  const worstLiq = parseFloat(g.worst?.liqPx ?? 0)
  // "mixed" = the merged accounts don't share one leverage / margin mode, so their risk
  // settings genuinely differ and the header must not read as uniform.
  const levLine = g.mixed
    ? 'mixed leverage'
    : `${g.members[0]?.lev ?? 1}× ${g.members[0]?.isIso ? 'iso' : 'cross'}`
  const bots = (typeof window !== 'undefined' && window._botBadgeGroupHtml)
    ? window._botBadgeGroupHtml(g.coin, g.members) : ''
  const feat = _ovFeatLine(g)
  const featIn = (col) => feat.col === col ? feat.html : col === 'health' ? feat.hp : ''
  return `<div class="ov-pos-item ov-pos-group">
    <div class="ov-pos-row ov-pos-grouprow" onclick="window.__ovToggleGroup('${gid}')">
      <span class="ov-pos-mkt">${_ovCoinIcon(g.coin)}<span class="ov-pos-info"><b>${esc(_lbl(g.coin))}</b><i>×${g.n} accounts · ${levLine}</i>${bots ? `<i class="ov-pos-meta">${bots}</i>` : ''}</span></span>
      <span class="ov-side-badge ${sideCls}">${g.side}</span>
      <span class="ov-r ov-pos-size"><b>${_ovSz(g.totSz)}</b><i>$${fmtUSD(g.totVal)}</i>${featIn('value')}</span>
      <span class="ov-r mono">$${_ovPx(g.avgEntry)}</span>
      <span class="ov-r mono">${g.markPx > 0 ? '$' + _ovPx(g.markPx) : '—'}</span>
      <span class="ov-r mono neg" title="Nearest liquidation across the ${g.n} accounts${g.worst?.acct ? ` — ${esc(g.worst.acct)}` : ''}">${worstLiq > 0 ? '$' + _ovPx(worstLiq) : '—'}<i class="ov-roe">${g.worst?.acct ? esc(g.worst.acct) : 'nearest'}</i></span>
      <span class="ov-r mono">$${fmtUSD(g.totMrg)}</span>
      <span class="ov-r mono ${g.totFund >= 0 ? 'pos' : 'neg'}">${g.totFund >= 0 ? '+' : '-'}$${fmtUSD(Math.abs(g.totFund))}</span>
      <span class="ov-r ov-hp"><span class="ov-hp-bar"><i style="width:${g.healthPct.toFixed(0)}%;background:${hpColor}"></i></span><em>${g.healthPct.toFixed(0)}%</em>${featIn('health')}</span>
      <span class="ov-r mono ${pnlCls}">${fmtPnL(g.totUPnl).text}<i class="ov-roe">${g.roe >= 0 ? '+' : ''}${g.roe.toFixed(2)}%</i>${featIn('pnl')}</span>
      <span class="ov-r"><i class="ov-group-chev" id="ovgc-${gid}">${open ? '▾' : '▸'}</i></span>
    </div>
    <div class="ov-pos-group-body" id="ovgb-${gid}" style="display:${open ? 'block' : 'none'}">
      <div class="ov-group-note">${g.n} accounts · liquidation is per account, so the nearest one is shown above</div>
      ${g.members.map(m => _ovPositionRow(m.p, allMids, tpslMap, true)).join('')}
    </div>
  </div>`
}

function _ovBuildPosBody(positions, allMids, tpslMap) {
  if (!positions.length) return `<div class="ov-empty">No open positions</div>`
  const cmp = (av, bv) => posCmp(av, bv, _ovPosSortDir)
  const sorted = [...positions].sort((a, b) => {
    if (!_ovPosSortKey) return Math.abs(parseFloat(b.position.positionValue ?? 0)) - Math.abs(parseFloat(a.position.positionValue ?? 0))
    return cmp(_ovPosSortVal(a, _ovPosSortKey, allMids), _ovPosSortVal(b, _ovPosSortKey, allMids))
  })
  // Collapse the same coin + same direction held on several accounts into one row, as the
  // mobile cards have always done. In a single account HL holds one position per coin, so
  // every group has one member and this renders exactly what it rendered before.
  // A coin sits where its first account lands in the sort, also as the phone does, and the merged
  // row names that account (_ovFeatLine) so the order explains itself.
  const groups = groupPositions(sorted.map(ap => _ovPosMember(ap, allMids)))
    .map(ms => aggregatePosGroup(ms))
  const head = `<div class="ov-pos-head">
    ${_OV_SORT_COLS.map(([k, l, r]) => `<span class="ov-sort${r ? ' ov-r' : ''}" onclick="window.__ovSortPos('${k}')">${l}${_ovSortArr(k, _ovPosSortKey, _ovPosSortDir)}</span>`).join('')}
    <span></span>
  </div>`
  const rows = groups.map(g => g.n > 1
    ? _ovMergedPosRow(g, allMids, tpslMap)
    : _ovPositionRow(g.members[0].p, allMids, tpslMap)).join('')
  return `${head}<div class="ov-pos-scroll">${rows}</div>`
}

// Sort indicator: accent ▲/▼ on the active column, faint ⇅ on the rest so the
// feature is discoverable even before the user has clicked anything.
function _ovSortArr(key, activeKey, dir) {
  return key === activeKey
    ? `<i class="ov-sort-arr">${dir === 1 ? '▲' : '▼'}</i>`
    : `<i class="ov-sort-arr ov-sort-idle">⇅</i>`
}

window.__ovSortPos = function(key) {
  if (_ovPosSortKey === key) _ovPosSortDir *= -1
  else { _ovPosSortKey = key; _ovPosSortDir = POS_FIRST_DIR }
  _ovSortSave('ovPosSortBy', 'ovPosSortDir', _ovPosSortKey, _ovPosSortDir)
  if (!_ovPosData) return
  _ovPosBody = _ovBuildPosBody(_ovPosData.positions, _ovPosData.allMids, _ovPosData.tpslMap)
  if (_ovPosTab === 'positions') { const b = document.getElementById('ovPosBody'); if (b) b.innerHTML = _ovPosBody }
}

// ── Overview orders — sortable + extra columns (matches mobile detail) ───────
const _OV_ORD_COLS = [
  ['market', 'Market', false], ['side', 'Type', false], ['size', 'Size', true],
  ['price', 'Price', true], ['value', 'Value', true], ['pnl', 'Est. PnL', true],
]

function _ovOrdSortVal(o, key, allMids) {
  const trig = parseFloat(o.triggerPx ?? 0)
  const px   = trig > 0 ? trig : parseFloat(o.limitPx ?? 0)
  const sz   = parseFloat(o.sz ?? 0)
  switch (key) {
    case 'market': return String(_lbl(o.coin)).toUpperCase()
    case 'side': {
      const isBuy = o.side === 'B' || /buy|long/i.test(o.side ?? '')
      const ot = o.orderType ?? ''
      const isTp = ot.startsWith('Take Profit') || o.triggerCondition === 'tp'
      const isSl = ot.startsWith('Stop') || o.triggerCondition === 'sl'
      return isTp ? 3 : isSl ? 2 : (isBuy ? 1 : 0)
    }
    case 'size':  return sz
    case 'price': return px
    case 'value': return px * sz
    case 'pnl':   return _ovOrderEstPnl(o) ?? -Infinity
    default:      return px * sz
  }
}

// Estimated PnL if this order fills, vs the current open position's entry. Mirrors
// the mobile order detail: meaningful for TP/SL AND reduce-only orders (e.g. a limit
// take-profit ladder) tied to a position. Returns null otherwise.
/** The position this order would act on: its coin, and in the combined view its own wallet. */
function _ovPosFor(o) {
  const list = _ovPosData?.positions ?? []
  const a = String(o?._acctAddr ?? '').toLowerCase()
  if (a) {
    const m = list.find(ap => ap.position?.coin === o.coin &&
      String(ap.position?._acctAddr ?? '').toLowerCase() === a)
    if (m) return m.position
  }
  // An order that names its wallet is never priced against another wallet's position.
  const any = list.find(ap => ap.position?.coin === o.coin)?.position ?? null
  return !a || !any?._acctAddr ? any : null
}

/**
 * What this order books if it fills.
 *
 * It used to require a Take Profit / Stop / reduce-only FLAG, which misses the commonest
 * closing order here: a grid's exit sells are plain limits carrying no flag, and they close a
 * position exactly as a take profit does. What matters is whether the order reduces a position
 * that exists — see expectedPnl() in ordergroup.js, shared with the mobile card so the two
 * cannot quote different numbers for the same order.
 */
function _ovOrderEstPnl(o) {
  const e = expectedPnl(o, _ovPosFor(o))
  return e ? e.pnl : null
}

function _ovBuildOrdBody(orders, allMids) {
  if (!orders?.length) return `<div class="ov-empty">No open orders</div>`
  const sorted = [...orders].sort((a, b) => {
    if (!_ovOrdSortKey) return 0
    if (_ovOrdSortKey === 'side') return ordSideCmp(a, b, _ovOrdSortDir)
    return ordCmp(_ovOrdSortVal(a, _ovOrdSortKey, allMids), _ovOrdSortVal(b, _ovOrdSortKey, allMids), _ovOrdSortDir)
  })
  const head = `<div class="ov-ord-head">
    ${_OV_ORD_COLS.map(([k, l, r]) => `<span class="ov-sort${r ? ' ov-r' : ''}" onclick="window.__ovSortOrd('${k}')">${l}${_ovSortArr(k, _ovOrdSortKey, _ovOrdSortDir)}</span>`).join('')}
    <span class="ov-r"></span>
  </div>`
  // Fold a ladder: a grid's twelve buys on one coin are one thing to understand. Grouped by
  // coin + side + KIND, so a take profit is never folded in with a resting limit.
  const rows = groupOrders(sorted)
    .map(g => g.length > 1 ? _ovMergedOrdRow(aggregateOrderGroup(g), allMids) : _ovOrderRows([g[0]], allMids))
    .join('')
  return `${head}<div class="ov-pos-scroll">${rows}</div>`
}

const _ovOrdOpen = new Set()      // group ids whose member rows are showing
const _ovOgid = (g) => `${String(g.coin).replace(/[^a-z0-9]/gi, '_')}-${g.side}-${g.kind}`

window.__ovToggleOrdGroup = function(gid) {
  const el = document.getElementById('ovog-' + gid)
  const open = !_ovOrdOpen.has(gid)
  if (open) _ovOrdOpen.add(gid); else _ovOrdOpen.delete(gid)
  if (el) el.style.display = open ? 'block' : 'none'
  const chev = document.getElementById('ovoc-' + gid)
  if (chev) chev.textContent = open ? '▾' : '▸'
}

/** One row for several orders of the same coin, side and kind. */
function _ovMergedOrdRow(g, allMids) {
  const gid  = _ovOgid(g)
  const open = _ovOrdOpen.has(gid)
  const buy  = g.side === 'buy'
  const cls  = g.kind === 'tp' ? 'pos' : g.kind === 'sl' ? 'neg' : (buy ? 'pos' : 'neg')
  const tag  = g.kind === 'tp' ? 'TP' : g.kind === 'sl' ? 'SL' : (buy ? 'BUY' : 'SELL')
  const away = nearestAwayPct(g, parseFloat(allMids?.[g.coin] ?? 0))
  // What the whole ladder books. Null when none of its rungs close anything -- an opening
  // ladder has nothing to book, and a zero there would read as "breaks even".
  // Each order against its own wallet's position, not the first member's: a group spans accounts.
  const _gp  = groupExpectedPnl(g.members, _ovPosFor)
  const price = g.spread
    ? `$${fmtPrice(g.loPx)}<i class="ov-roe">to $${fmtPrice(g.hiPx)}</i>`
    : `$${fmtPrice(g.avgPx)}`
  return `<div class="ov-pos-item ov-pos-group">
    <div class="ov-ord-row ov-pos-grouprow" style="cursor:pointer" onclick="window.__ovToggleOrdGroup('${gid}')">
      <span class="ov-pos-mkt">${_ovCoinIcon(g.coin)}<span class="ov-pos-info"><b>${esc(_lbl(g.coin))}</b><i>×${g.n} ${
        (ORDER_KIND_LABEL[g.kind] ?? g.kind).toLowerCase()}${g.accounts.length > 1 ? ` · ${g.accounts.length} accounts` : ''}</i></span></span>
      <span class="ov-side-badge ${cls}">${tag}</span>
      <span class="ov-r mono">${fmtSize(g.totSz)}</span>
      <span class="ov-r mono">${price}</span>
      <span class="ov-r mono">$${fmtUSD(g.notional)}</span>
      ${_gp == null
        ? `<span class="ov-r mono" style="color:var(--muted)">${away == null ? '—'
            : (Math.abs(away) < 0.005 ? 'at mark' : (away > 0 ? '+' : '') + away.toFixed(2) + '%')}</span>`
        : `<span class="ov-r mono ${_gp >= 0 ? 'pos' : 'neg'}">${fmtPnL(_gp).text}<i class="ov-roe">if all fill</i></span>`}
      <span class="ov-r"><i class="ov-group-chev" id="ovoc-${gid}">${open ? '▾' : '▸'}</i></span>
    </div>
    <div class="ov-pos-group-body" id="ovog-${gid}" style="display:${open ? 'block' : 'none'}">
      <div class="ov-group-note">${g.n} orders · ${g.spread ? 'a ladder from $' + fmtPrice(g.loPx) + ' to $' + fmtPrice(g.hiPx) : 'all at one price'}</div>
      ${_ovOrderRows(g.members, allMids)}
    </div>
  </div>`
}

window.__ovSortOrd = function(key) {
  if (_ovOrdSortKey === key) _ovOrdSortDir *= -1
  else { _ovOrdSortKey = key; _ovOrdSortDir = ORD_FIRST_DIR }
  _ovSortSave('ovOrdSortBy', 'ovOrdSortDir', _ovOrdSortKey, _ovOrdSortDir)
  if (!_ovOrdData) return
  _ovOrdBody = _ovBuildOrdBody(_ovOrdData.orders, _ovOrdData.allMids)
  if (_ovPosTab === 'orders') { const b = document.getElementById('ovPosBody'); if (b) b.innerHTML = _ovOrdBody }
}

function _ovOrderRows(orders, allMids) {
  return (orders || []).map(o => {
    const trig  = parseFloat(o.triggerPx ?? 0)
    const px    = trig > 0 ? trig : parseFloat(o.limitPx ?? 0)
    const sz    = parseFloat(o.sz ?? 0)
    const isBuy = o.side === 'B' || /buy|long/i.test(o.side ?? '')
    const ot    = o.orderType ?? 'Limit'
    const val   = px * sz
    const isTp  = ot.startsWith('Take Profit') || o.triggerCondition === 'tp'
    const isSl  = ot.startsWith('Stop') || o.triggerCondition === 'sl'
    const typeLabel = isTp ? 'TP' : isSl ? 'SL' : (isBuy ? 'BUY' : 'SELL')
    const typeCls   = isTp ? 'pos' : isSl ? 'neg' : (isBuy ? 'pos' : 'neg')
    const estPnl    = _ovOrderEstPnl(o)
    const pnlHtml   = estPnl == null
      ? `<span class="ov-r mono" style="color:var(--muted)">—</span>`
      : `<span class="ov-r mono ${estPnl >= 0 ? 'pos' : 'neg'}">${fmtPnL(estPnl).text}</span>`
    return `<div class="ov-ord-row">
      <span class="ov-pos-mkt">${_ovCoinIcon(o.coin)}<span class="ov-pos-info"><b>${esc(_lbl(o.coin))}</b><i>${esc(ot)}</i></span></span>
      <span class="ov-side-badge ${typeCls}">${typeLabel}</span>
      <span class="ov-r mono">${fmtSize(sz)}</span>
      <span class="ov-r mono">$${fmtPrice(px)}</span>
      <span class="ov-r mono">$${fmtUSD(val)}</span>
      ${pnlHtml}
      <span class="ov-r"><button class="ov-cancel" onclick="event.stopPropagation();window.__cancelOrder('${esc(o.coin)}',${o.oid},false,this)">✕</button></span>
    </div>`
  }).join('')
}

function _ovRecentActivity(fills) {
  // Collapse partial fills of one order (same as the History tab) so e.g. 3 partial
  // PURR fills show as a single "Opened PURR long" row, not three.
  const grouped = aggregateByHash(fills || []).sort((a, b) => b.time - a.time)
  const items = grouped.slice(0, 5).map(f => {
    const dir   = (f.dir ?? '').toLowerCase()
    // A spot (or outcome) fill is a purchase or a sale, not a position: Hyperliquid's dir for it is
    // "Buy"/"Sell", and it read as "Opened HYPE long" here while History said Buy.
    const spot  = dir === 'buy' || dir === 'sell' || isSpotCoin(f.coin) || String(f.coin).startsWith('#')
    const isClose = spot ? false : dir.includes('close') || f.closedPnl !== 0
    const sideWord = dir.includes('long') ? 'long' : dir.includes('short') ? 'short' : (f.side === 'BUY' ? 'long' : 'short')
    const head  = spot ? `${f.side === 'BUY' ? 'Bought' : 'Sold'} ${esc(_lbl(f.coin))}`
                       : `${isClose ? 'Closed' : 'Opened'} ${esc(_lbl(f.coin))} ${sideWord}`
    // A sale can still realise a result; a purchase is only what it cost.
    const pnl   = (isClose || (spot && f.side !== 'BUY')) && f.closedPnl ? f.closedPnl : 0
    const subCls = pnl ? (pnl >= 0 ? 'pos' : 'neg') : ''
    const sub   = pnl ? fmtPnL(pnl).text + ' realized'
               : '$' + fmtUSD(f.notional) + (spot ? '' : ' notional')
    const ago   = _ovTimeAgo(f.time)
    return `<div class="ov-act-row">
      ${_ovCoinIcon(f.coin)}
      <span class="ov-act-main"><b>${head}</b><i class="${subCls}">${esc(sub)}</i></span>
      <span class="ov-act-ago">${ago}</span>
    </div>`
  })
  return items.join('')
}

function _ovTimeAgo(t) {
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 90)      return Math.round(s) + 's'
  if (s < 5400)    return Math.round(s / 60) + 'm'
  if (s < 86400)   return Math.round(s / 3600) + 'h'
  return Math.round(s / 86400) + 'd'
}

// Range switcher — re-render chart + period change only
window.__ovSetRange = function(label) {
  _ovPeriod = _OV_PERIOD_KEY[label] || 'week'
  document.querySelectorAll('#ovRange .ov-range-btn').forEach(b => b.classList.toggle('active', b.textContent === label))
  const chg = _ovComputeChange(_ovPeriod)
  const pill = document.getElementById('ovChgPill')
  if (pill) {
    pill.className = 'ov-chg ' + (chg.diff >= 0 ? 'pos' : 'neg')
    pill.textContent = _ovChgText(chg)
  }
  // _ovPaintHead (called just below) restores the Equity headline from _ovHead, which still
  // held the change of the range the page was RENDERED with — so picking 1D repainted the
  // week's change under a "1D" button. Keep it in step with the range just chosen.
  if (_ovHead) {
    _ovHead.chg = _ovChgText(chg)
    _ovHead.chgCls = chg.diff >= 0 ? 'pos' : 'neg'
    _ovHead.sub = _ovHead.sub.replace(/·\s*(today|this week|this month|all time)\s*$/, '· ' + (_OV_PERIOD_LABEL[_ovPeriod] ?? 'today'))
  }
  // The caption names the period the pill is measuring, so it has to move with it. This path
  // repaints the pill without a full re-render, which is how it went stale in the first place.
  const sub = document.getElementById('ovEqSub')
  if (sub) sub.textContent = sub.textContent.replace(
    /·\s*(today|this week|this month|all time)\s*$/,
    '· ' + (_OV_PERIOD_LABEL[_ovPeriod] ?? 'today'))
  try { _ovPaintHead(renderOverviewChart(_ovPortfolio, _ovPeriod, _ovChartType, _ovFills)) } catch {}
}

// Outcome (prediction) holdings live in main.js — access via window bridges.
function _ovOcCount() { return (typeof window !== 'undefined' && window.__ovOutcomeHoldings) ? window.__ovOutcomeHoldings().length : 0 }
// Off-exchange tokens are rows in the same tab, so they count toward its number too.
function _ovSpotCount() {
  if (typeof window === 'undefined') return 0
  return (window.__ovSpotHoldings ? window.__ovSpotHoldings().length : 0) + (window.__offexCount ? window.__offexCount() : 0)
}
function _ovTabBody(tab) {
  if (tab === 'orders')   return _ovOrdBody
  if (tab === 'outcomes') return (typeof window !== 'undefined' && window.__ovBuildOcBody) ? window.__ovBuildOcBody() : `<div class="ov-empty">No outcome positions</div>`
  if (tab === 'spot')     return (typeof window !== 'undefined' && window.__ovBuildSpotBody) ? window.__ovBuildSpotBody() : `<div class="ov-empty">No spot holdings</div>`
  return _ovPosBody
}
// Fetch live outcome marks after the outcomes body is in the DOM.
function _ovRefreshOcMarks() { try { window.__ovUpdateOcMarks?.() } catch {} }

// Positions / Orders / Outcomes sub-tab switcher (one at a time)
window.__ovSetPosTab = function(tab) {
  _ovPosTab = tab
  try { localStorage.setItem('ovPosTab', tab) } catch {}
  // Scoped by [data-pt]: the Manage panel reuses .ov-postab for its own Positions/Orders
  // switcher WITHOUT a data-pt, so an unscoped query matched those too and, since their
  // dataset.pt is undefined, cleared `active` off both of them every time this ran. The
  // Manage panel lost its highlight whenever the Overview tab changed.
  document.querySelectorAll('.ov-postab[data-pt]').forEach(b => b.classList.toggle('active', b.dataset.pt === tab))
  const body = document.getElementById('ovPosBody')
  if (body) body.innerHTML = _ovTabBody(tab)
  const act = document.getElementById('ovPosAction')
  if (act) {
    // Neither "Close all" nor "Cancel all" means anything on a list of holdings.
    act.style.display = (tab === 'outcomes' || tab === 'spot') ? 'none' : ''
    act.textContent = tab === 'positions' ? 'Close all' : 'Cancel all'
  }
  if (tab === 'outcomes') _ovRefreshOcMarks()
}

window.__ovPosAction = function() {
  if (_ovPosTab === 'positions') window.__closeAllPositions?.(document.getElementById('ovPosAction'))
  else                           window.__cancelAllOrders?.()
}

// Chart type switcher (Equity / Acc. PnL / Realized)
window.__ovSetChartType = function(type) {
  _ovChartType = type
  document.querySelectorAll('#ovChartTabs .ov-ct-btn').forEach(b => b.classList.toggle('active', b.dataset.ct === type))
  try { _ovPaintHead(renderOverviewChart(_ovPortfolio, _ovPeriod, _ovChartType, _ovFills)) } catch {}
}

/**
 * The big figure above the chart follows the chart.
 *
 * Reported as: "i changed to acc. pnl instead of equity but the amount displayed is still the
 * equity. in mobile it works like its suppossed". The switcher only ever redrew the canvas, so
 * the headline went on saying Account Value while the line below it plotted PnL — two numbers
 * side by side describing different things, with only the chart's shape to tell you which.
 *
 * It is painted from the summary the chart RETURNS, not from a second calculation, so the two
 * cannot drift apart again. Equity mode restores the header the page was built with.
 */
function _ovPaintHead(sum) {
  const lblEl = document.querySelector('.ov-equity .ov-label')
  const valEl = document.querySelector('.ov-equity .ov-eq-val')
  const chgEl = document.getElementById('ovChgPill')
  const subEl = document.getElementById('ovEqSub')
  if (!lblEl || !valEl || !_ovHead) return

  if (!sum || sum.type === 'value') {
    lblEl.textContent = _ovHead.label
    valEl.textContent = _ovHead.value
    valEl.style.color = ''
    if (chgEl) { chgEl.textContent = _ovHead.chg; chgEl.className = 'ov-chg ' + _ovHead.chgCls }
    if (subEl) subEl.textContent = _ovHead.sub
    return
  }

  const v    = sum.last
  const sign = v >= 0 ? '+' : '-'
  const cls  = v >= 0 ? 'pos' : 'neg'
  const per  = _OV_PERIOD_LABEL[_ovPeriod] ?? 'today'
  lblEl.textContent = (sum.type === 'realized' ? 'Realized PnL · ' : 'Accumulated PnL · ') + per
  valEl.textContent = sign + '$' + fmtUSD(Math.abs(v))
  valEl.style.color = v >= 0 ? 'var(--green)' : 'var(--red)'
  // The same basis the mobile sheet divides by: the capital held when the window opened.
  const pct = sum.baseRef ? (v / sum.baseRef) * 100 : null
  if (chgEl) {
    chgEl.textContent = pct == null ? '—' : (pct >= 0 ? '+' : '-') + Math.abs(pct).toFixed(2) + '%'
    chgEl.className   = 'ov-chg ' + cls
  }
  if (subEl) {
    subEl.textContent = sum.baseRef
      ? 'on $' + fmtUSD(sum.baseRef) + ' at the start of ' + per
      : 'no starting balance to measure against'
  }
}


// ─── SPOT TAB ────────────────────────────────────────────────────────────────
export function renderSpot(spotState, ocTokenMap = {}) {
  const bals  = (spotState.balances ?? []).filter(b => parseFloat(b.total) > 0)
  const tbody = document.getElementById('spotTbody')

  const _sc = document.getElementById('spotCount')
  if (_sc) _sc.textContent = bals.length
  document.getElementById('spotCountBig').textContent = bals.length

  if (bals.length === 0) {
    tbody.innerHTML = emptyRow(4, '💰', 'No spot balances')
    return
  }

  tbody.innerHTML = bals.map(b => {
    const total = parseFloat(b.total)
    const hold  = parseFloat(b.hold ?? 0)
    const avail = total - hold
    return `<tr>
      <td><b>${esc(ocCoinLabel(b.coin, ocTokenMap))}</b></td>
      <td>${fmtSize(total)}</td>
      <td>${fmtSize(hold)}</td>
      <td class="pos">${fmtSize(avail)}</td>
    </tr>`
  }).join('')
}

// ─── ORDERS TAB ──────────────────────────────────────────────────────────────
// Friendly label for a coin: prediction-market "#N" codes resolve to their
// market name + side via ocTokenMap (e.g. "#2170" → "USA Yes"); else strip the
// HIP-3 dex prefix as usual.
function ocCoinLabel(coin, ocTokenMap) {
  if (typeof coin === 'string' && (coin[0] === '#' || coin[0] === '+')) {
    const t = ocTokenMap?.['#' + coin.slice(1)]
    if (t && t.name) return `${t.name} ${t.side ?? ''}`.trim()
    // Settled outcome we never cached — decode to a readable placeholder.
    if (typeof window !== 'undefined' && window._ocFallbackLabel) return window._ocFallbackLabel(coin)
  }
  return coinLabel(coin)
}

export function renderOrders(openOrders, perpState, ocTokenMap = {}) {
  const tbody = document.getElementById('ordersTbody')

  const _oc  = document.getElementById('ordCount');    if (_oc)  _oc.textContent  = openOrders.length
  const _ocb = document.getElementById('ordCountBig'); if (_ocb) _ocb.textContent = openOrders.length
  if (!tbody) return   // Orders tab removed — orders now render on the Overview

  // Update sortable headers
  const thead = document.querySelector('#ordersTable thead tr')
  if (thead) {
    const k = _ordSortKey, d = _ordSortDir
    thead.innerHTML =
      _thOrd('coin',  'Coin',  k, d) +
      '<th>Intent</th>' +
      _thOrd('size',  'Size',  k, d) +
      _thOrd('price', 'Price', k, d) +
      '<th>Margin</th><th>Expected P&amp;L</th><th>Actions</th>'
  }

  if (openOrders.length === 0) {
    tbody.innerHTML = emptyRow(7, '📋', 'No open orders')
    return
  }

  // Apply sort
  let orders = openOrders
  if (_ordSortKey) {
    orders = [...openOrders].sort((a, b) => {
      let av, bv
      if (_ordSortKey === 'coin') { av = a.coin; bv = b.coin }
      else if (_ordSortKey === 'size') { av = parseFloat(a.sz ?? 0); bv = parseFloat(b.sz ?? 0) }
      else if (_ordSortKey === 'price') {
        // triggerPx is "0.0" (string, not null) on plain limit orders — `??`
        // never falls through, so use numeric-or to pick the real price
        av = parseFloat(a.triggerPx ?? 0) || parseFloat(a.limitPx ?? 0)
        bv = parseFloat(b.triggerPx ?? 0) || parseFloat(b.limitPx ?? 0)
      }
      return typeof av === 'string'
        ? av.localeCompare(bv) * _ordSortDir
        : (av - bv) * _ordSortDir
    })
  }

  // How many orders rest on each asset AND SIDE, so a row can offer to clear that whole side.
  // Keyed on the EXACT coin id: HIP-3 markets are dex-prefixed and renamed for display, so two
  // markets can share a label and counting by label would offer to cancel the wrong one.
  // Per side because a ladder usually has a position resting against it on the other one.
  const sideKey    = (o) => o.coin + '|' + (o.side === 'B' ? 'buy' : 'sell')
  const coinCounts = {}
  for (const o of openOrders) coinCounts[sideKey(o)] = (coinCounts[sideKey(o)] ?? 0) + 1

  // Build a quick lookup: coin → position data
  const posMap = {}
  for (const ap of (perpState?.assetPositions ?? [])) {
    const p = ap.position ?? ap
    posMap[p.coin] = p
  }

  tbody.innerHTML = orders.map(o => {
    const isTrigger = o.isTrigger || (parseFloat(o.triggerPx ?? 0) > 0)
    const triggerPx = parseFloat(o.triggerPx ?? 0)
    const limitPx   = parseFloat(o.limitPx  ?? 0)
    const displayPx = isTrigger && triggerPx > 0 ? triggerPx : limitPx
    const sz        = parseFloat(o.sz ?? 0)

    // ── Intent badge — use frontendOpenOrders' explicit orderType ────────────
    // orderType from frontendOpenOrders: "Take Profit Market", "Take Profit Limit",
    // "Stop Market", "Stop Limit", "Limit", "Market"
    const orderType = o.orderType ?? ''
    const isTp    = orderType.startsWith('Take Profit') || o.triggerCondition === 'tp'
    const isSl    = orderType.startsWith('Stop')        || o.triggerCondition === 'sl'
    const isBuy   = o.side === 'B'

    let intentLabel, intentCls
    if (isTp) {
      intentLabel = 'Take Profit'; intentCls = 'badge-tp'
    } else if (isSl) {
      intentLabel = 'Stop Loss';   intentCls = 'badge-sl'
    } else if (o.reduceOnly) {
      intentLabel = isBuy ? 'Close Short' : 'Close Long'
      intentCls   = 'badge-reduce'
    } else {
      intentLabel = isBuy ? 'Open Long' : 'Open Short'
      intentCls   = isBuy ? 'badge-long' : 'badge-short'
    }

    // Use the exact orderType string HL provides (e.g. "Take Profit Limit", "Stop Market")
    const orderKind = orderType || (isTrigger
      ? (limitPx > 0 && limitPx !== triggerPx ? 'Stop Limit' : 'Stop Market')
      : 'Limit')
    // Strip "Take Profit" / "Stop" prefix for compact mobile subtitle
    const orderKindShort = orderKind.replace(/^(Take Profit|Stop)\s*/i, '') || orderKind

    const priceDetail = isTrigger && triggerPx > 0 && limitPx > 0 && limitPx !== triggerPx
      ? `<div style="color:var(--muted);font-size:9px;margin-top:2px">Entry $${fmtPrice(limitPx)}</div>`
      : ''

    // ── Margin & P&L if hit ───────────────────────────────────────────────────
    const pos      = posMap[o.coin]
    const entryPx  = pos ? parseFloat(pos.entryPx ?? 0) : 0
    const posSzi   = pos ? parseFloat(pos.szi   ?? 0) : 0
    const isLong   = posSzi > 0
    // For position-level TP/SL, HL sets sz="0.0" meaning "close entire position".
    // Use actual position size as the effective size for P&L calculation.
    const effectiveSz = sz > 0 ? sz : Math.abs(posSzi)

    // Margin: for reduce-only orders use position's marginUsed;
    // for open orders estimate from notional / leverage
    let marginHtml = '<span style="color:var(--muted)">—</span>'
    if (pos && (isTp || isSl || o.reduceOnly)) {
      marginHtml = `$${fmtUSD(parseFloat(pos.marginUsed ?? 0))}`
    }

    // P&L if hit: only meaningful for TP/SL and reduce-only orders tied to a position
    let pnlHtml = '<span style="color:var(--muted)">—</span>'
    if (entryPx > 0 && displayPx > 0 && (isTp || isSl || o.reduceOnly)) {
      const pnl = isLong
        ? (displayPx - entryPx) * effectiveSz
        : (entryPx - displayPx) * effectiveSz
      const cls  = pnl >= 0 ? 'pos' : 'neg'
      const sign = pnl >= 0 ? '+' : ''
      pnlHtml = `<span class="${cls}" style="font-family:'JetBrains Mono',monospace;font-weight:700">${sign}$${fmtUSD(Math.abs(pnl))}</span>`
      // Show % ROE on margin
      if (pos?.marginUsed) {
        const margin = parseFloat(pos.marginUsed)
        const roe    = margin > 0 ? (pnl / margin) * 100 : 0
        const rSign  = roe >= 0 ? '+' : ''
        pnlHtml += `<div style="font-size:9px;color:var(--muted);margin-top:1px">${rSign}${roe.toFixed(1)}% on margin</div>`
      }
    }

    const orderValue = effectiveSz * displayPx
    const eid = `ord-expand-${o.oid}`

    return `<tr>
      <td>
        <div style="display:flex;align-items:center;gap:6px">
          <button class="row-expand-btn" onclick="window.__toggleRowExpand('${eid}')" aria-label="expand">&#8964;</button>
          <b>${esc(ocCoinLabel(o.coin, ocTokenMap))}</b>
        </div>
      </td>
      <td><span class="badge ${intentCls}">${esc(intentLabel)}</span></td>
      <td>${fmtSize(effectiveSz > 0 ? effectiveSz : sz)} ${esc(ocCoinLabel(o.coin, ocTokenMap))}<div style="font-size:10px;color:var(--muted);margin-top:2px">Value $${fmtUSD(orderValue)}</div></td>
      <td>$${fmtPrice(displayPx)}${priceDetail}</td>
      <td style="font-family:'JetBrains Mono',monospace">${marginHtml}</td>
      <td>${pnlHtml}</td>
      <td>
        <button class="manage-btn"
          onclick="window.__openEditOrderModal('${esc(o.coin)}',${o.oid},${o.side === 'B'},${effectiveSz},${displayPx},'${isTp ? 'tp' : isSl ? 'sl' : ''}',${isTrigger})">
          ✏ Edit
        </button>
        <button class="manage-btn close"
          onclick="window.__cancelOrder('${esc(o.coin)}', ${o.oid}, ${!!o.isPositionTpsl})">
          ✕ Cancel
        </button>${(coinCounts[sideKey(o)] ?? 0) > 1 ? `
        <button class="manage-btn close" title="Cancel every resting ${o.side === 'B' ? 'buy' : 'sell'} order on this asset"
          onclick="window.__cancelCoinOrders('${esc(o.coin)}','${o.side}')">
          ✕ All ${coinCounts[sideKey(o)]} ${o.side === 'B' ? 'buys' : 'sells'}
        </button>` : ''}
      </td>
    </tr>
    <tr class="row-expand-detail" id="${eid}">
      <td colspan="7">
        <div class="row-expand-grid">
          <div class="row-expand-item"><span>Size</span><span>${fmtSize(effectiveSz > 0 ? effectiveSz : sz)} ${esc(ocCoinLabel(o.coin, ocTokenMap))}</span></div>
          <div class="row-expand-item"><span>Order Value</span><span>$${fmtUSD(orderValue)}</span></div>
          <div class="row-expand-item"><span>Margin</span><span>${marginHtml}</span></div>
          <div class="row-expand-item"><span>P&L if Hit</span><span>${pnlHtml}</span></div>
        </div>
      </td>
    </tr>`
  }).join('')
}

// ─── TRADE HISTORY TAB ───────────────────────────────────────────────────────
// Collapse partial fills of the same order (shared hash) into one trade row.
export function aggregateByHash(fills) {
  const groups = new Map()
  for (const f of fills) {
    // Collapse partial fills of ONE order. Group by oid (unique per order); HL returns
    // hash=0x0…0 for a whole class of fills, so grouping by hash merged unrelated orders
    // into a phantom row at a blended price. Fall back to tid (unique per fill) so a
    // missing oid never merges distinct fills.
    // oids are unique per account, so in the combined "All Accounts" view the key must
    // also carry the account or two wallets' orders could merge into one phantom row.
    const acctKey = f._acctAddr ? f._acctAddr + '|' : ''
    const key = acctKey + (f.oid != null ? `oid_${f.oid}`
      : (f.hash && !/^0x0+$/.test(f.hash) ? f.hash : `tid_${f.tid ?? f.time + '_' + f.coin + '_' + f.px}`))
    if (!groups.has(key)) {
      groups.set(key, { time: f.time, timeStr: f.timeStr, coin: f.coin, side: f.side,
        dir: f.dir, sz: 0, notional: 0, fee: 0, feeToken: f.feeToken, closedPnl: 0, hash: f.hash,
        oid: f.oid ?? null, _acct: f._acct, _acctAddr: f._acctAddr })
    }
    const g = groups.get(key)
    g.sz += f.sz; g.notional += f.notional; g.fee += f.fee; g.closedPnl += f.closedPnl
    if (f.time > g.time) { g.time = f.time; g.timeStr = f.timeStr }
  }
  return Array.from(groups.values()).map(g => ({ ...g, px: g.sz > 0 ? g.notional / g.sz : 0 }))
}

/**
 * Trades whose worst point has been asked for, keyed by the row that asked.
 *
 * Nothing is fetched until a row is opened AND the button is pressed. A page of history is
 * twenty rows; fetching a candle window for each on render would be twenty requests against
 * an IP budget shared with the price feed, the book and every bot.
 */
const _ddTrips = new Map()

// Public /info, the same endpoint any browser tab can call. No key, no account.
async function _ddCandles(coin, interval, startTime, endTime) {
  const r = await _hlInfo({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } })
  if (!r.ok) throw new Error('candles ' + r.status)
  return r.json()
}

window.__ddShow = async function(eid) {
  const el = document.getElementById('dd-' + eid)
  const trip = _ddTrips.get(eid)
  if (!el || !trip) return
  el.textContent = '…'
  const d = await drawdownFor(trip, _ddCandles)
  if (!d) {
    // Could not read the price path. Saying "-$0.00" here would claim the trade never went
    // against you, which is the one thing we do not know.
    el.textContent = '—'
    el.title = 'Could not load the price history for this trade'
    return
  }
  el.className = d.usd < 0 ? 'neg' : 'neu'
  el.textContent = (d.usd < 0 ? '-$' + fmtUSD(Math.abs(d.usd)) : '$0.00') +
    ' (' + d.pct.toFixed(2) + '%)'
  el.title = 'Worst unrealised point: $' + fmtPrice(d.px) +
    (d.at ? ' at ' + fmtTime(d.at) : '')
  // The same price path answers the mirror question — one fetch for both.
  const up = document.getElementById('du-' + eid)
  if (up && d.up) {
    up.className = d.up.usd > 0 ? 'pos' : 'neu'
    up.textContent = (d.up.usd > 0 ? '+$' + fmtUSD(d.up.usd) : '$0.00') + ' (+' + d.up.pct.toFixed(2) + '%)'
    up.title = d.up.px ? 'Best unrealised point: $' + fmtPrice(d.up.px) + (d.up.at ? ' at ' + fmtTime(d.up.at) : '') : ''
  }
}

/**
 * The leverage setting an order went in at, when this app placed it (src/levlog.js). Nothing for
 * an order it did not record: Hyperliquid's fills carry no leverage, and a guess would read as fact.
 */
export function levPill(oid) {
  const r = levOf(oid)
  return r ? ` <span class="lev-pill" title="Leverage setting when this order was placed">${esc(levLabel(r))}</span>` : ''
}

export function renderTrades(fills) {
  const tbody = document.getElementById('tradesTbody')

  let trades = aggregateByHash(fills)
  // Round trips for the whole fill history, so a closing fill can be traced back to the
  // entry it belongs to. Pure and cheap -- it is the candle fetch that costs, and that only
  // happens when a row asks.
  const _trips = pairTrades(fills)

  // Optional date-range filter (History tab header inputs)
  const _from = document.getElementById('fillDateFrom')?.value
  const _to   = document.getElementById('fillDateTo')?.value
  if (_from) { const t0 = new Date(_from + 'T00:00:00').getTime();     trades = trades.filter(t => t.time >= t0) }
  if (_to)   { const t1 = new Date(_to   + 'T23:59:59.999').getTime(); trades = trades.filter(t => t.time <= t1) }

  document.getElementById('fillCount').textContent    = trades.length
  document.getElementById('fillCountBig').textContent = trades.length

  if (trades.length === 0) {
    tbody.innerHTML = emptyRow(7, '📈', 'No trade history')
    return
  }

  const LIMIT  = window.innerWidth <= 768 ? 10 : 20
  const sorted = trades.sort((a, b) => b.time - a.time)
  const pages  = Math.ceil(sorted.length / LIMIT)
  _tradesPage  = Math.min(_tradesPage, pages - 1)
  const start  = _tradesPage * LIMIT
  const visible = sorted.slice(start, start + LIMIT)

  const isMobile = window.innerWidth <= 768

  const rowHtml = visible.map(t => {
    const hasPnl  = t.closedPnl !== 0
    const netPnl  = t.closedPnl - t.fee
    const pnl     = fmtPnL(netPnl)
    const dir     = t.dir || (t.side === 'BUY' ? 'Open Long' : 'Open Short')
    const isClose = dir.toLowerCase().includes('close')
    const eid     = `fill-expand-${t.hash || t.time + '_' + t.coin}`
    const sizeCell = `${fmtSize(t.sz)}<div style="font-size:10px;color:var(--muted)">$${fmtUSD(t.notional)}</div>`
    // Share card for a closed trade: derive entry/exit + return-on-cost from the fill.
    // Position side = opposite of a closing fill's side (a sell closes a long);
    // outcome positions are always long (settlement fills have no long/short word).
    const _isOc     = typeof t.coin === 'string' && (t.coin[0] === '#' || t.coin[0] === '+')
    const _sideLong = _isOc ? true
                    : /long/i.test(dir)  ? true
                    : /short/i.test(dir) ? false
                    : t.side !== 'BUY'
    const _cost     = _sideLong ? (t.notional - t.closedPnl) : (t.notional + t.closedPnl)
    const _entryPx  = (t.sz > 0 && _cost > 0) ? _cost / t.sz : t.px
    const _priceRet = _cost > 0 ? (t.closedPnl / _cost) * 100 : 0
    const _entryStr = _isOc ? _entryPx.toFixed(5) : '$' + fmtPrice(_entryPx)
    const _markStr  = _isOc ? Number(t.px).toFixed(5) : '$' + fmtPrice(t.px)
    const _sideStr  = _isOc ? '' : (_sideLong ? 'LONG' : 'SHORT')
    const _shareCall = `window.__shareTrade('${_jss(t.coin)}',{title:'${_jss(_lbl(t.coin))}',side:'${_sideStr}',roePct:${_priceRet.toFixed(2)},entry:'${_entryStr}',mark:'${_markStr}'})`
    const shareBtn  = hasPnl ? ` <button class="trade-share-btn" title="Share this trade" onclick="event.stopPropagation();${_shareCall}">↗</button>` : ''
    // The round trip this fill CLOSED, matched on the market and the moment. A fill that
    // opened or added to a position did not end a trade, so it has no drawdown of its own.
    const _trip = hasPnl
      ? _trips.find(x => x.coin === t.coin && !x.open && Math.abs((x.exitTime ?? 0) - t.time) < 1000)
      : null
    if (_trip) _ddTrips.set(eid, _trip)
    const tapExpand = isMobile ? `onclick="window.__toggleRowExpand('${eid}')" style="cursor:pointer"` : ''
    const mainRow  = `<tr ${tapExpand}>
      <td style="color:var(--muted);white-space:nowrap;font-size:11px">
        <div style="display:flex;align-items:center;gap:6px">
          ${isMobile ? `<span class="row-expand-btn" id="btn-${eid}">&#8964;</span>` : ''}
          ${esc(t.timeStr)}
        </div>
      </td>
      <td><b>${esc(_lbl(t.coin))}</b>${t._acct ? ` <span class="acct-pill notranslate">${esc(t._acct)}</span>` : ''}</td>
      <td><span class="dir-badge ${_dirBadgeCls(dir)}">${esc(dir)}</span>${levPill(t.oid)}</td>
      <td>${sizeCell}</td>
      <td>$${fmtPrice(t.px)}</td>
      <td class="${hasPnl ? pnl.cls : 'muted'}" style="white-space:nowrap">${hasPnl ? pnl.text : '—'}${isMobile ? '' : shareBtn}</td>
      <td class="neg" style="font-size:11px">-$${fmtUSD(t.fee)}</td>
    </tr>`
    const expandRow = isMobile ? `<tr class="row-expand-detail" id="${eid}">
      <td colspan="7">
        <div class="row-expand-grid">
          <div class="row-expand-item"><span>Price</span><span>$${fmtPrice(t.px)}</span></div>
          <div class="row-expand-item"><span>Size</span><span>${fmtSize(t.sz)} ${esc(_lbl(t.coin))}<div style="font-size:10px;color:var(--muted)">$${fmtUSD(t.notional)}</div></span></div>
          <div class="row-expand-item"><span>Closed PnL</span><span class="${fmtPnL(t.closedPnl).cls}">${hasPnl ? fmtPnL(t.closedPnl).text : '—'}</span></div>
          <div class="row-expand-item"><span>Fee</span><span class="neg">-$${fmtUSD(t.fee)} ${esc(t.feeToken ?? 'USDC')}</span></div>
          <div class="row-expand-item"><span>Net PnL</span><span class="${fmtPnL(netPnl).cls}">${hasPnl ? fmtPnL(netPnl).text : '—'}</span></div>
          <div class="row-expand-item"><span>Direction</span><span class="dir-badge ${_dirBadgeCls(dir)}">${esc(dir)}</span></div>
          <div class="row-expand-item"><span>Max drawdown</span><span id="dd-${eid}" class="neu">${
            _trip
              ? `<button class="dd-btn" onclick="event.stopPropagation();window.__ddShow('${eid}')">Show</button>`
              : '—'}</span></div>
          <div class="row-expand-item"><span>Max upside</span><span id="du-${eid}" class="neu">${
            _trip
              ? `<button class="dd-btn" onclick="event.stopPropagation();window.__ddShow('${eid}')">Show</button>`
              : '—'}</span></div>
        </div>
        ${hasPnl ? `<button class="trade-share-btn-full" onclick="event.stopPropagation();${_shareCall}">↗ Share this trade</button>` : ''}
      </td>
    </tr>` : ''
    return mainRow + expandRow
  }).join('')

  const paginationRow = pages > 1
    ? `<tr><td colspan="7" style="text-align:center;padding:10px 0">
        <div style="display:inline-flex;align-items:center;gap:12px">
          <button class="btn-sm" onclick="window.__tradesPrevPage()" ${_tradesPage === 0 ? 'disabled' : ''} style="padding:5px 10px">&#8249;</button>
          <span style="font-size:11px;color:var(--muted);font-family:'JetBrains Mono',monospace">${_tradesPage + 1} / ${pages}</span>
          <button class="btn-sm" onclick="window.__tradesNextPage()" ${_tradesPage >= pages - 1 ? 'disabled' : ''} style="padding:5px 10px">&#8250;</button>
        </div>
       </td></tr>`
    : ''

  tbody.innerHTML = rowHtml + paginationRow
}


// ─── PORTFOLIO STATS ──────────────────────────────────────────────────────────
export function renderPortfolioStats({ perpState, spotState, fills, funding, portfolio = [], webData = null, comboValue = null, comboPending = false }) {
  // HL "Portfolio Value" — the portfolio endpoint is HL's own unified account value
  const _perpVal      = parseFloat((perpState.marginSummary ?? {}).accountValue ?? 0)
  const _spotUSDCTot  = parseFloat((spotState?.balances ?? []).find(b => b.coin === 'USDC')?.total ?? 0)
  // Same rule as the overview hero: in All Accounts the caller's server-anchored figure wins,
  // because summing perpState here is the per-device basis and this tab would otherwise
  // disagree with the headline one tab over.
  const _localVal     = liveAccountValue(portfolio, _perpVal, _spotUSDCTot, perpState?.assetPositions)
  const accountValue  = Number.isFinite(comboValue) && comboValue > 0 ? comboValue : _localVal
  // Same withholding rule as the overview hero: with a wallet errored the local sum is short
  // by that wallet, and printing it here would contradict the dash one tab over.
  const _oxAdd2       = (typeof window !== 'undefined' && window.__offexBalanceAdd) ? (window.__offexBalanceAdd() || 0) : 0
  const acctValStr    = comboPending ? '—' : '$' + fmtUSD(accountValue + _oxAdd2)

  const totalUnrPnl  = (perpState.assetPositions ?? []).reduce(
    (s, p) => s + parseFloat(p.position.unrealizedPnl ?? 0), 0
  )
  const realizedPnl  = fills.reduce((s, f) => s + f.closedPnl, 0)

  // Withdrawable: perp withdrawable + free spot USDC (matches overview)
  const perpWdraw    = parseFloat(perpState.withdrawable ?? 0)
  const spotUSDC     = (spotState?.balances ?? []).find(b => b.coin === 'USDC')
  const spotUSDCFree = spotUSDC ? Math.max(0, parseFloat(spotUSDC.total ?? 0) - parseFloat(spotUSDC.hold ?? 0)) : 0
  const withdrawable = perpWdraw + spotUSDCFree

  // Health = 100 − HL's Unified Account Ratio. Same algorithm as computeAcctStats; this is the
  // overview's copy of it, and it had the same two faults.
  const cms          = perpState.crossMarginSummary ?? {}
  const marginUsed   = parseFloat(cms.totalMarginUsed ?? 0)
  const maintMargin  = parseFloat(perpState.crossMaintenanceMarginUsed ?? 0)
  const _dexStates2  = perpState?._dexStates
    ?? [{ crossMaintenanceMarginUsed: maintMargin, assetPositions: perpState.assetPositions ?? [] }]
  const healthPct    = accountHealth(_dexStates2, spotState?.balances)
    ?? approxHealth(maintMargin, accountValue) ?? 100
  const healthStr    = accountValue > 0 ? healthPct.toFixed(1) + '%' : '—'
  const healthCls    = healthPct > 60 ? 'pos' : healthPct > 30 ? 'neu' : 'neg'

  const stats = [
    {
      label: 'Account Value',
      value: acctValStr,
      sub:   'Total perp equity',
      cls:   'neu',
    },
    {
      label: 'Unrealized PnL',
      value: fmtPnL(totalUnrPnl).text,
      sub:   'Open positions mark-to-market',
      cls:   fmtPnL(totalUnrPnl).cls,
    },
    {
      label: 'Realized PnL',
      value: fmtPnL(realizedPnl).text,
      sub:   'Sum of all closed trades',
      cls:   fmtPnL(realizedPnl).cls,
    },
    {
      label: 'Withdrawable',
      value: '$' + fmtUSD(withdrawable),
      sub:   'Perp + free spot USDC',
      cls:   'neu',
    },
    {
      label: 'Account Health',
      value: healthStr,
      sub:   'Equity above maintenance margin',
      cls:   healthCls,
    },
  ]

  document.getElementById('portfolioStats').innerHTML = stats.map(s => `
    <div class="stat-card">
      <div class="stat-label">${esc(s.label)}</div>
      <div class="stat-value ${s.cls}">${esc(s.value)}</div>
      ${s.sub ? `<div class="stat-sub">${esc(s.sub)}</div>` : ''}
    </div>`).join('')
}

// ─── MARKETS — POKEMON CARD GRID ─────────────────────────────────────────────

const COIN_COLORS = {
  BTC:   '#f7931a', ETH:   '#627eea', SOL:   '#9945ff',
  HYPE:  '#00ffcc', BNB:   '#f0b90b', XRP:   '#0085c0',
  DOGE:  '#c2a633', AVAX:  '#e84142', MATIC: '#8247e5',
  LINK:  '#2a5ada', UNI:   '#ff007a', PEPE:  '#3d9e40',
  WIF:   '#e17b3e', BONK:  '#f5850c', SUI:   '#4da2ff',
  ARB:   '#28a0f0', OP:    '#ff0420', INJ:   '#00c2ff',
  TIA:   '#7b2fff', SEI:   '#9e1aff', APT:   '#00c2a8',
  NEAR:  '#00c08b', FTM:   '#1969ff', ATOM:  '#6f4cff',
}

function coinColor(coin) {
  return COIN_COLORS[coin] ?? '#00ffcc'
}

function coinLogoUrl(coin) {
  return `https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/128/color/${coin.toLowerCase()}.png`
}

export function computeCoinStats(coin, coinFills, price) {
  let totalPnl = 0, volume = 0

  for (const f of coinFills) {
    volume   += f.notional
    totalPnl += f.closedPnl
  }

  // One ORDER is one trade (src/tradegroup.js). These were buckets of an hour, which counted
  // a single close filled in six pieces as six closes — reported on a one-short account that
  // read "14 trades · 6 closed".
  let longs = 0, shorts = 0, longsWon = 0, shortsWon = 0
  for (const g of groupTrades(coinFills)) {
    const dir     = (g.dir ?? '').toLowerCase()
    const isClose = g.closedPnl !== 0 || dir.includes('close')
    if (!isClose) continue
    const wasLong  = dir.includes('close long')  || (!dir.includes('short') && g.rawSide === 'A')
    const wasShort = dir.includes('close short') || (dir.includes('short') && g.rawSide === 'B')
    if (!wasLong && !wasShort) continue
    const net = g.closedPnl
    if (wasLong)  { longs++;  if (net > 0) longsWon++ }
    else          { shorts++; if (net > 0) shortsWon++ }
  }

  const avgHoldMs = computeAvgHoldTime(coinFills)
  // `fills` is the raw count (still used where the pieces matter); `trades` is what a person
  // did — and what every "N trades" on screen must print.
  return { coin, price, longs, shorts, longsWon, shortsWon, totalPnl, volume,
           fills: coinFills.length, trades: countTrades(coinFills), avgHoldMs }
}

export function renderCoinCard(stats, _price, isSearchResult = false) {
  const color   = coinColor(stats.coin)
  const logo    = coinLogoUrl(stats.coin)
  const pnlCls  = stats.totalPnl >= 0 ? 'pos' : 'neg'
  const pnlSign = stats.totalPnl >= 0 ? '+' : '-'
  const id      = isSearchResult ? 'pokemonSearchCard' : ''
  // Outcome-market coins are raw ids ("#7391") — resolve to the market question
  // via the main-app hook so the card reads like a market, not an asset id.
  const label   = (stats.coin[0] === '#' || stats.coin[0] === '+') && typeof window.__ocLabel === 'function'
    ? window.__ocLabel(stats.coin) : stats.coin
  const isLong  = label !== stats.coin
  const symHtml = isLong
    ? `<div class="pokemon-coin-symbol" style="font-size:12px;line-height:1.25;white-space:normal;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden" title="${esc(label)}">${esc(label)}</div>`
    : `<div class="pokemon-coin-symbol">${esc(label)}</div>`

  return `
    <div class="pokemon-card" style="--coin-color:${color}" ${id ? `id="${id}"` : ''}
         onclick="window.__showMarketDetail('${esc(stats.coin)}', ${stats.price})">
      <div class="pokemon-card-inner">
        <div class="pokemon-logo-wrap">
          <img class="pokemon-logo-img" src="${logo}" alt="${esc(stats.coin)}"
               onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"/>
          <div class="pokemon-logo-fallback" style="display:none;background:${color}22;color:${color}">
            ${esc(isLong ? '🎯' : stats.coin.slice(0, 3))}
          </div>
        </div>
        ${symHtml}
        <div class="pokemon-coin-price">${stats.price > 0 ? '$' + fmtPrice(stats.price) : '—'}</div>
        <div class="pokemon-divider"></div>
        <div class="pokemon-stats-grid">
          <div class="pokemon-stat">
            <div class="pokemon-stat-label">Longs</div>
            <div class="pokemon-stat-val pos">${stats.longs}</div>
          </div>
          <div class="pokemon-stat">
            <div class="pokemon-stat-label">Shorts</div>
            <div class="pokemon-stat-val neg">${stats.shorts}</div>
          </div>
          <div class="pokemon-stat">
            <div class="pokemon-stat-label">Long Won</div>
            <div class="pokemon-stat-val pos">${stats.longsWon}</div>
          </div>
          <div class="pokemon-stat">
            <div class="pokemon-stat-label">Short Won</div>
            <div class="pokemon-stat-val neg">${stats.shortsWon}</div>
          </div>
          <div class="pokemon-stat" style="grid-column:1/-1">
            <div class="pokemon-stat-label">Avg Hold Time</div>
            <div class="pokemon-stat-val">${fmtDuration(stats.avgHoldMs)}</div>
          </div>
        </div>
        <div class="pokemon-pnl ${pnlCls}">
          ${pnlSign}$${fmtUSD(Math.abs(stats.totalPnl))}
        </div>
        <div class="pokemon-vol">Vol $${fmtCompact(stats.volume)}</div>
      </div>
    </div>`
}

function renderSearchCard() {
  return `
    <div class="pokemon-card pokemon-card-search" id="pokemonSearchCard">
      <div class="pokemon-card-inner pokemon-card-inner-search">
        <div class="pokemon-search-plus">+</div>
        <div class="pokemon-search-label">Search Asset</div>
        <input class="pokemon-search-input" id="pokemonSearchInput"
               placeholder="BTC, ETH, SOL..."
               oninput="window.__searchMarketCard(this.value)"
               autocomplete="off" spellcheck="false"/>
        <div id="pokemonSearchResults" class="pokemon-search-results"></div>
      </div>
    </div>`
}

export function renderMarkets({ fills, allMids, perpState }) {
  const el = document.getElementById('marketsGrid')
  if (!el) return

  // Build per-coin stats from fills
  const coinMap = {}
  for (const f of fills) {
    if (!coinMap[f.coin]) coinMap[f.coin] = []
    coinMap[f.coin].push(f)
  }

  const allStats = Object.entries(coinMap)
    .map(([coin, cf]) => computeCoinStats(coin, cf, parseFloat(allMids[coin] ?? 0)))

  // Top 7 by PnL (best first) — winners section
  const winners = [...allStats]
    .sort((a, b) => b.totalPnl - a.totalPnl)
    .slice(0, 7)

  // Bottom 7 by PnL (worst first) — losses section
  const losers = [...allStats]
    .sort((a, b) => a.totalPnl - b.totalPnl)
    .filter(s => s.totalPnl < 0)
    .slice(0, 7)

  el.innerHTML = `
    <div class="markets-grid">
      ${winners.map(s => renderCoinCard(s, s.price)).join('')}
      ${renderSearchCard()}
    </div>
    <div class="markets-section-divider">
      <div class="markets-section-divider-line"></div>
      <span class="markets-section-divider-label">Biggest Losses</span>
      <div class="markets-section-divider-line"></div>
    </div>
    <div class="markets-grid">
      ${losers.length > 0
        ? losers.map(s => renderCoinCard(s, s.price)).join('') + renderSearchCard()
        : '<div class="market-empty" style="grid-column:1/-1;padding:40px 0;text-align:center;color:var(--muted)">No losing trades yet</div>'
      }
    </div>`
}

// ─── TOKEN LIST (legacy — kept for search card detail) ────────────────────────
// ─── TOKEN DETAIL ─────────────────────────────────────────────────────────────
export function renderTokenDetail(coin, price, perpState, fills) {
  const positions   = perpState.assetPositions ?? []
  const myPos       = positions.find(p => p.position.coin === coin)
  const coinFills   = fills.filter(f => f.coin === coin)
  const totalVolume = coinFills.reduce((s, f) => s + f.notional, 0)
  const totalFees   = coinFills.reduce((s, f) => s + f.fee, 0)
  const closedPnl   = coinFills.reduce((s, f) => s + f.closedPnl, 0)
  const buys        = coinFills.filter(f => f.rawSide === 'B').length
  const sells       = coinFills.filter(f => f.rawSide === 'A').length
  const pnl         = fmtPnL(closedPnl)

  let posHtml = ''
  if (myPos) {
    const pos     = myPos.position
    const side    = parseFloat(pos.szi) > 0 ? 'LONG' : 'SHORT'
    const posPnl  = fmtPnL(pos.unrealizedPnl)
    const roe     = parseFloat(pos.returnOnEquity) * 100
    posHtml = `
      <div style="margin-top:20px">
        <div class="section-title">Your Position</div>
        <div class="token-stats-grid">
          <div class="token-stat">
            <div class="token-stat-label">Side</div>
            <div class="token-stat-value">
              <span class="badge badge-${side.toLowerCase()}">${side}</span>
            </div>
          </div>
          <div class="token-stat">
            <div class="token-stat-label">Size</div>
            <div class="token-stat-value">${fmtSize(pos.szi)}</div>
          </div>
          <div class="token-stat">
            <div class="token-stat-label">Entry Price</div>
            <div class="token-stat-value">$${fmtPrice(pos.entryPx)}</div>
          </div>
          <div class="token-stat">
            <div class="token-stat-label">Unr. PnL</div>
            <div class="token-stat-value ${posPnl.cls}">${posPnl.text}</div>
          </div>
          <div class="token-stat">
            <div class="token-stat-label">ROE</div>
            <div class="token-stat-value ${roe >= 0 ? 'pos' : 'neg'}">${fmtPct(roe, true)}</div>
          </div>
          <div class="token-stat">
            <div class="token-stat-label">Liq. Price</div>
            <div class="token-stat-value neg">$${fmtPrice(pos.liquidationPx ?? 0)}</div>
          </div>
          <div class="token-stat">
            <div class="token-stat-label">Leverage</div>
            <div class="token-stat-value">${pos.leverage.value}x</div>
          </div>
          <div class="token-stat">
            <div class="token-stat-label">Margin Used</div>
            <div class="token-stat-value">$${fmtUSD(pos.marginUsed)}</div>
          </div>
        </div>
      </div>`
  }

  document.getElementById('tokenDetailCard').innerHTML = `
    <div class="token-card">
      <div class="token-name">${esc(coin)}</div>
      <div style="color:var(--muted);font-size:12px;font-family:'JetBrains Mono',monospace">PERPETUAL / USDC</div>
      <div class="token-price">$${fmtPrice(price)}</div>
      <div class="token-stats-grid">
        <div class="token-stat">
          <div class="token-stat-label">Your Trades</div>
          <div class="token-stat-value">${coinFills.length}</div>
        </div>
        <div class="token-stat">
          <div class="token-stat-label">Volume</div>
          <div class="token-stat-value">$${fmtCompact(totalVolume)}</div>
        </div>
        <div class="token-stat">
          <div class="token-stat-label">Buys / Sells</div>
          <div class="token-stat-value">${buys} / ${sells}</div>
        </div>
        <div class="token-stat">
          <div class="token-stat-label">Closed PnL</div>
          <div class="token-stat-value ${pnl.cls}">${pnl.text}</div>
        </div>
        <div class="token-stat">
          <div class="token-stat-label">Fees Paid</div>
          <div class="token-stat-value neg">$${fmtUSD(totalFees)}</div>
        </div>
        <div class="token-stat">
          <div class="token-stat-label">Net (PnL - Fees)</div>
          <div class="token-stat-value ${(closedPnl - totalFees) >= 0 ? 'pos' : 'neg'}">
            ${fmtPnL(closedPnl - totalFees).text}
          </div>
        </div>
        <div class="token-stat">
          <div class="token-stat-label">Avg Hold Time</div>
          <div class="token-stat-value">${fmtDuration(computeAvgHoldTime(coinFills))}</div>
        </div>
      </div>
      ${posHtml}
    </div>`
}

// ─── MANAGE TABLES (Trade tab) ───────────────────────────────────────────────
export function renderManageTables(perpState, openOrders, allMids) {
  renderManagePositions(perpState, allMids)
  renderManageOrders(openOrders, perpState, allMids)
}

export function renderManagePositions(perpState, allMids) {
  let positions = perpState.assetPositions ?? []
  const tbody   = document.getElementById('managePosTbody')
  const countEl = document.getElementById('managePosCount')
  if (countEl) countEl.textContent = positions.length

  const thead = document.querySelector('#managePosTable thead tr')
  if (thead) {
    const k = _mPosSortKey, d = _mPosSortDir
    thead.innerHTML =
      _thMPos('coin',  'Coin',     k, d) +
      _thMPos('side',  'Side',     k, d) +
      _thMPos('size',  'Size',     k, d) +
      _thMPos('entry', 'Entry',    k, d) +
      _thMPos('mark',  'Mark',     k, d) +
      _thMPos('pnl',   'Unr. PnL',k, d) +
      _thMPos('roe',   'ROE',      k, d) +
      '<th>Liq.</th><th>Margin</th><th>Actions</th>'
  }

  if (positions.length === 0) {
    tbody.innerHTML = emptyRow(10, '', 'No open positions')
    return
  }

  if (_mPosSortKey) {
    const val = (p) => {
      const pos = p.position
      switch (_mPosSortKey) {
        case 'coin':  return pos.coin
        case 'side':  return parseFloat(pos.szi) > 0 ? 'LONG' : 'SHORT'
        case 'size':  return Math.abs(parseFloat(pos.szi))
        case 'entry': return parseFloat(pos.entryPx)
        case 'mark':  return _posMark(pos, allMids)
        case 'pnl':   return parseFloat(pos.unrealizedPnl)
        case 'roe':   return parseFloat(pos.returnOnEquity)
        default:      return 0
      }
    }
    positions = [...positions].sort((a, b) => {
      const av = val(a), bv = val(b)
      return posCmp(av, bv, _mPosSortDir)
    })
  }

  tbody.innerHTML = positions.map(p => {
    const pos     = p.position
    const side    = parseFloat(pos.szi) > 0 ? 'LONG' : 'SHORT'
    const pnl     = fmtPnL(pos.unrealizedPnl)
    const mktPx   = _posMark(pos, allMids)
    const roe     = parseFloat(pos.returnOnEquity) * 100

    return `<tr>
      <td><b>${esc(_lbl(pos.coin))}</b></td>
      <td><span class="badge badge-${side.toLowerCase()}">${side}</span></td>
      <td>${fmtSize(pos.szi)}</td>
      <td>$${fmtPrice(pos.entryPx)}</td>
      <td>$${mktPx ? fmtPrice(mktPx) : '—'}</td>
      <td class="${pnl.cls}">${pnl.text}</td>
      <td class="${roe >= 0 ? 'pos' : 'neg'}">${fmtPct(roe, true)}</td>
      <td style="color:var(--red)">$${fmtPrice(pos.liquidationPx ?? 0)}</td>
      <td>$${fmtUSD(pos.marginUsed)}</td>
      <td>
        <button class="manage-btn"
          onclick="window.__openEditModal('${esc(pos.coin)}','${side}','${pos.szi}','${pos.entryPx}')">
          ✏ Edit
        </button>
        <button class="manage-btn close"
          onclick="window.__openCloseModal('${esc(pos.coin)}','${side}','${pos.szi}',${mktPx})">
          ✕ Close
        </button>
      </td>
    </tr>`
  }).join('')
}

export function renderManageOrders(openOrders, perpState, allMids = {}) {
  const tbody   = document.getElementById('manageOrdersTbody')
  const countEl = document.getElementById('manageOrdCount')
  if (countEl) countEl.textContent = openOrders.length

  const thead = document.querySelector('#manageOrdTable thead tr')
  if (thead) {
    const k = _mOrdSortKey, d = _mOrdSortDir
    thead.innerHTML =
      _thMOrd('coin',  'Coin',  k, d) +
      '<th>Intent</th>' +
      _thMOrd('size',  'Size',  k, d) +
      _thMOrd('price', 'Price', k, d) +
      '<th>Margin</th><th>Expected P&amp;L</th><th>Actions</th>'
  }

  if (openOrders.length === 0) {
    tbody.innerHTML = emptyRow(7, '📋', 'No open orders')
    return
  }

  // Build position lookup for margin/P&L enrichment
  const posMap = {}
  for (const ap of (perpState?.assetPositions ?? [])) {
    const p = ap.position ?? ap
    posMap[p.coin] = p
  }

  let orders = openOrders
  if (_mOrdSortKey) {
    orders = [...openOrders].sort((a, b) => {
      let av, bv
      if (_mOrdSortKey === 'coin') { av = a.coin; bv = b.coin }
      else if (_mOrdSortKey === 'size') { av = parseFloat(a.sz ?? 0); bv = parseFloat(b.sz ?? 0) }
      else if (_mOrdSortKey === 'price') {
        // triggerPx is the string "0.0" on a plain limit order, so `??` never reached limitPx.
        av = parseFloat(a.triggerPx ?? 0) || parseFloat(a.limitPx ?? 0)
        bv = parseFloat(b.triggerPx ?? 0) || parseFloat(b.limitPx ?? 0)
      }
      return ordCmp(av, bv, _mOrdSortDir)
    })
  }

  tbody.innerHTML = orders.map(o => {
    const isTrigger = o.isTrigger || (parseFloat(o.triggerPx ?? 0) > 0)
    const triggerPx = parseFloat(o.triggerPx ?? 0)
    const limitPx   = parseFloat(o.limitPx  ?? 0)
    const displayPx = isTrigger && triggerPx > 0 ? triggerPx : limitPx
    const sz        = parseFloat(o.sz ?? 0)

    const orderType = o.orderType ?? ''
    const isTp    = orderType.startsWith('Take Profit') || o.triggerCondition === 'tp'
    const isSl    = orderType.startsWith('Stop')        || o.triggerCondition === 'sl'
    const isBuy   = o.side === 'B'

    let intentLabel, intentCls, intentIcon
    if (isTp) {
      intentLabel = 'Take Profit'; intentCls = 'badge-tp';         intentIcon = '✦'
    } else if (isSl) {
      intentLabel = 'Stop Loss';   intentCls = 'badge-sl';         intentIcon = '⬡'
    } else if (o.reduceOnly) {
      intentLabel = isBuy ? 'Close Short' : 'Close Long'
      intentCls   = 'badge-reduce'; intentIcon = '◈'
    } else {
      intentLabel = isBuy ? 'Open Long' : 'Open Short'
      intentCls   = isBuy ? 'badge-open-long' : 'badge-open-short'
      intentIcon  = isBuy ? '▲' : '▼'
    }

    const orderKind = orderType || (isTrigger
      ? (limitPx > 0 && limitPx !== triggerPx ? 'Stop Limit' : 'Stop Market')
      : 'Limit')

    let priceDetail = isTrigger && triggerPx > 0 && limitPx > 0 && limitPx !== triggerPx
      ? `<div style="color:var(--muted);font-size:9px;margin-top:2px">Entry $${fmtPrice(limitPx)}</div>`
      : ''
    // How far the order sits from the current mark
    const _mark = parseFloat(allMids?.[o.coin] ?? 0)
    if (displayPx > 0 && _mark > 0) {
      const dist = (displayPx - _mark) / _mark * 100
      priceDetail += `<div style="color:var(--muted);font-size:9px;margin-top:2px">${Math.abs(dist) < 0.005 ? 'at mark' : (dist > 0 ? '+' : '') + dist.toFixed(Math.abs(dist) < 1 ? 2 : 1) + '% away'}</div>`
    }

    const pos       = posMap[o.coin]
    const entryPx   = pos ? parseFloat(pos.entryPx ?? 0) : 0
    const posSzi    = pos ? parseFloat(pos.szi   ?? 0) : 0
    const isLong    = posSzi > 0
    const effectiveSz = sz > 0 ? sz : Math.abs(posSzi)

    let marginHtml = '<span style="color:var(--muted)">—</span>'
    if (pos && (isTp || isSl || o.reduceOnly)) {
      marginHtml = `$${fmtUSD(parseFloat(pos.marginUsed ?? 0))}`
    }

    let pnlHtml = '<span style="color:var(--muted)">—</span>'
    if (entryPx > 0 && displayPx > 0 && (isTp || isSl || o.reduceOnly)) {
      const pnl  = isLong ? (displayPx - entryPx) * effectiveSz : (entryPx - displayPx) * effectiveSz
      const cls  = pnl >= 0 ? 'pos' : 'neg'
      const sign = pnl >= 0 ? '+' : ''
      pnlHtml = `<span class="${cls}" style="font-family:'JetBrains Mono',monospace;font-weight:700">${sign}$${fmtUSD(Math.abs(pnl))}</span>`
      if (pos?.marginUsed) {
        const margin = parseFloat(pos.marginUsed)
        const roe    = margin > 0 ? (pnl / margin) * 100 : 0
        const rSign  = roe >= 0 ? '+' : ''
        pnlHtml += `<div style="font-size:9px;color:var(--muted);margin-top:1px">${rSign}${roe.toFixed(1)}% on margin</div>`
      }
    }

    const orderValue = effectiveSz * displayPx

    return `<tr>
      <td><b>${esc(_lbl(o.coin))}</b></td>
      <td>
        <span class="badge ${intentCls}">${intentIcon} ${esc(intentLabel)}</span>
        <div style="font-size:9px;color:var(--muted);margin-top:3px">${esc(orderKind)}</div>
      </td>
      <td>${fmtSize(effectiveSz > 0 ? effectiveSz : sz)} ${esc(_lbl(o.coin))}<div style="font-size:9px;color:var(--muted);margin-top:2px">Value $${fmtUSD(orderValue)}</div></td>
      <td>$${fmtPrice(displayPx)}${priceDetail}</td>
      <td style="font-family:'JetBrains Mono',monospace">${marginHtml}</td>
      <td>${pnlHtml}</td>
      <td>
        <button class="manage-btn close"
          onclick="window.__cancelOrder('${esc(o.coin)}', ${o.oid}, ${!!o.isPositionTpsl})">
          ✕ Cancel
        </button>
      </td>
    </tr>`
  }).join('')
}

// ─── PNL CALENDAR ─────────────────────────────────────────────────────────────
// Cache for day-click detail rendering
let _calCache = { fills: [], ledger: [], byDay: {}, rootId: 'calendarRoot', detailId: 'calDetail' }

let _calClickGuard = { key: '', ts: 0 }
// What a transfer is called on the calendar. Peer transfers are named by which way they went
// — money arriving is a deposit into this account, money leaving is a send — which is how the
// Transfers tab names them, so a row reads the same in both places.
function _calTxLabel(type, amt) {
  const directional = type === 'send' || type === 'spotTransfer' || type === 'internalTransfer'
  if (directional) return amt >= 0 ? { label: 'Deposit', badge: 'badge-deposit' } : { label: 'Send', badge: 'badge-withdraw' }
  const meta = TRANSFER_TYPES[type]
  return meta ? { label: meta.label, badge: meta.badge } : { label: type || 'Transfer', badge: 'badge-transfer' }
}

export function calDayClick(key, rootId) {
  // A single tap on a day sometimes fires twice (touch → synthesised click, or a
  // re-render swapping the cell mid-tap), which toggled the panel closed then open
  // again — the "collapses then re-extends" flicker. Ignore a repeat of the same key
  // within 350ms so one tap = one toggle.
  const _now = Date.now()
  if (_calClickGuard.key === key && _now - _calClickGuard.ts < 350) return
  _calClickGuard = { key, ts: _now }
  // Resolve the calendar's own data/detail from its root (each calendar stores its
  // own _calData), so multiple calendars (desktop, mobile calendar tab, accounts tab)
  // don't clobber each other via the shared _calCache.
  const root  = rootId ? document.getElementById(rootId) : null
  const cache = (root && root._calData) || _calCache
  const detail = document.getElementById(cache.detailId || 'calDetail')
  if (!detail) return
  document.querySelectorAll('.cal-cell.cal-selected').forEach(c => c.classList.remove('cal-selected'))
  if (detail.dataset.activeKey === key) { detail.innerHTML = ''; detail.dataset.activeKey = ''; return }

  const cell = document.querySelector(`.cal-cell[data-key="${key}"]`)
  if (cell) cell.classList.add('cal-selected')
  detail.dataset.activeKey = key

  const data = cache.byDay[key]
  const [yr, mo, dy] = key.split('-').map(Number)
  const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December']
  const dateLabel = `${MONTHS[mo - 1]} ${dy}, ${yr}`

  // Fills for this day
  const dayStart = new Date(yr, mo - 1, dy).getTime()
  const dayEnd   = dayStart + 86400000
  const dayFills = cache.fills.filter(f => f.time >= dayStart && f.time < dayEnd)

  // Aggregate by order (oid). hash is 0x0…0 for many HL fills, which would merge
  // unrelated orders into a phantom blended row — see aggregateByHash above.
  const groups = new Map()
  for (const f of dayFills) {
    // oids repeat across wallets, so the combined view keys by account too.
    const acctKey = f._acctAddr ? f._acctAddr + '|' : ''
    const k = acctKey + (f.oid != null ? `oid_${f.oid}`
      : (f.hash && !/^0x0+$/.test(f.hash) ? f.hash : `tid_${f.tid ?? f.time + '_' + f.coin + '_' + f.px}`))
    if (!groups.has(k)) groups.set(k, { coin: f.coin, dir: f.dir, sz: 0, notional: 0, fee: 0, feeToken: f.feeToken, closedPnl: 0, time: f.time, _acct: f._acct })
    const g = groups.get(k)
    g.sz += f.sz; g.notional += f.notional; g.fee += f.fee; g.closedPnl += f.closedPnl
  }
  const trades = [...groups.values()]
    .map(g => ({ ...g, px: g.sz > 0 ? g.notional / g.sz : 0 }))
    .sort((a, b) => a.time - b.time)

  // Ledger entries for this day
  const dayLedger = cache.ledger.filter(e => e.time >= dayStart && e.time < dayEnd)
  // Every transfer that day — the same set the Transfers tab lists, not just the ones that
  // move money in or out, or the calendar hides activity the other tab shows.
  // One row per transfer between two wallets in view -- the sender's; the receiver's copy of it
  // is the same money and would list it twice.
  const txEntries = dayLedger.filter(e => isCalTransfer(e) && !isPeerMirror(e, cache.owner)).sort((a, b) => a.time - b.time)
  const rwEntries = dayLedger.filter(isCalReward).sort((a, b) => a.time - b.time)
  const rwUsd     = rwEntries.reduce((s, e) => s + rewardUsd(e), 0)
  // The pill carries only what the Deposited / Withdrawn pills beside it do not. Everything
  // that moved money in or out is already there — printing the total again put
  // "Withdrawn -$206.56" and "3 transfers · $206.56" side by side. What is left is a spot ↔
  // perp move, which is neither in nor out and has no other place at the top to show its size.
  const txInternal = txEntries.reduce((s, e) => {
    if (e.delta.type !== 'accountClassTransfer') return s
    const v = parseFloat(e.delta.usdc)
    return s + (Number.isFinite(v) ? Math.abs(v) : 0)
  }, 0)

  const tradesHtml = trades.length ? `
    <div class="cal-detail-section">
      <div class="cal-detail-section-title">Trades</div>
      ${trades.map(t => {
        // HL charges the fee in the asset received: USDC on anything that sold, the bought
        // token on a spot buy. Taking a KNTQ fee off a dollar PnL is a unit error, so only
        // a USDC fee comes off — every fill that closed something is quoted in USDC anyway.
        const netPnl  = t.closedPnl - ((t.feeToken ?? 'USDC') === 'USDC' ? t.fee : 0)
        // A SPOT SELL DOES CARRY CLOSED PnL — Hyperliquid realizes it against your cost
        // basis, and the day total in the header counts it. Printing the notional instead
        // hid $59.02 of a $138.26 day behind a grey number, which is the report "the PnL at
        // the top does not match the green rows". So a PnL wins wherever there is one. The
        // notional is for a fill that closed nothing, where on spot what it cost is the only
        // figure there is, and a perp opening a position gets the dash. Same rule as History.
        const isSpot = isSpotCoin(t.coin)
        const right = t.closedPnl !== 0
          ? `<span class="${netPnl >= 0 ? 'pos' : 'neg'} cal-detail-pnl">${netPnl >= 0 ? '+' : ''}$${fmtUSD(Math.abs(netPnl))}</span>`
          : isSpot
            ? `<span class="cal-detail-pnl" style="color:var(--muted)">$${fmtUSD(t.notional ?? 0)}</span>`
            : '<span class="cal-detail-pnl" style="color:var(--muted)">—</span>'
        // Tapping expands the size/price line. No handler and no state: the class is the
        // state, which also means a re-render of the day starts collapsed again, as it
        // should. On desktop the line is always visible and the toggle does nothing.
        return `<div class="cal-detail-trade" onclick="this.classList.toggle('cal-expanded')">
          <span class="cal-detail-time">${_calTime(t.time)}</span>
          <span class="cal-detail-coin">${esc(_lbl(t.coin))}</span>
          <span class="dir-badge ${_dirBadgeCls(t.dir)}">${esc(t.dir || '')}</span>
          ${t._acct ? `<span class="acct-pill">${esc(t._acct)}</span>` : ''}
          <span class="cal-detail-meta">${fmtSize(t.sz)} @ $${fmtPrice(t.px)}</span>
          ${right}
          <span class="cal-detail-caret" aria-hidden="true">›</span>
        </div>`
      }).join('')}
    </div>` : ''

  const txHtml = txEntries.length ? `
    <div class="cal-detail-section">
      <div class="cal-detail-section-title">Transfers</div>
      ${txEntries.map(e => {
        const t    = e.delta.type
        // Signed exactly as the Transfers tab signs it, against the wallet it belongs to.
        const route = peerRoute(e, cache.owner)
        if (route) {
          // Between two wallets on screen: a transfer, unsigned -- it left one and reached the other.
          return `<div class="cal-detail-tx">
          <span class="cal-detail-time">${_calTime(e.time)}</span>
          <span class="badge badge-transfer">Transfer</span>
          <span class="acct-pill">${esc(route)}</span>
          <span style="font-family:'JetBrains Mono',monospace;font-weight:700">$${fmtUSD(peerAmount(e))}</span>
        </div>`
        }
        const amt  = ledgerAmount(e, ledgerOwner(e, cache.owner))
        const isIn = amt >= 0
        const { label, badge } = _calTxLabel(t, amt)
        const acct = e._acct ?? e._label
        return `<div class="cal-detail-tx">
          <span class="cal-detail-time">${_calTime(e.time)}</span>
          <span class="badge ${badge}">${esc(label)}</span>
          ${acct ? `<span class="acct-pill">${esc(acct)}</span>` : ''}
          <span class="${amt === 0 ? '' : isIn ? 'pos' : 'neg'}" style="font-family:'JetBrains Mono',monospace;font-weight:700">${amt === 0 ? '' : isIn ? '+' : '-'}$${fmtUSD(Math.abs(amt))}</span>
        </div>`
      }).join('')}
    </div>` : ''

  const dayPnl = data?.pnl ?? 0

  // A spot fill names its market by index. If any are still unresolved, ask for the map
  // and repaint this day when it arrives -- but only if the same day is still open, so a
  // late answer cannot overwrite a day the user has since moved to.
  if (trades.some(t => typeof t.coin === 'string' && t.coin.charCodeAt(0) === 64 &&
                       !(typeof window !== 'undefined' && window._spotLabel?.(t.coin)))) {
    try {
      window._ensureSpotNames?.()?.then(() => {
        if (detail.dataset.activeKey !== key) return
        // Clear both guards: activeKey so the call re-opens rather than toggling shut, and
        // the double-tap guard, which would otherwise swallow this as a repeat click when
        // the map was already loading and the promise resolves quickly.
        detail.dataset.activeKey = ''
        _calClickGuard = { key: null, ts: 0 }
        calDayClick(key, rootId)
      })
    } catch {}
  }

  const rwHtml = rwEntries.length ? `
    <div class="cal-detail-section">
      <div class="cal-detail-section-title">Rewards</div>
      ${rwEntries.map(e => {
        const tok  = e.delta.token ?? 'USDC'
        const amt  = parseFloat(e.delta.amount) || 0
        const acct = e._acct ?? e._label
        return `<div class="cal-detail-tx">
          <span class="cal-detail-time">${_calTime(e.time)}</span>
          <span class="badge badge-reward">Reward</span>
          ${acct ? `<span class="acct-pill">${esc(acct)}</span>` : ''}
          <span class="pos" style="font-family:'JetBrains Mono',monospace;font-weight:700">${tok === 'USDC' ? '+$' + fmtUSD(amt) : '+' + fmtSize(amt) + ' ' + esc(tok)}</span>
        </div>`
      }).join('')}
    </div>` : ''

  detail.innerHTML = `
    <div class="cal-detail-header">
      <div class="cal-detail-date">${dateLabel}</div>
      <div class="cal-detail-summary-pills">
        ${dayPnl !== 0 ? `<span class="cal-detail-pill ${dayPnl >= 0 ? 'pos' : 'neg'}">PnL ${dayPnl >= 0 ? '+' : ''}$${fmtUSD(Math.abs(dayPnl))}</span>` : ''}
        ${trades.length ? `<span class="cal-detail-pill neu">${trades.length} trade${trades.length !== 1 ? 's' : ''}</span>` : ''}
        ${(data?.deposited ?? 0) > 0 ? `<span class="cal-detail-pill pos">Deposited +$${fmtUSD(data.deposited)}</span>` : ''}
        ${(data?.withdrawn ?? 0) > 0 ? `<span class="cal-detail-pill neg">Withdrawn -$${fmtUSD(data.withdrawn)}</span>` : ''}
        ${rwEntries.length ? `<span class="cal-detail-pill pos">Rewards ${rwUsd > 0 ? '+$' + fmtUSD(rwUsd) : '×' + rwEntries.length}</span>` : ''}
        ${txEntries.length ? `<span class="cal-detail-pill neu">${txEntries.length} transfer${txEntries.length !== 1 ? 's' : ''}${txInternal > 0 ? ` · $${fmtUSD(txInternal)} spot ↔ perp` : ''}</span>` : ''}
      </div>
      <button class="cal-detail-close" onclick="window.__calDayClick('${key}','${rootId || ''}')">✕</button>
    </div>
    <div class="cal-day-chart">${calChartPanel(rootId, dayBounds(key), monthChartData(cache.fills), CHART_DAY)}</div>
    ${tradesHtml}${txHtml}${rwHtml}
    ${!trades.length && !txEntries.length && !rwEntries.length ? '<div style="color:var(--muted);font-size:12px;padding:12px 20px">No activity on this day.</div>' : ''}
    ${dayNotesHtml(key, rootId)}`
  // A note's pictures live in IndexedDB, so the markup above carries their ids and nothing
  // else; this is what puts the bytes in. src/calnotes.js, hydrateImages.
  hydrateImages(detail)

  // The day's own curve, under the pills: the same row the month has, for the day that was
  // pressed. Only draws when that row is open — a collapsed card has no canvas. The panel
  // carries its span, so pressing a different day redraws for the new one and an open row
  // stays open as the reader walks across the grid. src/monthchart.js
  try { drawDayChart(rootId) } catch {}
}

// `owner` is the account the ledger belongs to, so a send can be told from a receive. The
// combined views tag each entry with its own `_acctAddr` instead; see ledgerFlow.
export function renderPnLCalendar(fills, month, year, ledger = [], rootId = 'calendarRoot', navId = null, detailId = 'calDetail', owner = null) {
  const root = document.getElementById(rootId)
  if (!root) return

  // Aggregate closedPnl per calendar day
  const byDay = {}  // key: 'YYYY-MM-DD' → { pnl, trades, deposited, withdrawn }
  for (const f of fills) {
    if (f.closedPnl === 0) continue
    const d   = new Date(f.time)
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
    if (!byDay[key]) byDay[key] = { pnl: 0, trades: 0, deposited: 0, withdrawn: 0 }
    byDay[key].pnl    += f.closedPnl
    byDay[key].trades += 1
  }

  // Traded notional per day. Every fill counts, not just the closing ones — an entry is
  // volume the moment it happens. Kept OUT of byDay on purpose: that map drives best/worst
  // day and the average, and adding zero-PnL days to it would change what those mean.
  const volByDay = {}
  for (const f of fills) {
    const sz  = Math.abs(parseFloat(f.sz) || 0)
    const ntl = Number(f.notional ?? 0) || (sz * (parseFloat(f.px) || 0))
    if (!ntl) continue
    const d   = new Date(f.time)
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
    volByDay[key] = (volByDay[key] || 0) + ntl
  }

  // Every transfer lands on its day — the same entries the Transfers tab lists — and the ones
  // that move money in or out also add to that day's Deposited / Withdrawn, by the same rule
  // the Transfers tab totals with (ledgerFlow). A spot ↔ perp move still shows up; it just is
  // not money arriving.
  for (const e of ledger) {
    if (isCalReward(e) && Number.isFinite(e.time)) {
      const d   = new Date(e.time)
      const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
      if (!byDay[key]) byDay[key] = { pnl: 0, trades: 0, deposited: 0, withdrawn: 0, transfers: 0 }
      byDay[key].rewards      = (byDay[key].rewards || 0) + 1
      byDay[key].rewardsUsd   = (byDay[key].rewardsUsd || 0) + rewardUsd(e)
      continue
    }
    if (!isCalTransfer(e) || !Number.isFinite(e.time)) continue
    if (isPeerMirror(e, owner)) continue      // the same transfer as the sender's row
    const d   = new Date(e.time)
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
    if (!byDay[key]) byDay[key] = { pnl: 0, trades: 0, deposited: 0, withdrawn: 0, transfers: 0 }
    byDay[key].transfers = (byDay[key].transfers || 0) + 1
    const v = ledgerFlow(e, owner)
    if (v > 0)      byDay[key].deposited += v
    else if (v < 0) byDay[key].withdrawn += -v
  }

  // Store in cache for click handler + month nav re-render. Also stash per-root so
  // each calendar (desktop / mobile calendar tab / accounts tab) clicks its OWN data.
  _calCache = { fills, ledger, byDay, rootId, detailId: detailId || 'calDetail', owner }
  root._calData = { fills, ledger, byDay, detailId: detailId || 'calDetail', owner, year, month }
  // Days that carry a note (src/calnotes.js) — marked on the cell, and pressable even when
  // nothing was traded, so any day can be written about.
  let _noteDays = new Set()
  try { _noteDays = noteDays(loadNotes(typeof localStorage !== 'undefined' ? localStorage : null), year, month) } catch {}

  // Month summary
  const todayD    = new Date()
  const firstDay  = new Date(year, month, 1)
  const lastDay   = new Date(year, month + 1, 0)
  const monthKeys = Object.keys(byDay).filter(k => {
    const [y, m] = k.split('-').map(Number)
    return y === year && m === month + 1
  })
  const monthPnl   = monthKeys.reduce((s, k) => s + byDay[k].pnl, 0)
  // Days that actually traded — what "277 trades over 11 days" counts.
  const tradedKeys = monthKeys.filter(k => byDay[k].trades > 0)

  /**
   * Every day of this month that has HAPPENED, traded or not.
   *
   * A day you did not trade is a $0 day, not a missing one — reported exactly that way: "the
   * current worst day now should be day 12 which did not did a trade or profit so it should
   * be $0". Best, Worst and the average all read from this, so a flat day competes with the
   * traded ones and the average is diluted by it, which is what makes those three numbers
   * describe the month rather than a subset of it.
   *
   * Bounded at both ends, because neither end is the calendar's:
   *   START  the first day this account has any history for. A month that began before the
   *          account did would otherwise open with a run of $0 days nobody lived through,
   *          dragging the average down for a period the user was not even here.
   *   END    today. Tomorrow has not happened, and counting the rest of the month as $0 days
   *          would make every average shrink for the rest of the month.
   */
  const dayKeyOf   = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
  const midnightOf = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d }
  // Spread would blow the stack on a long fill history, so reduce. Ledger counts too: funding
  // an account is history, even before the first trade.
  const earliest = [...fills, ...ledger].reduce((m, x) => (x?.time < m ? x.time : m), Infinity)
  const elapsedKeys = []
  if (Number.isFinite(earliest)) {
    const histStart = midnightOf(earliest)
    const from  = histStart > firstDay ? histStart : firstDay
    const today = midnightOf(Date.now())
    const to    = today < lastDay ? today : lastDay
    for (const d = new Date(from); d <= to; d.setDate(d.getDate() + 1)) elapsedKeys.push(dayKeyOf(d))
  }
  // An elapsed day with no entry in byDay traded nothing and moved nothing: $0.
  const pnlOf      = (k) => byDay[k]?.pnl ?? 0
  const bestDay    = elapsedKeys.reduce((b, k) => pnlOf(k) > pnlOf(b) ? k : b, elapsedKeys[0])
  // The LEAST profitable day, whatever its sign. This used to render '—' unless the day was
  // negative, so a month with no red days showed nothing at all — eleven green days and a
  // blank Worst Day, when the answer was the smallest of those eleven. Ties go to the
  // earliest day, both here and above, because `>` and `<` are strict.
  const worstDay   = elapsedKeys.reduce((w, k) => pnlOf(k) < pnlOf(w) ? k : w, elapsedKeys[0])
  const monthDeposited = monthKeys.reduce((s, k) => s + (byDay[k].deposited || 0), 0)
  const monthWithdrawn = monthKeys.reduce((s, k) => s + (byDay[k].withdrawn || 0), 0)
  const monthVolume    = Object.keys(volByDay).reduce((s, k) => {
    const [y, m] = k.split('-').map(Number)
    return (y === year && m === month + 1) ? s + volByDay[k] : s
  }, 0)
  // Averaged over the days that have HAPPENED, not over the days that traded. The old
  // denominator skipped flat days, so a month that made $1,053 across eleven trading days
  // and two quiet ones reported $95.74/day for a stretch that actually returned $81.01/day —
  // "avg. trading day pnl is also missing to calculate that day and the current".
  // Still not the whole calendar: the days after today have not happened.
  const tradedDays  = tradedKeys.length
  const elapsedDays = elapsedKeys.length
  const avgDayPnl   = elapsedDays > 0 ? monthPnl / elapsedDays : null
  const monthFills = monthKeys.reduce((s, k) => s + (byDay[k].trades || 0), 0)

  /**
   * Worst peak-to-trough run of the month — how far it gave back from its own best point.
   *
   * From the month's PnL AS IT HAPPENED, unrealized included: HL's own pnlHistory rebased to
   * zero on the 1st, which is the line the chart above this draws (src/monthchart.js).
   *
   * It used to walk the daily CLOSED PnL instead, and that answers a different question than
   * the one the card is asked. An account can give back $600 of open profit over a week and
   * close nothing at a loss — every day green, every square green, and "Max Drawdown $0 ·
   * never gave any back" printed under a chart that plainly shows the dip. Reported exactly
   * that way. Sitting between Month PnL and Best Day, both of which are closed PnL, this is
   * the one card that is about the ride rather than the result.
   *
   * The day walk stays as the fallback for a view with no account history to read — better a
   * drawdown of the closed days than none at all — and `ddBasis` records which one answered.
   *
   * Worst Day already reports the worst SINGLE day. This is the run: three -$20 days in a
   * row is -$60 here and -$20 there, and the difference is the whole reason to show it.
   */
  const ordered = monthKeys.slice().sort()
  let ddPeak = 0, ddRun = 0, maxDD = 0, ddFrom = null, ddTo = null, ddPeakKey = null, ddBasis = 'closed'
  for (const k of ordered) {
    ddRun += byDay[k].pnl
    if (ddRun > ddPeak) { ddPeak = ddRun; ddPeakKey = k }
    const gap = ddPeak - ddRun
    if (gap > maxDD) { maxDD = gap; ddFrom = ddPeakKey; ddTo = k }
  }
  // Max upside (src/runup.js): the best the month's running PnL got above where it started —
  // "do number 2", the peak the chart shows, not a climb from a low. Same two sources.
  let upRun = 0, maxUp = 0, upFrom = null, upTo = null
  for (const k of ordered) {
    upRun += byDay[k].pnl
    if (upRun > maxUp) { maxUp = upRun; upTo = k }
  }
  const _monthSeries = monthAccumSeries(monthChartData(fills).portfolio, monthBounds(year, month))
  {
    const _up = maxRunupUsd(_monthSeries)
    if (_up) {
      const _k = (ts) => Number.isFinite(ts)
        ? `${new Date(ts).getFullYear()}-${String(new Date(ts).getMonth() + 1).padStart(2, '0')}-${String(new Date(ts).getDate()).padStart(2, '0')}`
        : null
      maxUp  = _up.rise
      upFrom = null   // always the month's start now: show only the day it peaked
      upTo   = _up.rise > 0 ? _k(_up.to)   : null
    }
  }
  {
    const _curve = curveDrawdown(_monthSeries)
    if (_curve) {
      ddBasis = 'live'
      maxDD   = _curve.drop
      // Both ends as day keys, so the caption reads in the same dates as the grid below.
      const _key = (ts) => Number.isFinite(ts)
        ? `${new Date(ts).getFullYear()}-${String(new Date(ts).getMonth() + 1).padStart(2, '0')}-${String(new Date(ts).getDate()).padStart(2, '0')}`
        : null
      ddFrom = _curve.drop > 0 ? _key(_curve.from) : null
      ddTo   = _curve.drop > 0 ? _key(_curve.to)   : null
    }
  }

  const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December']
  const DOWS   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']

  // Build calendar cells (Sun-Sat week)
  const startDow   = firstDay.getDay()  // 0=Sun
  const totalCells = startDow + lastDay.getDate()
  const rows       = Math.ceil(totalCells / 7)

  let cells = ''
  for (let i = 0; i < rows * 7; i++) {
    const dayNum = i - startDow + 1
    if (dayNum < 1 || dayNum > lastDay.getDate()) {
      cells += `<div class="cal-cell cal-empty"></div>`
      continue
    }
    const key     = `${year}-${String(month+1).padStart(2,'0')}-${String(dayNum).padStart(2,'0')}`
    const data    = byDay[key]
    const isToday = year === todayD.getFullYear() && month === todayD.getMonth() && dayNum === todayD.getDate()
    let cls = 'cal-cell'
    if (isToday) cls += ' cal-today'
    if (data) cls += data.pnl >= 0 ? ' cal-pos' : ' cal-neg'

    const txHtml = data ? [
      data.deposited > 0 ? `<div class="cal-day-tx dep">DEP +$${fmtUSD(data.deposited)}</div>` : '',
      data.withdrawn > 0 ? `<div class="cal-day-tx wth">WDR -$${fmtUSD(data.withdrawn)}</div>` : '',
      // Transfers that moved no money in or out (spot ↔ perp, sub-account) still happened.
      // Without a marker the day looks empty and there is nothing to tap.
      (data.transfers > 0 && !(data.deposited > 0) && !(data.withdrawn > 0))
        ? `<div class="cal-day-tx">⇄ ${data.transfers} transfer${data.transfers !== 1 ? 's' : ''}</div>` : '',
      data.rewards > 0
        ? `<div class="cal-day-tx rwd">RWD ${data.rewardsUsd > 0 ? '+$' + fmtUSD(data.rewardsUsd) : '×' + data.rewards}</div>` : '',
    ].join('') : ''

    const hasActivity = data && (data.pnl !== 0 || data.deposited > 0 || data.withdrawn > 0 || data.transfers > 0 || data.rewards > 0)
    // A quiet day still opens — for its notes, and to write one — but without the hover
    // highlight an active day gets, so the grid does not read as all-clickable-activity.
    cls += hasActivity ? ' cal-clickable' : ' cal-quiet'
    if (_noteDays.has(key)) cls += ' cal-has-note'

    cells += `<div class="${cls}" data-key="${key}" onclick="window.__calDayClick('${key}','${rootId}')">
      <div class="cal-day-num">${dayNum}</div>
      ${data && data.pnl !== 0 ? `
        <div class="cal-day-pnl ${data.pnl >= 0 ? 'pos' : 'neg'}">${data.pnl >= 0 ? '+' : ''}$${fmtUSD(Math.abs(data.pnl))}</div>
        <div class="cal-day-trades">${data.trades} fill${data.trades !== 1 ? 's' : ''}</div>
      ` : ''}
      ${txHtml}
    </div>`
  }

  const fmtDayLabel = (key) => {
    if (!key) return '—'
    const [, , d] = key.split('-')
    return MONTHS[month].slice(0,3) + ' ' + parseInt(d)
  }

  // Best and Worst Day print whatever the day actually was. Both used to hardcode their sign
  // — Best always '+$', Worst rendered only when negative — so a month of green days showed a
  // blank Worst Day, and a month of red ones would have shown Best Day as '+$-160.97'.
  const dayAmt = (key) => {
    if (!key) return '—'
    const v = pnlOf(key)
    return (v > 0 ? '+$' : v < 0 ? '-$' : '$') + fmtUSD(Math.abs(v))
  }
  const dayCls = (key) => {
    const v = key ? pnlOf(key) : 0
    return v > 0 ? 'pos' : v < 0 ? 'neg' : 'neu'
  }
  // A quiet day can now win either card, and its cell in the grid below is blank — so the
  // caption says why the number is $0 rather than leaving a date pointing at an empty square.
  const daySub = (key) => !key ? ''
    : fmtDayLabel(key) + (byDay[key]?.trades > 0 ? '' : ' · no trades')

  root.innerHTML = `
    <div class="cal-header-row">
      <button class="cal-nav-btn" onclick="${navId || 'calNav'}(-1)">◀ Prev</button>
      <div class="cal-month-label">${MONTHS[month]} ${year}</div>
      <button class="cal-nav-btn" onclick="${navId || 'calNav'}(1)">Next ▶</button>
    </div>
    <div class="cal-summary">
      <div class="stat-card">
        <div class="stat-label">Month PnL</div>
        <div class="stat-value ${monthPnl >= 0 ? 'pos' : 'neg'}">${monthPnl >= 0 ? '+' : ''}$${fmtUSD(Math.abs(monthPnl))}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Best Day</div>
        <div class="stat-value ${dayCls(bestDay)}">${dayAmt(bestDay)}</div>
        ${bestDay ? `<div class="stat-sub">${daySub(bestDay)}</div>` : ''}
      </div>
      <div class="stat-card">
        <div class="stat-label">Worst Day</div>
        <div class="stat-value ${dayCls(worstDay)}">${dayAmt(worstDay)}</div>
        ${worstDay ? `<div class="stat-sub">${daySub(worstDay)}</div>` : ''}
      </div>
      <div class="stat-card">
        <div class="stat-label">Avg / Day</div>
        <div class="stat-value ${avgDayPnl == null ? 'neu' : avgDayPnl >= 0 ? 'pos' : 'neg'}">${
          avgDayPnl == null ? '—' : (avgDayPnl >= 0 ? '+' : '-') + '$' + fmtUSD(Math.abs(avgDayPnl))}</div>
        ${elapsedDays ? `<div class="stat-sub">over ${elapsedDays} day${elapsedDays !== 1 ? 's' : ''}</div>` : ''}
      </div>
      <div class="stat-card" title="${ddBasis === 'live'
        ? 'The deepest this month&apos;s PnL fell from its own high, unrealized included'
        : 'From the closed days only — this view has no account history to read'}">
        <div class="stat-label">Max Drawdown</div>
        <div class="stat-value ${maxDD > 0 ? 'neg' : 'neu'}">${maxDD > 0 ? '-$' + fmtUSD(maxDD) : '$0'}</div>
        ${maxDD > 0 && ddTo
          ? `<div class="stat-sub">${ddFrom && ddFrom !== ddTo
              ? fmtDayLabel(ddFrom) + ' → ' + fmtDayLabel(ddTo)
              : fmtDayLabel(ddTo)}</div>`
          : `<div class="stat-sub">${ddBasis === 'live' ? 'never gave any back' : 'no closed losses'}</div>`}
      </div>
      <div class="stat-card" title="${ddBasis === 'live'
        ? 'The highest this month&apos;s PnL got above where it started, unrealized included'
        : 'From the closed days only — this view has no account history to read'}">
        <div class="stat-label">Max Upside</div>
        <div class="stat-value ${maxUp > 0 ? 'pos' : 'neu'}">${maxUp > 0 ? '+$' + fmtUSD(maxUp) : '$0'}</div>
        ${maxUp > 0 && upTo
          ? `<div class="stat-sub">${upFrom && upFrom !== upTo
              ? fmtDayLabel(upFrom) + ' → ' + fmtDayLabel(upTo)
              : fmtDayLabel(upTo)}</div>`
          : `<div class="stat-sub">${ddBasis === 'live' ? 'never climbed' : 'no closed gains'}</div>`}
      </div>
      <div class="stat-card">
        <div class="stat-label">Trades Made</div>
        <div class="stat-value neu">${monthFills}</div>
        ${tradedDays ? `<div class="stat-sub">over ${tradedDays} day${tradedDays !== 1 ? 's' : ''}</div>` : ''}
      </div>
      <div class="stat-card">
        <div class="stat-label">Month Volume</div>
        <div class="stat-value neu">${monthVolume > 0 ? '$' + fmtCompact(monthVolume) : '$0'}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Deposited</div>
        <div class="stat-value pos">${monthDeposited > 0 ? '+$' + fmtUSD(monthDeposited) : '$0'}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Withdrawn</div>
        <div class="stat-value neg">${monthWithdrawn > 0 ? '-$' + fmtUSD(monthWithdrawn) : '$0'}</div>
      </div>
    </div>
    ${calChartPanel(rootId, monthBounds(year, month), monthChartData(fills), CHART_MONTH)}
    <div style="overflow-x:auto;-webkit-overflow-scrolling:touch">
      <div class="cal-dow-row" style="min-width:350px">${DOWS.map(d => `<div class="cal-dow-cell">${d}</div>`).join('')}</div>
      <div class="cal-grid" style="min-width:350px">${cells}</div>
    </div>`

  // The month's own curve, between the cards and the grid: what the nine totals above cannot
  // say, which is the order things happened in. Only drawn when the row is open — a collapsed
  // card has no canvas. src/monthchart.js
  try { drawMonthChart(rootId) } catch {}

  // The month's notes as collapsed cards, UNDER the calendar and its day panel: a sibling of
  // the panel, since the panel is where a pressed day opens and the cards come after it.
  try {
    const det = document.getElementById(detailId || 'calDetail')
    const anchor = det && det.parentNode ? det : root
    let box = document.querySelector(`[data-cal-notes="${rootId}"]`)
    if (!box) {
      box = document.createElement('div')
      box.className = 'cal-notes'
      box.setAttribute('data-cal-notes', rootId)
      anchor.parentNode?.insertBefore(box, anchor.nextSibling)
    }
    box.innerHTML = monthNotesHtml(year, month, rootId)
    hydrateImages(box)
  } catch {}
}

// ─── TRANSFERS ────────────────────────────────────────────────────────────────
const TRANSFER_TYPES = {
  deposit:             { label: 'Deposit',           badge: 'badge-deposit',     sign: +1 },
  withdraw:            { label: 'Withdrawal',         badge: 'badge-withdraw',    sign: -1 },
  accountClassTransfer:{ label: 'Spot ↔ Perp',       badge: 'badge-transfer',    sign:  0 },
  internalTransfer:    { label: 'Internal Transfer',  badge: 'badge-transfer',    sign:  0 },
  spotTransfer:        { label: 'Spot Transfer',      badge: 'badge-transfer',    sign:  0 },
  send:                { label: 'Transfer',            badge: 'badge-transfer',    sign:  0 },
  liquidation:         { label: 'Liquidation',        badge: 'badge-liquidation', sign: -1 },
  rewardsClaim:        { label: 'Rewards',            badge: 'badge-reward',      sign: +1 },
  subAccountTransfer:  { label: 'Sub-account',        badge: 'badge-transfer',    sign:  0 },
}

// Signed USDC value of a ledger entry (+ added to the account, − left it).
// `addr` is the viewing account — used to sign peer transfers (spotTransfer/send)
// by whether we were the sender (outflow) or the recipient (inflow).
export function ledgerAmount(entry, addr = null) {
  const d  = entry.delta
  const me = (addr || '').toLowerCase()
  // For a peer transfer, outgoing = the destination is someone other than us.
  const dir = () => {
    const dest = (d.destination || '').toLowerCase()
    if (!me || !dest) return 1            // unknown → keep positive (legacy behaviour)
    return dest === me ? 1 : -1           // to us = inflow(+), to someone else = outflow(−)
  }
  switch (d.type) {
    case 'deposit':             return parseFloat(d.usdc)
    case 'withdraw':            return -parseFloat(d.usdc)
    case 'accountClassTransfer':return parseFloat(d.usdc) * (d.toPerp ? 1 : -1)
    case 'internalTransfer':    return parseFloat(d.usdc) * dir()
    case 'subAccountTransfer':  return parseFloat(d.usdc) * dir()
    case 'spotTransfer':        return parseFloat(d.usdcValue ?? 0) * dir()
    case 'send':                return parseFloat(d.usdcValue ?? 0) * dir()
    case 'liquidation':         return -parseFloat(d.accountValue ?? 0)
    case 'rewardsClaim':        return parseFloat(d.amount ?? 0)
    default:                    return 0
  }
}

/**
 * The part of a ledger entry that counts as money IN or OUT of the account, signed.
 *
 * One rule, used by the Transfers tab's Deposited / Withdrawn totals AND by the calendar's,
 * so the two can never print different figures for the same month. The calendar used to
 * keep its own copy, and it had drifted twice over: it booked EVERY USDC send as a deposit —
 * an outgoing $18.81 send showed on the calendar as "+$18.81 deposited" — and it ignored
 * spot transfers entirely.
 *
 * Counts bridge deposits and withdrawals plus EVERY transfer in or out: sends of any token,
 * spot transfers, internal transfers and sub-account transfers, each signed by which way it
 * went. A transfer in is a deposit and a transfer out is a withdrawal — asked for in exactly
 * those words, after a day showed "1 transfer" and no Deposited or Withdrawn at all.
 *
 * The one thing left out is a spot ↔ perp move (accountClassTransfer). That is the same
 * account moving money between its own two pockets: nothing arrived and nothing left, and
 * counting it would book a $300 move to perp as $300 deposited. It still APPEARS on the
 * calendar and in the transfers pill — just not as money in or out.
 *
 * `addr` is the account the ledger belongs to. It has to be a real address: the combined
 * view's '__all_accounts__' and the paper sentinel are not accounts, and signing a transfer
 * against one reads every incoming send as outgoing. The entry's own `_acctAddr` wins when it
 * has one, which is how the combined view works out direction per wallet.
 */
const _FLOW_TYPES = ['deposit', 'withdraw', 'send', 'spotTransfer', 'internalTransfer', 'subAccountTransfer']
const _realAddr = (a) => (typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a)) ? a : null
// What the calendar calls a transfer: money in or out (the flow types) plus a spot ↔ perp
// move. The ledger holds more than that — reward claims, liquidations, vault moves — and
// listing all of it as "transfers" is how a rewards claim turned up in that section.
export const CAL_TRANSFER_TYPES = [..._FLOW_TYPES, 'accountClassTransfer']
export const isCalTransfer = (e) => CAL_TRANSFER_TYPES.includes(e?.delta?.type)
// Reward claims. Shown on the calendar in their own right — asked for as "show the rewards,
// just not as transfers": a reward is money the account earned, not money that moved, so it
// never feeds Deposited / Withdrawn and never sits under the Transfers heading.
export const isCalReward = (e) => e?.delta?.type === 'rewardsClaim'
// A reward can be paid in a token that is not USDC. Its USD value is only known for USDC, so
// that is the only kind that can be added into a dollar total; the others are listed by
// token rather than guessed at.
export function rewardUsd(e) {
  if (!isCalReward(e)) return 0
  const tok = e.delta.token ?? 'USDC'
  if (tok !== 'USDC') return 0
  const v = parseFloat(e.delta.amount)
  return Number.isFinite(v) ? v : 0
}
export function ledgerOwner(entry, addr = null) { return _realAddr(entry?._acctAddr) ?? _realAddr(addr) }


// Transfers between two wallets in view: src/ledgerpeers.js.
export function ledgerFlow(entry, addr = null) {
  const t = entry?.delta?.type
  if (!_FLOW_TYPES.includes(t)) return 0
  // Between two wallets in view: moved, not added or taken away.
  if (isPeerTransfer(entry, addr)) return 0
  const v = ledgerAmount(entry, ledgerOwner(entry, addr))
  return Number.isFinite(v) ? v : 0
}

function ledgerDetails(entry) {
  const d = entry.delta
  switch (d.type) {
    case 'accountClassTransfer': return d.toPerp ? 'Spot → Perp' : 'Perp → Spot'
    case 'withdraw':             return `Fee: $${fmtUSD(parseFloat(d.fee ?? 0))}`
    case 'internalTransfer':
    case 'subAccountTransfer':   return `To: ${d.destination?.slice(0,10)}...`
    case 'spotTransfer':         return `${d.amount} ${d.token}`
    case 'send':                 return `${d.amount} ${d.token} → ${d.destination?.slice(0,10)}...`
    case 'liquidation': {
      const coins = (d.liquidatedPositions ?? []).map(p => p.coin).join(', ')
      return `${d.leverageType} · ${coins || '—'}`
    }
    case 'rewardsClaim':         return d.token
    default:                     return '—'
  }
}

export function renderTransfers(ledger, filter = 'all', addr = null) {
  const summaryEl = document.getElementById('transfersSummary')
  const cardsEl   = document.getElementById('transfersCards')
  if (!summaryEl || !cardsEl) return

  const DEPOSIT_TYPES  = ['deposit','accountClassTransfer','internalTransfer','subAccountTransfer','spotTransfer','send']
  const WITHDRAW_TYPES = ['withdraw']

  // Deposited / Withdrawn count real value in/out of the account: bridge
  // deposits & withdrawals plus peer transfers (spot transfers, USDC sends) —
  // an incoming transfer adds to Deposited, an outgoing one to Withdrawn. Uses
  // the same signed amount as the rows so totals and line items agree.
  // ledgerFlow is the whole rule, shared with the calendar so the two cannot disagree.
  let totalDeposited = 0, totalWithdrawn = 0
  for (const e of ledger) {
    const v = ledgerFlow(e, addr)
    if (v > 0) totalDeposited += v
    else if (v < 0) totalWithdrawn += -v
  }
  const net = totalDeposited - totalWithdrawn

  summaryEl.innerHTML = `
    <div class="stat-card"><div class="stat-label">Total Deposited</div><div class="stat-value pos">$${fmtUSD(totalDeposited)}</div></div>
    <div class="stat-card"><div class="stat-label">Total Withdrawn</div><div class="stat-value neg">$${fmtUSD(totalWithdrawn)}</div></div>
    <div class="stat-card"><div class="stat-label">Net Flow</div><div class="stat-value ${net >= 0 ? 'pos' : 'neg'}">${net >= 0 ? '+' : ''}$${fmtUSD(Math.abs(net))}</div></div>
    <div class="stat-card"><div class="stat-label">Total Events</div><div class="stat-value neu">${ledger.length}</div></div>`

  const filterMap = {
    deposit:  DEPOSIT_TYPES,
    withdraw: WITHDRAW_TYPES,
  }
  const visible = filter === 'all' ? ledger : ledger.filter(e => (filterMap[filter] ?? []).includes(e.delta.type))

  if (!visible.length) {
    cardsEl.innerHTML = `<div class="empty-state" style="grid-column:1/-1">
      <div class="empty-icon">📋</div>
      <div class="empty-text">No transfers found</div>
    </div>`
    return
  }

  cardsEl.innerHTML = visible.filter(e => !isPeerMirror(e, addr)).sort((a, b) => b.time - a.time).map(entry => {
    const route   = peerRoute(entry, addr)
    const meta    = route ? { label: 'Transfer', badge: 'badge-transfer', sign: 0 }
                  : TRANSFER_TYPES[entry.delta.type] ?? { label: entry.delta.type, badge: 'badge-transfer', sign: 0 }
    // A transfer between two wallets on screen is shown by its size, unsigned: it is not money
    // in or out of what is being looked at.
    const amt     = route ? 0 : ledgerAmount(entry, entry._acctAddr ?? addr)
    const amtStr  = route ? '$' + fmtUSD(peerAmount(entry)) : amt > 0 ? '+$' + fmtUSD(amt) : amt < 0 ? '-$' + fmtUSD(Math.abs(amt)) : '$0.00'
    // Colour follows the actual signed flow (so spot/internal transfers get +/-),
    // falling back to the type's nominal sign when the amount is zero.
    const amtCls  = amt > 0 ? 'pos' : amt < 0 ? 'neg' : (meta.sign > 0 ? 'pos' : meta.sign < 0 ? 'neg' : 'muted')
    const date    = new Date(entry.time)
    const dateStr = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) +
                    ' ' + date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
    const details = route ?? ledgerDetails(entry)
    // In the combined view show whose wallet the transfer belongs to.
    const acctHtml = entry._acctAddr && typeof window !== 'undefined' && window._mobVAvatarHtml
      ? `<span class="txfr-card-acct" title="${esc(entry._acct ?? '')}">
           ${window._mobVAvatarHtml(entry._acctAddr, 18)}
           <span>${esc(entry._acct ?? '')}</span>
         </span>`
      : ''
    return `<div class="txfr-card">
      <div class="txfr-card-top">
        <span class="badge ${meta.badge}">${esc(meta.label)}</span>
        ${acctHtml}
        <span class="txfr-card-amt ${amtCls}">${esc(amtStr)}</span>
      </div>
      <div class="txfr-card-bottom">
        <span class="txfr-card-date">${esc(dateStr)}</span>
        <span class="txfr-card-detail" title="${esc(details)}">${esc(details)}</span>
      </div>
    </div>`
  }).join('')
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────
/**
 * An empty table.
 *
 * The icon is OPTIONAL, and left out when nothing honestly says "this list is empty". A wrong
 * icon is worse than none: this is where the positions table drew a mailbox, which is about
 * mail and not about trades. Every other empty positions list in the app is plain text already
 * (ov-empty here, lb-no-pos and ma-section-empty in main.js, explorerview, liqdeposit), so
 * text alone is the convention and the mailbox was the exception. See _emptyTeach() in
 * src/main.js. .empty-icon carries its own margin, so dropping the div leaves no gap behind.
 */
function emptyRow(cols, icon, text) {
  return `<tr><td colspan="${cols}">
    <div class="empty-state">
      ${icon ? `<div class="empty-icon">${icon}</div>` : ''}
      <div class="empty-text">${text}</div>
    </div>
  </td></tr>`
}
