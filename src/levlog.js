/**
 * The leverage SETTING an order was placed at, recorded when this app places it. "can we include
 * the amount of leverage used in history and in trade journal?" — Hyperliquid's fills carry no
 * leverage, so a past trade cannot be asked what it was; the user chose "Setting only, from now
 * on" over an estimate. So:
 *   - trading.js placeOrdersRaw records, for each order that OPENS (where it sets leverage), the
 *     order id Hyperliquid answers with, the leverage and cross/isolated;
 *   - History and the Trade Journal look a fill's order id up here.
 * Orders placed before this existed, from another app or device, or by a server bot have no
 * record, and show nothing: unknown, not "1×".
 *
 * Keyed by scope and order id. Hyperliquid's order ids are the exchange's own sequence; paper
 * accounts number theirs from 1000 each, so each paper account is its own scope. Kept on this
 * device (localStorage), the most recent MAX orders.
 */
const KEY = 'hliq_levlog_v1'
export const MAX = 4000

let _scope = () => 'hl'
/** main.js says which account's record a lookup belongs to: 'hl', or 'paper:<slot>'. */
export function setLevScope(fn) { if (typeof fn === 'function') _scope = fn }
export function levScope() { try { return _scope() || 'hl' } catch { return 'hl' } }

let _mem = null
function store() { try { return globalThis.localStorage ?? null } catch { return null } }
function load() {
  if (_mem) return _mem
  try { _mem = JSON.parse(store()?.getItem(KEY) || '{}') || {} } catch { _mem = {} }
  return _mem
}
function save() {
  const m = load()
  const ks = Object.keys(m)
  if (ks.length > MAX) {
    ks.sort((a, b) => (m[a].t ?? 0) - (m[b].t ?? 0))
    for (const k of ks.slice(0, ks.length - MAX)) delete m[k]
  }
  try { store()?.setItem(KEY, JSON.stringify(m)) } catch {}
}
export function _resetForTests() { _mem = null }

/** The order ids in an order response, in the order the orders were sent (null where none). */
export function oidsOf(res) {
  const st = res?.response?.data?.statuses ?? []
  return st.map(s => s?.resting?.oid ?? s?.filled?.oid ?? null)
}

/** Record what each opening order was placed at. `opens[i]` says whether orders[i] opened. */
export function recordLev({ scope = levScope(), res, opens = [], lev, cross, t = Date.now() }) {
  const L = Number(lev)
  if (!(L > 0)) return 0
  const m = load()
  let n = 0
  oidsOf(res).forEach((oid, i) => {
    if (oid == null || opens[i] === false) return
    m[`${scope}|${oid}`] = { l: L, c: !!cross, t }
    n++
  })
  if (n) save()
  return n
}

/** { lev, cross } an order was placed at, or null when this app did not record it. */
export function levOf(oid, scope = levScope()) {
  if (oid == null) return null
  const r = load()[`${scope}|${oid}`]
  return r ? { lev: r.l, cross: r.c } : null
}

/** "5× cross" / "3× isolated". */
export function levLabel(r, T = (en) => en) {
  return r ? `${r.lev}× ${r.cross ? T('cross', 'cruzado') : T('isolated', 'aislado')}` : ''
}

/** A trade's leverage from its entry orders: the first recorded; `mixed` when they differ. */
export function levOfOrders(oids, scope = levScope()) {
  const rs = (oids ?? []).map(o => levOf(o, scope)).filter(Boolean)
  if (!rs.length) return null
  const min = Math.min(...rs.map(r => r.lev)), max = Math.max(...rs.map(r => r.lev))
  return { ...rs[0], mixed: min !== max, min, max }
}
