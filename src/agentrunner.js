/**
 * Runs the Agent Arena (src/agents.js) on the server, inside serve-prod.js.
 *
 * Each agent is a paper account of one server-owned paper owner (a secret made on first run and
 * kept in dir/secret, never in the repo), slot = the agent's id. Orders go through
 * paperHost.withStore — src/paper.js, the engine a person's paper account uses — so fees,
 * slippage and funding are the same, and the server's paper tick (serve-prod.js paperTickOnce)
 * fills the agents' stops while nothing here is running. It lives in serve-prod.js, not as a
 * strategy under server.js, so shipping it never restarts anybody's bot.
 *
 * It asks Hyperliquid for almost nothing: decisions are made from what is already on disk — the
 * Oracle's server log (24h calls) and the daily candles its logger keeps (data/oracle/<coin>.json)
 * — and the prices come from allMids, with metaAndAssetCtxs (limits and funding) at most every ten
 * minutes (paperhost.js marketFor/loadMarket). One worker runs it, by lease, like the logger.
 *
 * What it keeps (dir/state.json): per agent the last run, what it held (to tell a stop-out from
 * its own close), coins cooling down, an hourly equity curve (the paper store keeps only its
 * last 2,000 minutes), and the journal of every open, close and stop with its reason.
 * dir/summary.json is what GET /agents-data serves.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, statSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { AGENTS, planOf, sizeFor, maxDrawdown, thin } from './agents.js'
import { marketFor } from './paperhost.js'
import { splitAdjusted, AGENTS_V2, scalper2x3 } from './agents2.js'
import { oracle3, oracle3x3, oracle4, oracle41 } from './oracle3.js'
import { RETIRED, REVIEWS, reviewVerdict } from './agentretire.js'
import { indexBot } from './indexbot.js'
import { rektAgent, cleanConfig, initLearn } from './rekt.js'
import { maxRunupPct } from './runup.js'
import { tradeWindows } from './tradegroup.js'
import { trackRecord, openLossOf, holdsStep } from './trackrecord.js'
import { posHealthPct } from './posgroup.js'
import { agentName } from './paperboard.js'

/** Rekt-01's controls (POST /agents-control, dev mode): what each sets its status to. */
export const CONTROLS = { start: 'running', pause: 'paused', stop: 'stopped', restart: 'running', reset: null, clear: null }

const HOUR = 3600e3, DAY = 24 * HOUR
const MIN_NOTIONAL = 10                 // Hyperliquid refuses an order worth less than $10
export const SUMMARY_MS = 5 * 60e3
export const LEASE_MS = 3 * 60e3
export const COOL_MS = DAY
export const JOURNAL_KEEP = 300

function readJson(f) { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }
function writeJson(f, v) { const t = `${f}.${process.pid}.tmp`; writeFileSync(t, JSON.stringify(v)); renameSync(t, f) }

const sideOf = (szi) => (szi > 0 ? 'long' : 'short')

/**
 *   dir: the arena's own files; paperHost: serve-prod.js's (src/paperhost.js)
 *   post(body): Hyperliquid /info; readings(): { coin: { score, sigma, t } } — the latest 24h call
 *   oracleDir: the logger's per-market candle files
 */
// Bot Pit 2.0 runs beside v1, each on its own $1,000 (src/agents2.js), so every card is a comparison.
// Oracle 3.0 is 1.0 with profit-taking (src/oracle3.js), on its own $1,000 like the rest; 3.0x3 is
// the same bot at 3× leverage, beside it.
// Insolvent Index trades only the featured "insolvent" index (src/indexbot.js).
// Retired bots stay in this list: their record is kept and shown behind "Show retired bots"
// (src/agentretire.js says which, and why). They never run again.
export const ALL_AGENTS = [...AGENTS, ...AGENTS_V2, scalper2x3, oracle3, oracle3x3, oracle4, oracle41, indexBot, rektAgent]

