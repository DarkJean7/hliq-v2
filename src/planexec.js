/**
 * A displayed plan → a concrete order ticket.
 *
 * The Signals card and the Analysis card both print a plan: "entry 144.74, stop 138.78, target
 * 153.85 (R:R 1.5)". Everything needed to place it is there except the one number that decides
 * how much it can cost you, so the button that places it has to invent a SIZE, and that is the
 * whole of this file.
 *
 * SIZED BY RISK, not by notional: size = (risk% × equity) ÷ the distance to the stop. A plan
 * with a far stop gets a small position and a tight one gets a bigger position, so every plan
 * risks the same amount of money and the R:R printed beside it means what it says. Sizing by a
 * share of margin instead would make the same "R:R 1.5" cost five times more on one plan than
 * another, which is the opposite of what a plan is for. It is how backtest.js (riskPct) and
 * src/oracle3.js already size, so the figure on screen matches what the bots do.
 *
 * Pure: numbers in, a ticket or a refusal out. No DOM, no network, no account lookup — the
 * caller passes what it knows, and anything it does not know arrives as null and is REFUSED
 * rather than guessed. An unknown account value sized as zero, or as some default, is how you
 * place an order for an amount nobody chose.
 */

/** Risked per plan, as a % of account equity, unless the sheet says otherwise. */
export const DEFAULT_RISK_PCT = 1
/** Hyperliquid refuses an order worth less than this. */
export const MIN_NOTIONAL = 10
/** Hyperliquid's base fees: taker on a market fill (and on a stop or target, which trigger as
 *  market orders), maker on a resting limit. Higher tiers pay less; this is the most anyone pays. */
export const TAKER_FEE = 0.00045
export const MAKER_FEE = 0.00015
/** Past this the sheet says so: a plan is not worth a quarter of the account at risk. */
export const MAX_RISK_PCT = 25

const num = (v) => { const n = typeof v === 'string' ? parseFloat(v) : v; return Number.isFinite(n) ? n : null }
const floorTo = (n, dp) => { const f = 10 ** Math.max(0, dp | 0); return Math.floor(n * f) / f }

/**
 * Build the ticket, or say why not.
 *
 * @returns {{ ok: true, ticket: object }} | {{ ok: false, error: string }}
 *
 * `kind` is the plan's own advice about WHERE to get in: 'now' fills at the market, anything
 * else rests a limit at the plan's entry. The plan says "open now" only when price is already
 * at the level, so this is the plan's judgement rather than a new one.
 */
