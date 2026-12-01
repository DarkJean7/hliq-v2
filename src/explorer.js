/**
 * Explorer — look up any Hyperliquid account and see its stats. "lets add in community tab a new
 * tab to search and view accounts stats in a beautiful way. add an avatar placeholder. we may add
 * later a default".
 *
 * Pure helpers; src/explorerview.js draws and fetches. The headline numbers come from the same
 * place as the Popular board's (src/lbknown.js knownRow: Hyperliquid's own `portfolio` answer),
 * and ROE is the board's formula (src/roe.js), so an account reads the same here as there.
 *
 * Empty is not unknown: stats from fills are over what was fetched (the last 30 days, at most the
 * page Hyperliquid returns), they say so, and with no fills they are null rather than "0 trades".
 */
import { knownRow, KNOWN } from './lbknown.js'
import { accountRoe } from './roe.js'
import { groupTrades } from './tradegroup.js'

const DAY = 864e5
export const isAddr = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s ?? '').trim())
export const shortAddr = (a) => a ? `${a.slice(0, 6)}…${a.slice(-4)}` : ''

/** What a search box holds → an address, or the candidates whose name matches. */
export function search(q, candidates = []) {
  const s = String(q ?? '').trim()
  if (isAddr(s)) return { addr: s.toLowerCase(), matches: [] }
  if (s.length < 2) return { addr: null, matches: [] }
  const k = s.toLowerCase()
  const seen = new Set()
  const matches = candidates.filter(c => {
    const a = String(c.addr).toLowerCase()
    if (seen.has(a)) return false
    const hit = String(c.name ?? '').toLowerCase().includes(k) || a.startsWith(k) || a.includes(k.replace(/^0x/, ''))
    if (hit) seen.add(a)
    return hit
  }).slice(0, 8)
  return { addr: null, matches }
}

/** The known names: the Popular board's curated list. */
export const knownList = () => KNOWN.map(k => ({ addr: k.addr.toLowerCase(), name: k.name, tag: k.tag, src: 'known' }))

/**
 * The avatar placeholder: a gradient picked from the address, the same for the same account
 * everywhere, so two accounts side by side are told apart before a name is read. A real picture
 * (or the default the user may add) replaces it later through `img`.
 */
export function avatarColors(addr) {
  const h = String(addr ?? '').toLowerCase().replace(/^0x/, '')
  let x = 0
  for (let i = 0; i < h.length; i++) x = (x * 31 + h.charCodeAt(i)) >>> 0
  const a = x % 360, b = (a + 40 + (x >>> 9) % 80) % 360
  return [`hsl(${a} 70% 55%)`, `hsl(${b} 65% 40%)`]
}

/** The headline: value, all-time PnL, ROE, period PnL, volume and open positions. Null without a portfolio. */
export function profileOf(addr, portfolio, cs) {
  const row = knownRow(addr, portfolio, cs)
  if (!row) return null
  return { ...row, roe: accountRoe({ accountValue: row.accountValue, netPnl: row.netPnl }) }
}

/** A chart series from the portfolio: 'value' or 'pnl' over 'day' | 'week' | 'month' | 'allTime'. */
export function seriesOf(portfolio, win = 'month', kind = 'value') {
  const w = new Map((Array.isArray(portfolio) ? portfolio : []).map(p => [p?.[0], p?.[1] ?? {}])).get(win)
  const arr = kind === 'pnl' ? w?.pnlHistory : w?.accountValueHistory
  return (arr ?? []).map(([t, v]) => ({ t: +t, v: +v })).filter(p => Number.isFinite(p.t) && Number.isFinite(p.v))
}

/**
 * What the account's recent fills say: orders (one order is one trade, src/tradegroup.js), the
 * closed ones and how many won, fees, volume, the markets it trades most, and when it last traded.
 * Null when there are no fills: "no trades fetched" is not "never trades".
 */
export function tradeStats(fills, { now = Date.now(), days = 30 } = {}) {
  const fs = (fills ?? []).filter(f => +f.time >= now - days * DAY)
  if (!fs.length) return null
  const orders = groupTrades(fs.map(f => ({ ...f, closedPnl: f.closedPnl, fee: f.fee })))
  const closed = orders.filter(g => g.closedPnl !== 0)
  const wins = closed.filter(g => g.closedPnl - g.fee > 0).length
  const vol = {}
  let fees = 0, volume = 0, realized = 0
  for (const f of fs) {
    const n = Math.abs(+f.sz) * +f.px
    if (!Number.isFinite(n)) continue
    vol[f.coin] = (vol[f.coin] ?? 0) + n
    volume += n
    fees += +f.fee || 0
    realized += +f.closedPnl || 0
  }
  const top = Object.entries(vol).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([coin, v]) => ({ coin, vol: v, share: volume ? v / volume : 0 }))
  return {
    days, fills: fs.length, orders: orders.length, closed: closed.length, wins,
    winRate: closed.length ? wins / closed.length * 100 : null,
    fees, volume, realized, top,
    lastAt: Math.max(...fs.map(f => +f.time)),
    recent: orders.slice(-12).reverse(),
    capped: (fills ?? []).length >= 2000,
  }
}