export function createAgentRunner({ dir, paperHost, post, readings = () => ({}), fastReadings = () => ({}), indexOf = () => null, oracleDir, now = () => Date.now(), log = console, agents = ALL_AGENTS, rng = Math.random }) {
  mkdirSync(dir, { recursive: true })
  const SECRET = join(dir, 'secret'), STATE = join(dir, 'state.json'), SUMMARY = join(dir, 'summary.json'), LEASE = join(dir, 'lease')
  // The agents' rows on the paper leaderboard, and their trades for its Visit view (src/paperboard.js).
  const BOARD = join(dir, 'board.json')
  // Rekt-01's settings (src/rekt.js), written by POST /agents-config in dev mode, read every run.
  const CONFIG = join(dir, 'rekt-config.json')
  const configOf = () => cleanConfig(readJson(CONFIG) ?? {})
  // The settings form does not carry the status: the controls own it, so a save never un-stops it.
  function saveConfig(c) { const cfg = cleanConfig({ ...c, status: configOf().status }); writeJson(CONFIG, cfg); return cfg }
  // A control is queued for the worker holding the lease — the only one that may touch state.json
  // and the paper store — and the status written now, so the board says it at once.
  const COMMANDS = join(dir, 'rekt-commands.json')
  function control(action) {
    if (!Object.hasOwn(CONTROLS, action)) throw new Error('unknown control')
    const q = readJson(COMMANDS)
    writeJson(COMMANDS, [...(Array.isArray(q) ? q : []), { action, t: now() }].slice(-20))
    const status = CONTROLS[action]
    const cfg = status ? cleanConfig({ ...configOf(), status }) : configOf()
    writeJson(CONFIG, cfg)
    return cfg
  }
  function takeCommands() {
    if (!existsSync(COMMANDS)) return []
    const work = COMMANDS + '.work'
    try { renameSync(COMMANDS, work) } catch { return [] }
    const q = readJson(work)
    try { unlinkSync(work) } catch {}
    return Array.isArray(q) ? q : []
  }
  let secret = null
  function secretOf() {
    if (secret) return secret
    try { secret = readFileSync(SECRET, 'utf8').trim() } catch {}
    if (!/^[0-9a-f]{64}$/.test(secret ?? '')) {
      secret = randomBytes(32).toString('hex')
      writeFileSync(SECRET, secret, { mode: 0o600 })
    }
    return secret
  }
  const emptyState = () => ({ started: now(), agents: {} })
  const agentState = (st, id) => (st.agents[id] ??= { last: 0, held: [], cool: {}, curve: [], journal: [] })

  function holdLease() {
    try {
      const t = now(), mine = String(process.pid)
      if (existsSync(LEASE)) {
        const who = readFileSync(LEASE, 'utf8').trim()
        if (who !== mine && t - statSync(LEASE).mtimeMs < LEASE_MS) return false
      }
      writeFileSync(LEASE, mine)
      return true
    } catch { return false }
  }

  // Daily candles of every market the logger keeps; re-read at most hourly (they change daily).
  let dailyCache = null
  function daily() {
    if (dailyCache && now() - dailyCache.at < HOUR) return dailyCache.map
    const map = {}
    let names = []
    try { names = readdirSync(oracleDir).filter(f => f.endsWith('.json') && f !== 'state.json') } catch {}
    for (const f of names) {
      const m = readJson(join(oracleDir, f))
      // Split-adjusted: a HIP-3 stock split read raw is a −90% month (src/agents2.js splitAdjusted).
      if (m?.coin && m.candles?.['1d']?.length) map[m.coin] = splitAdjusted(m.coin, m.candles['1d'])
    }
    dailyCache = { at: now(), map }
    return map
  }

  let market = null
  async function marketWith(coins) {
    market = await marketFor(post, new Set(['BTC', ...coins]), market, now())
    return market
  }

  /** What the store holds now, and journal lines for positions that left without the agent closing them. */
  function reconcile(P, a, as) {
    const t = now()
    const pos = P.paperStore().positions.filter(p => p.szi)
    // What a bot that scales out needs (src/oracle3.js): the entry, the mark, the size it opened at,
    // the best price since, and how many profit steps it has taken. Kept across runs in as.held.
    const heldNow = pos.map(p => {
      const was = as.held.find(h => h.coin === p.coin && h.side === sideOf(p.szi))
      const mark = P.paperMark(p.coin), long = p.szi > 0
      const best = was?.bestPx > 0 && mark > 0 ? (long ? Math.max(was.bestPx, mark) : Math.min(was.bestPx, mark)) : (mark > 0 ? mark : null)
      return {
        coin: p.coin, side: sideOf(p.szi), openedAt: was?.openedAt ?? t,
        entryPx: Number(p.entryPx), mark, szi: Number(p.szi),
        upnl: mark > 0 ? Number(p.szi) * (mark - Number(p.entryPx)) : null,
        sz0: was?.sz0 ?? Math.abs(Number(p.szi)), bestPx: best, tier: was?.tier ?? 0,
      }
    })
    for (const h of as.held) {
      if (heldNow.some(x => x.coin === h.coin && x.side === h.side)) continue
      // Gone while nothing here closed it: the stop (or liquidation) on the server tick.
      const f = P.paperFills().filter(x => x.coin === h.coin && x.time >= (h.openedAt ?? 0) && Number(x.closedPnl))
      const pnl = f.length ? Number(f[0].closedPnl) - Number(f[0].fee || 0) : null
      as.journal.push({ t, kind: 'stop', coin: h.coin, side: h.side, px: f.length ? Number(f[0].px) : null, sz: f.length ? Math.abs(Number(f[0].sz)) : null, pnl, why: pnl > 0 ? 'take-profit or trailing stop hit' : 'stop hit' })
      if (as.learn) a.onClose?.(as.learn, h.coin, pnl)
      // A 2.0 bot waits longer after a LOSING stop (Dip 2.0: 7 days — v1 bought XMR back the day after).
      as.cool[h.coin] = t + (pnl != null && pnl < 0 && a.coolStop ? a.coolStop : COOL_MS)
    }
    as.held = heldNow
    return heldNow
  }

  function order(P, coin, isBuy, sz, { reduce = false, trigger = null, tpsl = 'sl' } = {}) {
    const mark = P.paperMark(coin)
    const o = trigger
      ? { a: 0, b: isBuy, p: trigger * (isBuy ? 1.05 : 0.95), s: sz, r: true, t: { trigger: { isMarket: true, triggerPx: trigger, tpsl } } }
      : { a: 0, b: isBuy, p: mark * (isBuy ? 1.1 : 0.9), s: sz, r: reduce, t: { limit: { tif: 'Ioc' } } }
    const st = P.paperOrder({ orders: [o] }, coin)?.response?.data?.statuses?.[0]
    return st?.error ? { error: st.error } : { ok: true, px: Number(st?.filled?.avgPx) || mark }
  }

  /** One agent's run: look, decide, close what it no longer wants, open what it does. */
  function run(a, as, ctxBase, mk) {
    const t = now()
    return paperHost.withStore(secretOf(), a.id, mk, (P) => {
      const held = reconcile(P, a, as)
      for (const [c, u] of Object.entries(as.cool)) if (u <= t) delete as.cool[c]
      if (a.stateful) as.learn ??= initLearn(t)
      const index = a.indexName ? (indexOf(a.indexName) ?? null) : undefined
      const wanted = a.decide({ ...ctxBase, index, now: t, held, cool: as.cool, learn: as.learn, config: ctxBase.config, equity: P.paperEquity(), rng })
      if (wanted == null) { if (as.journal.at(-1)?.kind !== 'skip') as.journal.push({ t, kind: 'skip', why: 'data missing: nothing changed' }); return }
      const { close, open } = planOf(held, wanted)
      for (const h of close) {
        const p = P.paperStore().positions.find(x => x.coin === h.coin)
        if (!p) continue
        const before = P.paperFills().length
        const r = order(P, h.coin, p.szi < 0, Math.abs(p.szi), { reduce: true })
        if (r.error) { as.journal.push({ t, kind: 'error', coin: h.coin, why: r.error }); continue }
        const f = P.paperFills().slice(0, P.paperFills().length - before)
        const pnl = f.reduce((s, x) => s + Number(x.closedPnl || 0) - Number(x.fee || 0), 0)
        as.journal.push({ t, kind: 'close', coin: h.coin, side: h.side, px: r.px, sz: Math.abs(p.szi), pnl, why: wanted.find(w => w.coin === h.coin)?.why ?? 'no longer qualifies' })
        if (as.learn) a.onClose?.(as.learn, h.coin, pnl)
        as.cool[h.coin] = t + COOL_MS
      }
      // Closed here, not stopped: the next reconcile must not read them as stop-outs.
      as.held = as.held.filter(h => !close.includes(h))
      // Profit taken off a position it keeps (src/oracle3.js scaleOut): part of it closed at the
      // mark, the step remembered so it is taken once. The stop orders stay as they are — a fired
      // trigger fills at most what is left (paper.js), and a stopPx below moves it.
      for (const w of wanted) {
        if (!(w.trim?.frac > 0) || open.includes(w)) continue
        const p = P.paperStore().positions.find(x => x.coin === w.coin && x.szi)
        const h = as.held.find(x => x.coin === w.coin && x.side === w.side)
        const asset = mk.assets?.[w.coin], mark = P.paperMark(w.coin)
        if (!p || !h || sideOf(p.szi) !== w.side || !(mark > 0)) continue
        const f = 10 ** Math.max(0, asset?.szDecimals ?? 4)
        const sz = Math.floor(Math.abs(p.szi) * Math.min(1, w.trim.frac) * f) / f
        // Too small to send ($10 minimum): the step counts as taken, or it is asked for every hour.
        if (!(sz > 0) || sz * mark < MIN_NOTIONAL) { h.tier = w.trim.tier; continue }
        const before = P.paperFills().length
        const r = order(P, w.coin, p.szi < 0, sz, { reduce: true })
        if (r.error) { as.journal.push({ t, kind: 'error', coin: w.coin, why: r.error }); continue }
        const fl = P.paperFills().slice(0, P.paperFills().length - before)
        const pnl = fl.reduce((s, x) => s + Number(x.closedPnl || 0) - Number(x.fee || 0), 0)
        as.journal.push({ t, kind: 'trim', coin: w.coin, side: w.side, px: r.px, sz, pnl, why: w.trim.why ?? w.why })
        h.tier = w.trim.tier
      }
      for (const w of wanted) {
        if (!(w.stopPx > 0) || open.includes(w)) continue
        const p = P.paperStore().positions.find(x => x.coin === w.coin && x.szi)
        if (!p) continue
        const long = p.szi > 0, mark = P.paperMark(w.coin)
        if (!(mark > 0) || (long ? w.stopPx >= mark : w.stopPx <= mark)) continue
        const sl = P.paperStore().orders.find(o => o.coin === w.coin && o.isTrigger && o.tpsl !== 'tp')
        if (sl && (long ? Number(sl.triggerPx) >= w.stopPx : Number(sl.triggerPx) <= w.stopPx)) continue
        if (sl) P.paperCancel(sl.oid)
        order(P, w.coin, !long, Math.abs(p.szi), { trigger: w.stopPx })
      }
      // Cancel stops left behind by a close (the tick would, a minute later).
      for (const o of [...P.paperStore().orders]) if (o.reduceOnly && !P.paperStore().positions.some(p => p.coin === o.coin)) P.paperCancel(o.oid)
      const equity = P.paperEquity()
      for (const w of open) {
        const px = P.paperMark(w.coin)
        const asset = mk.assets?.[w.coin]
        if (!(px > 0) || !asset) { as.journal.push({ t, kind: 'error', coin: w.coin, why: 'no price' }); continue }
        const lev = Math.min(w.lev ?? a.lev, asset.maxLeverage ?? a.lev)
        // 2% left over for the fee and the slippage: at 1× the whole equity is not enough margin.
        // An agent may size it itself (Rekt-01 sizes by the most its stop may lose).
        const target = w.notional != null ? w.notional : equity * 0.98 * lev / a.max
        // …but never more than the margin still FREE can carry. An equal share of equity is not
        // what is left once other positions (and their losses) have taken theirs: the Oracle bot
        // asked for $326 of margin with $294–$309 free, and was refused every hour for a day.
        // 3% kept back for the fee and the fill landing past the mark.
        const free = Math.max(0, Number(P.paperPerpState()?.withdrawable) || 0)
        const notional = Math.min(target, free * 0.97 * lev)
        if (notional < MIN_NOTIONAL) {
          // Too little left to open anything worth having. Said once a day per market, not hourly.
          const said = as.journal.findLast?.(j => j.coin === w.coin && j.kind === 'skip')
          if (!said || t - said.t > DAY) as.journal.push({ t, kind: 'skip', coin: w.coin, why: `not enough free margin ($${free.toFixed(2)})` })
          continue
        }
        const sz = sizeFor(notional, 1, 1, px, asset.szDecimals)
        if (!(sz > 0)) continue
        // Isolated where the market allows nothing else (some HIP-3 markets), cross everywhere else.
        P.paperSetLeverage(w.coin, lev, !asset.isolatedOnly)
        const isBuy = w.side === 'long'
        const r = order(P, w.coin, isBuy, sz)
        if (r.error) { as.journal.push({ t, kind: 'error', coin: w.coin, why: r.error }); continue }
        let stop = null
        if (w.stopPct) {
          stop = r.px * (isBuy ? 1 - w.stopPct / 100 : 1 + w.stopPct / 100)
          order(P, w.coin, !isBuy, sz, { trigger: stop })
        }
        let tp = null
        if (w.tpPct) {
          tp = r.px * (isBuy ? 1 + w.tpPct / 100 : 1 - w.tpPct / 100)
          order(P, w.coin, !isBuy, sz, { trigger: tp, tpsl: 'tp' })
        }
        as.journal.push({ t, kind: 'open', coin: w.coin, side: w.side, px: r.px, sz, lev, stop, ...(tp ? { tp } : {}), why: w.why })
        if (as.learn) a.onOpen?.(as.learn, w, { t, equity })
      }
      reconcile(P, a, as)
    })
  }

  /**
   * Close everything at the mark and cancel its stops: stop, restart. Not the agent's choice, so
   * the trade teaches its stop/hold arms nothing and the coin does not cool down.
   */
  function flatten(a, as, mk, why) {
    const t = now()
    return paperHost.withStore(secretOf(), a.id, mk, (P) => {
      reconcile(P, a, as)
      for (const p of [...P.paperStore().positions].filter(x => x.szi)) {
        const before = P.paperFills().length
        const r = order(P, p.coin, p.szi < 0, Math.abs(p.szi), { reduce: true })
        if (r.error) { as.journal.push({ t, kind: 'error', coin: p.coin, why: r.error }); continue }
        const f = P.paperFills().slice(0, P.paperFills().length - before)
        as.journal.push({ t, kind: 'close', coin: p.coin, side: sideOf(p.szi), px: r.px, sz: Math.abs(p.szi), pnl: f.reduce((s, x) => s + Number(x.closedPnl || 0) - Number(x.fee || 0), 0), why })
        if (as.learn?.open) delete as.learn.open[p.coin]
      }
      for (const o of [...P.paperStore().orders]) P.paperCancel(o.oid)
      as.held = []
    })
  }

  /** One queued control, applied by the leased worker. Status is already in the config. */
  function applyCommand(st, { action, t }, mk) {
    const a = agents.find(x => x.personal)
    if (!a) return
    const as = agentState(st, a.id)
    if (action === 'reset') {
      // "just clean my tx but not what it has learned": a fresh $1,000 account, no record and no
      // chart — and every weight, shadow call and stop/hold result it has learned, kept. Only what
      // belonged to the old account goes: its open trades, its peak, a drawdown pause.
      paperHost.withStore(secretOf(), a.id, mk, (P) => P.paperReset())
      const learn = as.learn ?? initLearn(t)
      learn.open = {}; learn.peak = null; learn.pausedBy = null
      st.agents[a.id] = { last: 0, held: [], cool: {}, curve: [], journal: [{ t, kind: 'note', why: 'trades cleared: a fresh $1,000, what it learned kept' }], learn }
      return
    }
    if (action === 'clear') {
      // A clean slate: a fresh $1,000 paper account, no record, nothing learned.
      paperHost.withStore(secretOf(), a.id, mk, (P) => P.paperReset())
      st.agents[a.id] = { last: 0, held: [], cool: {}, curve: [], journal: [{ t, kind: 'note', why: 'track cleared: a fresh $1,000 and nothing learned' }], learn: initLearn(t) }
      return
    }
    if (action === 'stop' || action === 'restart') flatten(a, as, mk, action === 'stop' ? 'stopped by you' : 'restarted by you')
    if (action === 'restart') as.cool = {}
    as.journal.push({ t, kind: 'note', why: { start: 'started by you', pause: 'paused by you: keeps what it holds, opens nothing new', stop: 'stopped by you: holds nothing until started', restart: 'restarted by you: closed everything, deciding afresh' }[action] })
    // Start and restart act now, not at the end of the hour.
    if (action === 'start' || action === 'restart') as.last = 0
  }

  /**
   * One agent as a paper-board row — the fields and the track record main.js _lbPaperPayload
   * posts for a person's account, from the same modules, so the board and its Visit view render
   * it with no special case.
   */
  function boardRow(P, a) {
    const s = P.paperStore()
    const pos = P.paperPerpState().assetPositions
    const fills = s.fills ?? []
    const closed = fills.filter(f => parseFloat(f.closedPnl ?? 0) !== 0)
    const track = trackRecord({
      windows: tradeWindows(closed), portfolio: P.paperPortfolio(),
      lastFillAt: fills.reduce((m, f) => Math.max(m, +f.time || 0), 0) || null,
      openLoss: openLossOf(pos), holds: holdsStep(null, fills),
    })
    const health = pos.map(({ position: p }) => posHealthPct(p.szi, p.entryPx, p.liquidationPx, P.paperMark(p.coin))).filter(Number.isFinite)
    return {
      row: {
        name: agentName(a.name), agent: true, agentId: a.id,
        equity: P.paperEquity(), pnl: P.paperPnl(), trades: track.trades, wins: track.wins, track,
        unrealizedPnl: pos.reduce((x, ap) => x + parseFloat(ap.position?.unrealizedPnl ?? 0), 0),
        realizedPnl: closed.reduce((x, f) => x + parseFloat(f.closedPnl ?? 0), 0),
        volume: fills.reduce((x, f) => x + Math.abs(parseFloat(f.sz ?? 0)) * parseFloat(f.px ?? 0), 0),
        healthPct: health.length ? Math.min(...health) : 100,
        positions: pos, openOrders: P.paperOpenOrders(), created: s.created ?? null,
      },
      fills: fills.slice(0, 200).map(f => ({ coin: f.coin, tid: f.tid, time: f.time, side: f.side, px: f.px, sz: f.sz, closedPnl: f.closedPnl, fee: f.fee, startPosition: f.startPosition ?? null, dir: f.dir })),
    }
  }

  /** Unrealized across a summarized account's open positions. */
  const upnlOf = (acct) => (acct?.positions ?? []).reduce((x, p) => x + (Number(p.upnl) || 0), 0)

  /** The board: every agent's account now, its curve and its journal → dir/summary.json. */
  function summarize(st, mk) {
    const t = now()
    const cfg = configOf()
    const rows = [], boards = []
    for (const a of agents) {
      const as = agentState(st, a.id)
      const acct = paperHost.withStore(secretOf(), a.id, mk, (P) => {
        reconcile(P, a, as)
        const ps = P.paperPerpState()
        return {
          equity: P.paperEquity(), deposited: P.paperDeposited(), funding: P.paperFundingTotal(),
          // What a position row on the Trade screen shows. liq null is HL's "cannot be liquidated on
          // price alone", not zero; funding is the cashflow (+ received), HL's sinceOpen negated.
          positions: ps.assetPositions.map(({ position: p }) => ({ coin: p.coin, szi: Number(p.szi), entryPx: Number(p.entryPx), mark: P.paperMark(p.coin), upnl: Number(p.unrealizedPnl), lev: p.leverage?.value ?? null, value: Number(p.positionValue),
            liq: p.liquidationPx == null ? null : Number(p.liquidationPx), margin: Number(p.marginUsed), cross: p.leverage?.type !== 'isolated', funding: -Number(p.cumFunding?.sinceOpen ?? 0) })),
          cash: Number(ps.withdrawable),
          stops: P.paperStore().orders.filter(o => o.isTrigger).map(o => ({ coin: o.coin, px: o.triggerPx, tp: o.tpsl === 'tp' })),
          board: boardRow(P, a),
        }
      })
      // A retired bot leaves the paper leaderboard, and its curve ends where it retired.
      boards.push({ id: a.id, hidden: as.retired ? true : a.personal ? !cfg.arena : false, row: { ...acct.board.row, updated: t }, fills: acct.board.fills })
      const lastPt = as.curve.at(-1)
      if (!as.retired && (!lastPt || t - lastPt[0] >= HOUR)) as.curve.push([t, acct.equity])
      const closed = as.journal.filter(j => (j.kind === 'close' || j.kind === 'stop') && Number.isFinite(j.pnl))
      const curve = as.retired ? [...as.curve] : [...as.curve, [t, acct.equity]]
      rows.push({
        id: a.id, name: a.name, color: a.color, blurb: a.blurb, lev: a.levOf?.(cfg) ?? a.lev, max: a.maxOf?.(cfg) ?? a.max, every: a.every, baseline: !!a.baseline,
        retired: as.retired ?? null, review: !as.retired && REVIEWS[a.id] && !as.reviewed ? { at: REVIEWS[a.id].at, what: REVIEWS[a.id].what } : null,
        ...(a.personal ? { personal: true, hidden: !cfg.arena, config: cfg, learn: a.describe(as.learn ?? initLearn(t), cfg) } : {}),
        // When this run began: its curve's first point — Restart and Clear trades both empty it.
        since: curve[0]?.[0] ?? t,
        equity: acct.equity, start: acct.deposited, ret: (acct.equity / acct.deposited - 1) * 100,
        maxDD: maxDrawdown(curve), maxUp: maxRunupPct(curve) ?? 0, trades: closed.length, wins: closed.filter(j => j.pnl > 0).length,
        // Realized is DERIVED, not summed from the journal.
        //
        // It used to be the journal's own close and trim entries added up, and that left the card
        // not adding up: "if the account started at 1k, the unrealized and realized does not total
        // ~$1700". Funding never appears in the journal — it settles hourly against the balance —
        // and for the Oracle it was +$249 of a $769 gain, a third of the bot's whole result,
        // invisible. The journal is also capped at JOURNAL_KEEP, so the sum silently lost its
        // oldest trades on top of that.
        //
        // Taken from the books instead, the four numbers reconcile by construction:
        //   equity = deposited + realized + funding + unrealized
        realized: acct.equity - acct.deposited - upnlOf(acct) - (acct.funding ?? 0),
        funding: acct.funding ?? 0, cash: Number.isFinite(acct.cash) ? acct.cash : null,
        positions: acct.positions, stops: acct.stops, last: as.last, next: as.last + a.every,
        curve: thin(curve, 400), journal: as.journal.slice(-80).reverse(),
      })
    }
    writeJson(SUMMARY, { at: t, started: st.started, agents: rows })
    writeJson(BOARD, { at: t, agents: boards })
  }

  let busy = false, lastSummary = 0
  async function tick() {
    if (busy || !holdLease()) return
    busy = true
    try {
      const st = readJson(STATE) ?? emptyState()
      const t = now()
      const cmds = takeCommands()
      const live = agents.filter(a => !agentState(st, a.id).retired)
      if (!cmds.length && !live.some(a => t - agentState(st, a.id).last >= a.every) && t - lastSummary < SUMMARY_MS) return
      if (cmds.length) {
        const m0 = await marketWith(agents.flatMap(a => agentState(st, a.id).held.map(h => h.coin)))
        for (const c of cmds) { try { applyCommand(st, c, m0) } catch (e) { log.warn?.(`[agents] control ${c.action}: ${e.message}`) } }
      }
      // Retirement: a decided one once its date has come, or a review that failed. The bot closes
      // what it holds at the mark, once, and is never run again (src/agentretire.js).
      const curves = Object.fromEntries(agents.map(a => [a.id, agentState(st, a.id).curve]))
      const leaving = []
      for (const a of live) {
        const as = agentState(st, a.id)
        if (RETIRED[a.id] && t >= RETIRED[a.id].at) { leaving.push([a, as, RETIRED[a.id].why]); continue }
        if (!REVIEWS[a.id] || as.reviewed) continue
        const v = reviewVerdict(a.id, REVIEWS[a.id], curves, t)
        if (!v) continue
        if (v.retire) leaving.push([a, as, v.why])
        else { as.reviewed = t; as.journal.push({ t, kind: 'note', why: v.why[0] }) }
      }
      if (leaving.length) {
        const m1 = await marketWith(leaving.flatMap(([, as]) => as.held.map(h => h.coin)))
        for (const [a, as, why] of leaving) {
          try { flatten(a, as, m1, 'retired') } catch (e) { log.warn?.(`[agents] retire ${a.id}: ${e.message}`) }
          as.retired = { t, why }
          as.journal.push({ t, kind: 'note', why: why[0] })
        }
      }
      const due = live.filter(a => !agentState(st, a.id).retired && t - agentState(st, a.id).last >= a.every)
      const needDaily = due.some(a => a.uses ? a.uses.includes('daily') : (a.id !== 'oracle' && a.id !== 'hodl' && !a.fast))
      const ctxBase = {
        config: configOf(),
        readings: due.some(a => a.id === 'oracle' || a.stateful || a.uses?.includes('readings')) ? readings() : {},
        // The Oracle's 1-hour calls, for a bot that trades by the hour (the Scalper).
        fast: due.some(a => a.fast || a.uses?.includes('fast')) ? fastReadings() : {},
        daily: needDaily ? daily() : {},
      }
      const heldCoins = agents.flatMap(a => agentState(st, a.id).held.map(h => h.coin))
      // Every bot may pick a HIP-3 market ("make sure all bots accept hip3"), and one is priced by
      // its own dex's allMids, which marketFor reads only for dexes it is handed a coin of. One
      // coin per dex in the history or the Oracle's calls prices that whole dex (2 weight each),
      // so whatever a bot picks can be opened, not just scored.
      const hip3 = [...new Map([...Object.keys(ctxBase.daily ?? {}), ...Object.keys(ctxBase.readings ?? {}), ...Object.keys(ctxBase.fast ?? {})]
        .filter(c => c.includes(':')).map(c => [c.split(':')[0], c])).values()]
      const mk = await marketWith([...heldCoins, ...hip3])
      ctxBase.funding = mk.funding ?? {}
      ctxBase.marks = mk.marks ?? {}
      for (const a of due) {
        const as = agentState(st, a.id)
        try { run(a, as, ctxBase, mk) } catch (e) { as.journal.push({ t, kind: 'error', why: String(e.message).slice(0, 200) }); log.warn?.(`[agents] ${a.id}: ${e.message}`) }
        as.last = t
        if (as.journal.length > JOURNAL_KEEP) as.journal = as.journal.slice(-JOURNAL_KEEP)
      }
      // Coins just opened need their prices for the board.
      const mk2 = due.length ? await marketWith(agents.flatMap(a => agentState(st, a.id).held.map(h => h.coin))) : mk
      summarize(st, mk2)
      lastSummary = t
      writeJson(STATE, st)
    } catch (e) {
      log.warn?.('[agents] tick failed:', e.message)
    } finally { busy = false }
  }

  return { tick, secret: secretOf, summaryFile: SUMMARY, boardFile: BOARD, configOf, saveConfig, control, _state: () => readJson(STATE) }
}

/** The latest 24h call per market from the Oracle's log entries ({ coin, hours, score, sigma, t }). */
export function latestReadings(entries, hours = 24) {
  const out = {}
  for (const e of entries ?? []) {
    if (e?.hours !== hours || !Number.isFinite(e.score)) continue
    if (!out[e.coin] || e.t > out[e.coin].t) out[e.coin] = { score: e.score, sigma: e.sigma, t: e.t }
  }
  return out
}