export function planTicket({
  plan, side, coin, mark = null, equity = null, available = null,
  riskPct = DEFAULT_RISK_PCT, szDecimals = 4, leverage = null, kind = 'now',
  liqOf = null,
}) {
  if (!plan) return { ok: false, error: 'No plan to place.' }
  if (side !== 'long' && side !== 'short') return { ok: false, error: 'This plan has no side.' }

  const entry = num(plan.entry), stop = num(plan.stop), target = num(plan.t1)
  if (!(entry > 0)) return { ok: false, error: 'The plan has no entry price.' }
  if (!(stop > 0)) return { ok: false, error: 'The plan has no stop, so there is no size to work out.' }

  // The stop has to be where the trade is WRONG. A stop above a long's entry would be taken as
  // soon as it is placed, and it would make the risk distance negative — a size with the wrong
  // sign, which is an order to the other side.
  const long = side === 'long'
  if (long ? stop >= entry : stop <= entry) {
    return { ok: false, error: `The stop is on the wrong side of the entry for a ${side}.` }
  }

  const eq = num(equity)
  if (eq == null) return { ok: false, error: 'Account value has not loaded yet.' }
  if (!(eq > 0)) return { ok: false, error: 'This account has nothing to trade with.' }

  const pct = num(riskPct)
  if (!(pct > 0)) return { ok: false, error: 'Set how much to risk.' }
  if (pct > MAX_RISK_PCT) return { ok: false, error: `Risking more than ${MAX_RISK_PCT}% of the account on one plan is not allowed here.` }

  const stopDist = Math.abs(entry - stop)
  const riskUsd = eq * (pct / 100)
  const raw = riskUsd / stopDist
  const sz = floorTo(raw, szDecimals)
  if (!(sz > 0)) {
    return { ok: false, error: `Risking ${pct}% of ${fmtUsd(eq)} is too little to buy one step of ${coin ?? 'this market'}.` }
  }

  const notional = sz * entry
  if (notional < MIN_NOTIONAL) {
    return { ok: false, error: `That works out to ${fmtUsd(notional)}, under the ${fmtUsd(MIN_NOTIONAL)} the exchange accepts. Raise the risk or pick a plan with a tighter stop.` }
  }

  const lev = num(leverage)
  const margin = lev > 0 ? notional / lev : null
  // What the stop actually costs if it fills where it was placed. Not the same as riskUsd once
  // the size has been floored to the market's step.
  const riskAtStop = sz * stopDist
  const rewardAtTarget = target != null && target > 0 ? sz * Math.abs(target - entry) : null
  const rr = rewardAtTarget != null && riskAtStop > 0 ? rewardAtTarget / riskAtStop : null

  // What the trade nets, fees included: in at the market (taker) or a resting limit (maker), out
  // at the stop or the target, both of which trigger as market orders.
  const feeIn = notional * (kind === 'now' ? TAKER_FEE : MAKER_FEE)
  const lossNet = riskAtStop + feeIn + sz * stop * TAKER_FEE
  const tgtOk = target != null && target > 0 && (long ? target > entry : target < entry)
  const winNet = tgtOk ? sz * Math.abs(target - entry) - feeIn - sz * target * TAKER_FEE : null
  const stopPct = (stop - entry) / entry * 100
  const targetPct = tgtOk ? (target - entry) / entry * 100 : null

  // Liquidation comes from the caller (it needs the account: cross backing, other positions),
  // as { px } or { none: true } (nothing liquidates it), or null when it cannot tell.
  let liq = null
  if (typeof liqOf === 'function') { try { liq = liqOf(sz, entry) ?? null } catch { liq = null } }
  const liqPx = liq?.px > 0 ? liq.px : null

  const warnings = []
  const avail = num(available)
  if (margin != null && avail != null && margin > avail) {
    warnings.push(`Needs ${fmtUsd(margin)} of margin and ${fmtUsd(avail)} is free — the exchange may refuse it.`)
  }
  if (target != null && target > 0 && (long ? target <= entry : target >= entry)) {
    warnings.push('The target is on the wrong side of the entry, so no take-profit will be set.')
  }
  // A liquidation between the entry and the stop means the stop never gets its turn: the loss
  // is the margin, not the 1% the sheet was sized for.
  if (liqPx != null && (long ? liqPx >= stop : liqPx <= stop)) {
    warnings.push(`Liquidation (~${fmtNum(liqPx)}) comes before the stop (${fmtNum(stop)}), so the stop would never fill. Lower the leverage.`)
  }
  const mk = num(mark)
  // A limit resting the wrong side of the market fills instantly at the market instead, which is
  // not what "wait for the pullback" meant.
  if (kind !== 'now' && mk > 0 && (long ? entry >= mk : entry <= mk)) {
    warnings.push('Price is already past the entry, so this would fill immediately rather than wait.')
  }

  return {
    ok: true,
    ticket: {
      coin, side, isBuy: long, kind,
      orderType: kind === 'now' ? 'market' : 'limit',
      entry, stop,
      target: target != null && target > 0 && (long ? target > entry : target < entry) ? target : null,
      sz, notional, margin, leverage: lev > 0 ? lev : null,
      riskPct: pct, riskUsd, riskAtStop, rr,
      stopDist, warnings,
      feeIn, lossNet, winNet, stopPct, targetPct,
      liqPx, liqNone: !!liq?.none, liqKnown: liq != null,
      liqPct: liqPx != null ? (liqPx - entry) / entry * 100 : null,
      equity: eq,
    },
  }
}

