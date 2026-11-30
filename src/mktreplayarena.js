/**
 * Infinite Forest — the Bot Pit's bots, trading a past day. "i would like to have the bots in the
 * arena to be also usable in the market replay".
 *
 * They are the SAME rules: each one's decide() from src/agents.js, unchanged, with the context the
 * live runner gives it rebuilt for a moment in the past. Three things differ, and the screen says so:
 *   - One coin. Live, most of them rank the 25 most-traded markets against each other; a run is one
 *     market, so the rule is applied to that market alone (agents.js universeOf, ctx.only).
 *   - The Oracle and the Scalper read the Oracle's score, which needs the order book. A past day has
 *     none, so their score is computed from candles and funding only (oraclescore.js readingsFor,
 *     80% of the signals instead of 90%).
 *   - Daily bots decide at the start and then once a day, as live: in a 4-hour run, once.
 * Sizing (an equal share of equity × its leverage), its stop, the 24-hour cooldown after a close,
 * and how often it looks (agent.every) are the live ones.
 *
 * NOTHING FROM THE FUTURE. History is fetched up to the run's start and only candles that had CLOSED
 * by then are kept; the candle forming at that moment, and every one after, is built from the
 * run's own bars as they play. Hyperliquid answers a candle that has since finished with its final
 * high and low, and keeping it would hand a bot the rest of its day.
 *
 * Pure apart from load(), which is handed the fetcher.
 */
import { AGENTS, sizeFor } from './agents.js'
import { readingsFor, pastOf } from './oraclescore.js'
import { heldBy } from './mktreplaybots.js'

const HOUR = 3600e3, DAY = 24 * HOUR
const COOL_MS = DAY                // src/agentrunner.js COOL_MS: a coin just closed is not reopened for a day
const ORACLE_IDS = new Set(['oracle', 'scalper'])

/** The Bot Pit bots that can trade a run. HODL BTC is left out: the scorecard already compares to holding. */
export const ARENA = AGENTS.filter(a => !a.baseline)
export const arenaById = (id) => ARENA.find(a => a.id === id) ?? null
export const arenaTag = (id) => 'pit:' + id
export const needsOracle = (id) => ORACLE_IDS.has(id)

/** Only candles that had finished by `start`: a candle still forming then would carry its future. */
export function closedBy(rows, ms, start) {
  return (rows ?? []).map(r => ({ t: +r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +(r.v ?? 0) }))
    .filter(k => Number.isFinite(k.c) && k.t + ms <= start)
    .sort((a, b) => a.t - b.t)
}

/**
 * Candles of size `ms`: the closed ones, then the rest built from finer pieces that came after
 * them (each piece itself closed, or the bar playing now). Buckets run on from the last closed
 * candle, so a weekly series keeps Hyperliquid's own week boundary.
 */
export function series(closed, pieces, ms) {
  const out = closed.slice()
  let anchor = out.length ? out[out.length - 1].t + ms : null
  for (const p of pieces) {
    if (anchor == null) anchor = Math.floor(p.t / ms) * ms
    if (p.t < anchor) continue
    const t = anchor + Math.floor((p.t - anchor) / ms) * ms
    const last = out[out.length - 1]
    if (last && last.t === t) { last.h = Math.max(last.h, p.h); last.l = Math.min(last.l, p.l); last.c = p.c; last.v += p.v || 0 }
    else out.push({ t, o: p.o, h: p.h, l: p.l, c: p.c, v: p.v || 0 })
  }
  return out
}

/**
 * Everything the arena bots need from before the run, once per run. `get(interval, startTime,
 * endTime)` returns Hyperliquid candle rows; `funding(startTime, endTime)` its funding history.
 * The Oracle's 4h/weekly history is only fetched when an Oracle bot is started (oracle: true).
 */
export async function load({ start, get, funding, oracle = false }) {
  const [d1, h1, f] = await Promise.all([
    get('1d', start - 400 * DAY, start - 1),
    get('1h', start - 8 * DAY, start - 1),
    funding(start - 8 * HOUR, start - 1).catch(() => null),
  ])
  const out = {
    d1: closedBy(d1, DAY, start),
    h1: closedBy(h1, HOUR, start),
    fundingBefore: (f ?? []).map(r => ({ time: +r.time, rate: +r.fundingRate })).filter(r => Number.isFinite(r.rate)),
    h4: null, w1: null,
  }
  if (oracle) await loadOracle(out, { start, get })
  return out
}
export async function loadOracle(data, { start, get }) {
  if (data.h4) return data
  const [h4, w1] = await Promise.all([get('4h', start - 366 * DAY, start - 1), get('1w', start - 3000 * DAY, start - 1)])
  data.h4 = closedBy(h4, 4 * HOUR, start)
  data.w1 = closedBy(w1, 7 * DAY, start)
  return data
}