const fmtNum = (n) => { const a = Math.abs(n); return n.toFixed(a >= 1000 ? 1 : a >= 1 ? 3 : 6).replace(/\.?0+$/, '') }
const sPct = (p) => `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p).toFixed(Math.abs(p) < 10 ? 2 : 1)}%`

/** Short money, for the sheet and for the refusals above. */
export function fmtUsd(n) {
  const v = num(n)
  if (v == null) return '—'
  const a = Math.abs(v)
  const s = v < 0 ? '−' : ''
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(2)}M`
  if (a >= 1000) return `${s}$${a.toLocaleString('en-US', { maximumFractionDigits: 0 })}`
  if (a >= 1) return `${s}$${a.toFixed(2)}`
  return `${s}$${a.toFixed(4)}`
}

/**
 * The rows the confirm sheet shows, as [label, value, tone] — pure, so what the sheet promises
 * can be asserted without a browser.
 *
 * Risk is listed as what the STOP costs, not as the percentage asked for: the size is floored to
 * the market's step, so 1% of the account is the request and this is the bill.
 */
export function ticketRows(ticket, { T = (en) => en, fmtPx = (n) => String(n) } = {}) {
  if (!ticket) return []
  const k = ticket
  return [
    [T('Side', 'Lado'), `${k.side === 'long' ? T('Long', 'Largo') : T('Short', 'Corto')} · ${k.orderType === 'market' ? T('market', 'mercado') : T('limit', 'límite')}`, k.side === 'long' ? 'up' : 'dn'],
    [T('Size', 'Tamaño'), `${k.sz} ${k.coin ?? ''}`.trim(), ''],
    [T('Entry', 'Entrada'), fmtPx(k.entry), ''],
    [T('Stop', 'Stop'), fmtPx(k.stop) + (k.stopPct != null ? ` (${sPct(k.stopPct)})` : ''), 'dn'],
    [T('Target', 'Objetivo'), k.target == null ? '—' : fmtPx(k.target) + (k.targetPct != null ? ` (${sPct(k.targetPct)})` : ''), k.target == null ? '' : 'up'],
    [T('Liq. price (est.)', 'Precio de liq. (est.)'), k.liqNone ? T('None at this size', 'Ninguno a este tamaño') : k.liqPx == null ? '—' : `${fmtPx(k.liqPx)} (${sPct(k.liqPct)})`, k.liqPx != null && (k.side === 'long' ? k.liqPx >= k.stop : k.liqPx <= k.stop) ? 'dn' : ''],
    [T('Order value', 'Valor de la orden'), fmtUsd(k.notional), ''],
    [T('Margin', 'Margen'), k.margin == null ? '—' : `${fmtUsd(k.margin)}${k.leverage ? ` · ${k.leverage}×` : ''}`, ''],
    [T('Risk at the stop', 'Riesgo en el stop'), `${fmtUsd(k.riskAtStop)} · ${k.riskPct}%`, 'dn'],
    [T('If the target fills', 'Si llega al objetivo'), k.winNet == null ? '—' : `+${fmtUsd(k.winNet).replace('−', '')} · +${(k.winNet / k.equity * 100).toFixed(2)}%`, k.winNet == null ? '' : 'up'],
    [T('If the stop fills', 'Si salta el stop'), `${fmtUsd(-k.lossNet)} · −${(k.lossNet / k.equity * 100).toFixed(2)}%`, 'dn'],
    [T('Fees (in + out)', 'Comisiones (entrada + salida)'), `~${(k.feeIn + k.sz * (k.target ?? k.stop) * TAKER_FEE).toFixed(2)}`, ''],
    [T('R:R', 'R:R'), k.rr == null ? '—' : k.rr.toFixed(2), ''],
  ]
}