/**
 * The candles as they stood at the moment the run has reached: closed history, then the hours
 * before the start, then the run's bars so far (the last one may still be forming).
 */
export function candlesNow(data, played) {
  const fine = [...data.h1, ...played]
  const d1 = series(data.d1, fine, DAY)
  const out = { '1d': d1 }
  if (data.h4) out['4h'] = series(data.h4, fine, 4 * HOUR)
  // Weekly: the closed weeks, then this week built from its days (series skips what is older).
  if (data.w1) out['1w'] = series(data.w1, d1, 7 * DAY)
  return out
}

/** The funding rate in force at `t`: the last one paid at or before it. Null when none is known. */
export function rateAt(rates, t) {
  let r = null
  for (const x of rates) { if (x.time <= t) r = x.rate; else break }
  return r
}

/**
 * A Bot Pit bot as an Infinite Forest bot: { start, onBar, stop } like src/mktreplaybots.js, trading
 * the run's book with its own tag. ctxOf() supplies { coin, data, played(), rates }.
 */
export function makeArenaBot(agent, ctxOf) {
  const tag = arenaTag(agent.id)
  let last = -Infinity, openedAt = null, side = null, cool = {}, samples = null, samplesAt = null
  const journal = []

  const heldSide = (book) => heldBy(book, tag)

  function readings(book, now, hours) {
    const { data, played, rates } = ctxOf()
    const candles = candlesNow(data, played())
    if (!candles['4h']?.length || !candles['1d']?.length) return {}
    // The learned weights and the cone change only with a new 4h candle, as on the server.
    const k4 = candles['4h'].length
    if (samples == null || samplesAt !== k4) { samples = pastOf(candles); samplesAt = k4 }
    const f = rateAt(rates, now)
    const r = readingsFor({ candles, price: book.px, fundingPctHr: f == null ? null : f * 100, hours: [hours], samples, now, minCoverage: 0.8 })[hours]
    return r ? { [ctxOf().coin]: { ...r, t: now } } : {}
  }

  function decideAt(book, now) {
    const { coin, data, played, rates } = ctxOf()
    const s = heldSide(book)
    if (!s && side) { cool[coin] = now + COOL_MS; side = null; openedAt = null }   // stopped out since
    const held = s ? [{ coin, side: s > 0 ? 'long' : 'short', openedAt }] : []
    const daily = { [coin]: candlesNow(data, played())['1d'] }
    const f = rateAt(rates, now)
    const ctx = {
      now, only: coin, daily, held, cool,
      funding: f == null ? {} : { [coin]: f },
      readings: agent.id === 'oracle' ? readings(book, now, 24) : {},
      fast: agent.id === 'scalper' ? readings(book, now, 1) : {},
      config: {}, equity: book.equity(), rng: Math.random,
    }
    let wanted
    try { wanted = agent.decide(ctx) } catch (e) { wanted = null; journal.push({ t: now, why: 'error: ' + e.message }) }
    if (wanted == null) { journal.push({ t: now, why: 'could not look (not enough history)' }); return }   // unknown: hold what it has
    const w = wanted.find(x => x.coin === coin) ?? null
    const want = w ? (w.side === 'long' ? 1 : -1) : 0
    if (s && Math.sign(s) !== want) {
      book.cancelTag(tag)
      book.market(-Math.sign(s), Math.abs(s) * book.px, tag)
      journal.push({ t: now, why: `closed ${s > 0 ? 'long' : 'short'}` + (w ? '' : ': no longer qualifies') })
      cool[coin] = now + COOL_MS; side = null; openedAt = null
    }
    if (want && Math.sign(heldSide(book)) !== want) {
      if ((cool[coin] ?? 0) > now) return
      // Live sizing: an equal share of equity × its leverage, across its `max` slots.
      const sz = sizeFor(book.equity(), agent.lev, agent.max, book.px, 8)
      const r = book.market(want, sz * book.px, tag)
      if (r.fill) {
        side = want; openedAt = now
        journal.push({ t: now, why: w.why })
        if (w.stopPct) book.stopOrder(-want, book.px * (1 - want * w.stopPct / 100), r.fill.sz, tag)
      } else journal.push({ t: now, why: `could not open: ${r.error}` })
    }
  }

  return {
    tag, journal,
    start({ book }) { last = book.t; decideAt(book, book.t) },
    onBar({ book, bar }) {
      const now = bar.t + (ctxOf().barMs ?? 900_000)
      if (now - last >= agent.every) { last = now; decideAt(book, now) }
    },
    stop({ book }) { book.cancelTag(tag) },
  }
}
