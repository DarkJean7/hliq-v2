#!/usr/bin/env node
/**
 * INSOLVENT TERMINAL — Strategy Server
 *
 * Manages strategy processes per address, streams live logs via SSE,
 * persists logs to disk, and records wins per strategy.
 *
 * Run:
 *   WALLET_KEY=0xYOUR_KEY node server.js
 *
 * Port: 3002
 */

import { createServer }                                       from 'node:http'
import { spawn }                                              from 'node:child_process'
import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, readlinkSync, writeFileSync, chmodSync, unlinkSync, statSync, renameSync } from 'node:fs'
import { publicRun, visibilityDefault } from './src/pflivepub.js'
import { createBudget, weightOf as hlWeightOf, HL_BUDGET } from './src/hlbudget.js'
import { join, dirname }                                      from 'node:path'
import { fileURLToPath }                                      from 'node:url'
import { homedir }                                            from 'node:os'
import { randomBytes, createCipheriv, createDecipheriv, createHmac, timingSafeEqual, createHash } from 'node:crypto'
import { ethers }                                             from 'ethers'
import { trackRecord, openLossOf, holdsStep, emptyHolds }     from './src/trackrecord.js'
import { depositStep }                                        from './src/depositbasis.js'
import { spotPxFrom, seedBook, SEED_MAX_MS }                            from './src/comboseed.js'
import { isSticker }                                          from './src/stickers.js'
import { isImageDataUrl, dataUrlBytes, CHAT_IMG_MAX_BYTES }   from './src/imgstore.js'
import { isAgentName }                                        from './src/paperboard.js'
import { trialMessage, payFromMessage, PROOF_MAX_AGE_MS }    from './src/ownerproof.js'

const __dirname  = dirname(fileURLToPath(import.meta.url))
const PORT       = 3002
const LOGS_DIR        = join(__dirname, 'logs')
const LEADERBOARD_FILE = join(__dirname, 'leaderboard.json')
const AGENTS_BOARD_FILE = join(__dirname, 'data', 'agents', 'board.json')   // written by serve-prod's agent runner
const LB_STATS_FILE    = join(__dirname, 'leaderboard-stats.json')

// Admin/dev PIN for leaderboard management (replace list, remove entries, dev mode).
// Read from ~/.hliq/lb_pin FIRST (durable across deploys/reboots, editable without
// touching the pm2 env), falling back to the LB_PIN env var. Fails closed: with no
// PIN configured, nobody can manage the board.
function _readLbPin() {
  try { return readFileSync(join(homedir(), '.hliq', 'lb_pin'), 'utf8').trim() } catch { return '' }
}
const LB_PIN     = _readLbPin() || process.env.LB_PIN || ''
const LB_MAX     = 500                 // hard cap on auto-joined accounts
// Minimum equity to auto-join. `> 0` is not enough: plenty of addresses (e.g.
// 0x…0001) hold a few cents of dust and would otherwise land on the board.
const LB_MIN_EQUITY = 10
const HL_INFO    = 'https://api.hyperliquid.xyz/info'
const LB_GENESIS = 1667260800000

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-lb-pin, Authorization',
}

// Operator super-user bypass: `Authorization: Bearer <ADMIN_TOKEN>` acts on any account.
// Ensures the server owner can never be locked out by the auth layer below.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''

const SCRIPTS = {
  insolvent: 'strategies/manager.js',
  dca:       'strategies/dca.js',
  grid:      'strategies/grid.js',
  ocgrid:    'strategies/ocgrid.js',
  twap:      'strategies/twap.js',
  trend:     'strategies/trend.js',
  accumulator: 'strategies/accumulator.js',
  volbreak:  'strategies/volbreak.js',
  copytrade: 'strategies/copytrade.js',
  // A /portfolios basket run live with one allocation strategy; instance = the portfolio's id.
  portfolio: 'strategies/portfolio.js',
  // Per-position risk guards (share one script; mode comes from --mode in args)
  // A trailing stop watches ONE position: HL has no trailing-stop order type, so something
  // has to remember the high-water mark and move a resting stop up behind it.
  trailstop: 'strategies/trailstop.js',
  liqguard:  'strategies/guardian.js',
  levbrake:  'strategies/guardian.js',
  // One rung of the Grid Ladder (src/gridladder.js); instance = "L<n>", state in data/gridladder.db.
  gridladder: 'strategies/gridladder.js',
}

// ─── RUNTIME STATE ────────────────────────────────────────────────────────────
// Keyed by "type:address:instance" — an address can run the SAME bot type on
// multiple tokens at once (instance = coin, e.g. grid:0xabc:HYPE + grid:0xabc:NEAR)
const procs  = {}   // "type:addr:inst" → { proc, buffer: string[], address, instance }
const subs   = {}   // "type:addr:inst" → Set<ServerResponse>  (SSE subscribers)

function procKey(type, addr, inst = '') {
  return `${type}:${(addr || '').toLowerCase()}:${(inst || '').toUpperCase()}`
}

// ─── FS HELPERS ───────────────────────────────────────────────────────────────
function stratDir(type, addr) {
  const d = join(LOGS_DIR, type, addr.toLowerCase())
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

function logPath(type, addr, inst = '') {
  const day = new Date().toISOString().slice(0, 10)
  return join(stratDir(type, addr), `${inst ? inst.toUpperCase() + '-' : ''}${day}.log`)
}

function winsPath(type, addr) {
  return join(stratDir(type, addr), 'wins.jsonl')
}

// ─── KEY STORE + ENCRYPTED BOT REGISTRY ──────────────────────────────────────
// Agent keys are encrypted (AES-256-GCM) with a server-held master key and the
// running-bot registry is persisted, so a restart/reboot auto-resumes every bot
// with no user interaction. The master key lives OUTSIDE the repo dir so it isn't
// swept into a git/repo backup. Tradeoff is convenience-grade (master key sits on
// the same box); the backstop is that agent keys can trade but cannot withdraw.
const MASTER_KEY_FILE = join(homedir(), '.hliq', 'master.key')
const REGISTRY_FILE   = join(__dirname, '.bots.enc.json')

function loadMasterKey() {
  try {
    if (existsSync(MASTER_KEY_FILE)) return Buffer.from(readFileSync(MASTER_KEY_FILE, 'utf8').trim(), 'hex')
  } catch (_) {}
  const key = randomBytes(32)
  try {
    mkdirSync(dirname(MASTER_KEY_FILE), { recursive: true })
    writeFileSync(MASTER_KEY_FILE, key.toString('hex'), { mode: 0o600 })
    chmodSync(MASTER_KEY_FILE, 0o600)
  } catch (e) { console.error('Could not persist master key:', e.message) }
  return key
}
const MASTER_KEY = loadMasterKey()

function encryptKey(plain) {
  const iv  = randomBytes(12)
  const c   = createCipheriv('aes-256-gcm', MASTER_KEY, iv)
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64')
}
function decryptKey(blob) {
  const buf = Buffer.from(blob, 'base64')
  const iv  = buf.subarray(0, 12), tag = buf.subarray(12, 28), enc = buf.subarray(28)
  const d   = createDecipheriv('aes-256-gcm', MASTER_KEY, iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8')
}

// Registry: { "type:addr:inst": { type, address, instance, extraArgs, key(enc) } }
function loadRegistry() {
  try { return existsSync(REGISTRY_FILE) ? JSON.parse(readFileSync(REGISTRY_FILE, 'utf8')) : {} }
  catch { return {} }
}
function saveRegistry(reg) {
  try { writeFileSync(REGISTRY_FILE, JSON.stringify(reg), { mode: 0o600 }) } catch (_) {}
}
function persistBot(type, address, instance, extraArgs, agentKey) {
  const reg = loadRegistry()
  reg[procKey(type, address, instance)] = { type, address, instance, extraArgs, key: encryptKey(agentKey) }
  saveRegistry(reg)
}
function unpersistBot(type, address, instance) {
  const reg = loadRegistry()
  delete reg[procKey(type, address, instance)]
  saveRegistry(reg)
}

// ─── AUTH ───────────────────────────────────────────────────────────────────────
// The bot-control API takes an `address` and acts on that account's bots. Unauthenticated,
// anyone could stop another user's bots or read their strategy logs. Model: the client
// proves possession of the account's AGENT KEY (the same credential it trades with) by
// signing a short-lived server nonce; the server binds each bot to the agent address that
// started it (`botOwner`) and gates mutations + log reads to that owner. Boolean run-state
// (/api/status) stays open so the dashboard's bot badges work for any viewer.
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000   // 12h session
const NONCE_TTL_MS = 5 * 60 * 1000
// Token-signing secret derived from the master key (already persisted outside the repo),
// so tokens survive restarts without a second key file.
const AUTH_SECRET  = createHmac('sha256', MASTER_KEY).update('insolvent-auth-token-v1').digest()

const nonces = new Map()   // nonce -> expiry
function issueNonce() { const n = randomBytes(16).toString('hex'); nonces.set(n, Date.now() + NONCE_TTL_MS); return n }
function consumeNonce(n) { const e = nonces.get(n); if (e == null) return false; nonces.delete(n); return e > Date.now() }
setInterval(() => { const now = Date.now(); for (const [n, e] of nonces) if (e < now) nonces.delete(n) }, 60_000).unref()

const authMsg = (address, nonce) =>
  `Insolvent Trade — bot control login\nAccount: ${String(address).toLowerCase()}\nNonce: ${nonce}`

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
function signToken(payload) {
  const p   = b64url(JSON.stringify(payload))
  const sig = b64url(createHmac('sha256', AUTH_SECRET).update(p).digest())
  return `${p}.${sig}`
}
function verifyToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null
  const [p, sig] = token.split('.')
  const expect   = b64url(createHmac('sha256', AUTH_SECRET).update(p).digest())
  const a = Buffer.from(sig), b = Buffer.from(expect)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  let payload
  try { payload = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()) } catch { return null }
  if (!payload || (payload.e ?? 0) < Date.now()) return null
  return payload   // { s: signer(lower), e: exp }
}

function agentAddrFromKey(key) { try { return new ethers.Wallet(key).address.toLowerCase() } catch { return null } }

// master address (lower) -> agent address (lower) that controls its bots.
const botOwner = new Map()
function claimOwner(address, agentKey) {
  const a = agentAddrFromKey(agentKey)
  if (address && a) botOwner.set(String(address).toLowerCase(), a)
}

// { signer, admin } or null. `explicitToken` supports EventSource (SSE), which can't
// send an Authorization header, so the token arrives as a ?token= query param instead.
/**
 * Who is asking, for the per-IP rate limits (chat, bug reports, submissions, telemetry...).
 *
 * nginx sets X-Real-IP to the real client address and overwrites whatever a client sent; this
 * server is reachable only through nginx (it listens on loopback). The old code read the FIRST
 * entry of X-Forwarded-For — which nginx passes through from the client untouched — so anyone
 * could put a new made-up address on every request and walk past every limit, and everyone who
 * did not send one shared nginx's own address, 127.0.0.1, as a single bucket.
 */
function clientIp(req) {
  return String(req.headers['x-real-ip'] || req.socket.remoteAddress || '?').trim()
}

function getAuth(req, explicitToken) {
  let tok = explicitToken
  if (!tok) { const m = /^Bearer\s+(.+)$/i.exec(req.headers['authorization'] || ''); if (m) tok = m[1].trim() }
  if (!tok) return null
  if (ADMIN_TOKEN && tok === ADMIN_TOKEN) return { signer: null, admin: true }
  const p = verifyToken(tok)
  return p ? { signer: p.s, admin: false } : null
}

// Hyperliquid is the authority on who may sign for a wallet — ask it.
//
// botOwner is in-memory and first-write-wins, so a claim made by a key that is no longer
// the account's agent (rotated since, or persisted from before a restart) locked the real
// owner out of their own bots with "account controlled by another key". Every route that
// could fix it is itself gated, so the only escape was restarting hliq-strat. An agent key
// is rotatable by design, so binding ownership to one agent address forever was wrong.
//
// If the caller's agent address is CURRENTLY approved for that master wallet on HL, it
// genuinely controls the account and may take the claim over. This only ever widens access
// to a key HL itself vouches for — an unapproved key still gets nothing.
const _agentOkCache = new Map()   // `${master}|${agent}` -> { ok, exp }
async function agentApprovedFor(address, agentAddr) {
  const master = String(address ?? '').toLowerCase()
  const agent  = String(agentAddr ?? '').toLowerCase()
  if (!/^0x[0-9a-f]{40}$/.test(master) || !/^0x[0-9a-f]{40}$/.test(agent)) return false
  const ck = `${master}|${agent}`
  const hit = _agentOkCache.get(ck)
  if (hit && hit.exp > Date.now()) return hit.ok
  let ok = false
  try {
    const r = await fetch(HL_INFO, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'extraAgents', user: master }),
      signal: AbortSignal.timeout(5000),
    })
    if (r.ok) {
      const list = await r.json()
      const now  = Date.now()
      ok = Array.isArray(list) && list.some(a =>
        String(a?.address ?? '').toLowerCase() === agent &&
        (!a?.validUntil || Number(a.validUntil) > now))
    }
  } catch { ok = false }
  // Cache a positive far longer than a negative: a rejection may just be a network blip,
  // and caching that would keep the real owner locked out for the whole window.
  _agentOkCache.set(ck, { ok, exp: Date.now() + (ok ? 300_000 : 15_000) })
  return ok
}

// Gate an operation on `address`'s bots. On failure, writes the response and returns false.
/**
 * The operator PIN is short, and every operator route took it with no limit on guesses: a
 * scripted scan on 2026-11-12 tried thirty in a row. Wrong guesses are now counted per IP and
 * across the whole server — someone rotating addresses still hits the second — over a sliding
 * hour, and past either limit every request carrying a PIN is refused before it is compared.
 * Requests relayed by serve-prod (portfolio publishing) arrive from 127.0.0.1 and share one
 * bucket; the global count covers them. The cost of an attack is that the operator's own PIN
 * is refused for up to an hour too. That is the right way round.
 */
const PIN_WINDOW_MS = 60 * 60 * 1000, PIN_IP_MAX = 5, PIN_GLOBAL_MAX = 20
const _pinFails = new Map()   // ip -> [timestamps]
let _pinFailsAll = []
function pinMatches(p) {
  const a = Buffer.from(String(p)), b = Buffer.from(String(LB_PIN))
  return a.length === b.length && timingSafeEqual(a, b)
}
function pinLocked(ip, now = Date.now()) {
  _pinFailsAll = _pinFailsAll.filter(t => now - t < PIN_WINDOW_MS)
  const mine = (_pinFails.get(ip) ?? []).filter(t => now - t < PIN_WINDOW_MS)
  if (mine.length) _pinFails.set(ip, mine); else _pinFails.delete(ip)
  return mine.length >= PIN_IP_MAX || _pinFailsAll.length >= PIN_GLOBAL_MAX
}
function pinFailed(ip, now = Date.now()) {
  _pinFails.set(ip, [...(_pinFails.get(ip) ?? []), now])
  _pinFailsAll.push(now)
  console.warn(`[security] wrong PIN from ${ip} (${_pinFails.get(ip).length} from it, ${_pinFailsAll.length} in all this hour)`)
}

async function requireOwner(req, res, address, explicitToken) {
  const auth = getAuth(req, explicitToken)
  if (!auth) { json(res, 401, { error: 'authentication required' }); return false }
  if (auth.admin) return true
  const owner = botOwner.get(String(address).toLowerCase())
  if (owner && owner === auth.signer) return true
  if (await agentApprovedFor(address, auth.signer)) {
    botOwner.set(String(address).toLowerCase(), auth.signer)   // HL vouches for it — re-claim
    return true
  }
  json(res, 403, { error: owner ? 'not authorized for this account' : 'no bots claimed for this account' })
  return false
}

let shuttingDown = false

// ─── GRID LADDER (panel reads) ────────────────────────────────────────────────
// node:sqlite is loaded on first use, so a server that never runs a ladder never opens it.
let _gridStore = null
const gridStoreMod = () => (_gridStore ??= import('./strategies/_gridstore.js'))
let _gridDb = null
const gridDb = async () => (_gridDb ??= (await gridStoreMod()).sqliteStore())
function parseArgsList(list) {
  const out = {}
  for (let i = 0; i < (list ?? []).length; i++) if (String(list[i]).startsWith('--')) out[list[i].slice(2)] = list[i + 1] && !String(list[i + 1]).startsWith('--') ? list[++i] : true
  return out
}
async function gridLadderBots(master) {
  const { botStats } = await import('./src/gridladder.js')
  const s = await gridDb()
  const out = []
  for (const r of s.all()) {
    const st = r.state, live = st.live ?? {}
    if (String(live.master ?? '') !== master) continue
    const inst = 'L' + st.bot
    const p = procs[procKey('gridladder', master, inst)]
    out.push({
      key: r.key, bot: st.bot, instance: inst, network: live.network, trade: live.trade, vault: live.vault || '',
      running: !!p, paused: !!p?.paused, lastError: p?.lastError ?? '', updated: r.updated,
      cfg: st.cfg, prices: st.prices, waiting: !!st.waiting, stopped: !!st.stopped, killed: !!st.killed, drift: st.drift ?? null,
      pairs: (st.pairs ?? []).map(q => ({ i: q.i, phase: q.phase, sz: q.sz, px: q.px, placed: !!q.placed, filled: q.filled, sold: q.sold, cycle: q.cycle })),
      lifetime: st.lifetime ?? null, closePnl: st.closePnl ?? 0, live,
      stats: botStats(st, { mid: live.mid || 0, funding: live.funding || 0, accountValue: live.accountValue ?? null, openBuyNotional: live.openBuyNotional || 0 }),
      events: s.events(r.key, 25), cycles: s.cycles(r.key, 25),
    })
  }
  return out.sort((a, b) => a.bot - b.bot)
}

// ─── WIN DETECTION ────────────────────────────────────────────────────────────
const WIN_RE = /^\[(.+?)\] \[WIN\s*\] (.+)$/

function recordWin(type, addr, line) {
  const m = WIN_RE.exec(line)
  if (!m) return
  const entry = JSON.stringify({ ts: m[1], type, msg: m[2] }) + '\n'
  try { appendFileSync(winsPath(type, addr), entry) } catch (_) {}
}

// ─── LINE HANDLER (stdout/stderr) ─────────────────────────────────────────────
function handleLine(type, addr, line, inst = '') {
  try { appendFileSync(logPath(type, addr, inst), line + '\n') } catch (_) {}
  recordWin(type, addr, line)

  const key = procKey(type, addr, inst)
  const p = procs[key]
  if (p) {
    p.buffer.push(line)
    if (p.buffer.length > 500) p.buffer.shift()
  }

  const msg = `data: ${JSON.stringify({ line })}\n\n`
  for (const res of (subs[key] ?? [])) {
    try { res.write(msg) } catch (_) {}
  }
}

// ─── PROCESS MANAGEMENT ───────────────────────────────────────────────────────
// Paper portfolio bots (/api/paper/*): how many one owner, and the box, may run at once.
const PAPER_BOTS_PER_OWNER = 6
// The bots that run on paper: the same scripts as live, through strategies/_paperpreload.js.
const PAPER_TYPES = new Set(['portfolio', 'grid', 'dca', 'trend', 'volbreak', 'copytrade', 'trailstop', 'liqguard', 'levbrake', 'twap', 'accumulator'])
// A paper bot is node --import the preload, so the paper exchange is in front of its SDK
// before its first line runs. Read from its own arguments, so a resume or restart — which
// re-sends them — starts it the same way.
// Every child also gets _orphanguard.js, which stops a bot whose parent has gone. Applied here
// rather than in each strategy so a new one cannot be added without it.
const nodeArgs = (args) => ['--import', './strategies/_orphanguard.js',
  ...((args ?? []).includes('--paper') ? ['--import', './strategies/_paperpreload.js'] : [])]
const PAPER_BOTS_MAX = 40

/** A strategy run with --plan: what it WOULD do, from its own arithmetic. → its __PLAN__ answer. */
function runPlan(type, script, args, envKey) {
return new Promise((resolve) => {
    const proc = spawn('node', [...nodeArgs(args), script, ...args, '--plan'], { cwd: __dirname, env: { ...process.env, AGENT_KEY: envKey, HLIQ_BOT: type } })
    let out = '', err = ''
    // A preview is something a person is waiting on, so it gets a short leash — and the
    // process is killed rather than left running if it overruns.
    const t = setTimeout(() => { try { proc.kill('SIGKILL') } catch (_) {} resolve({ ok: false, error: 'preview timed out' }) }, 30_000)
    proc.stdout.on('data', c => { out += c.toString() })
    proc.stderr.on('data', c => { err += c.toString() })
    proc.on('close', () => {
      clearTimeout(t)
      const line = out.split('\n').find(l => l.startsWith('__PLAN__'))
      if (line) { try { return resolve(JSON.parse(line.slice(8))) } catch (_) {} }
      // The bot refuses some configs outright (capital too low, bad range). That refusal
      // IS the preview's answer, so surface its own words rather than a generic failure.
      const said = (out + err).split('\n').filter(l => /\[ERROR|^ERROR/.test(l)).pop()
      resolve({ ok: false, error: (said || 'could not build a preview').replace(/^\[[^\]]+\]\s*\[[^\]]+\]\s*/, '').slice(0, 300) })
    })
    proc.on('error', e => { clearTimeout(t); resolve({ ok: false, error: e.message }) })
  })
}

function startStrategy(type, extraArgs = [], agentKey = '', address = '', instance = '', resume = false) {
  const key = procKey(type, address, instance)
  if (procs[key])    return { ok: false, error: `already running${instance ? ' on ' + instance : ''}` }
  if (!SCRIPTS[type]) return { ok: false, error: 'unknown strategy' }

  const envKey = agentKey || process.env.WALLET_KEY
  if (!envKey) return { ok: false, error: 'Agent key not provided — enter it in the Strategies tab' }

  // All bots accept --address: reads (positions, margin, orders) go to the
  // master wallet while the agent key only signs. Without it, bots querying
  // the agent address see an empty account and misbehave.
  const addressArgs = address ? ['--address', address] : []
  // Guards persist a cumulative-cap counter; on auto-resume (deploy/reboot) tell the
  // bot to restore it instead of resetting. Not added to the persisted args — a fresh
  // user arm has no --resume, which makes the bot start the cap over.
  const resumeArgs = (resume && (type === 'liqguard' || type === 'levbrake' || type === 'accumulator' || type === 'portfolio')) ? ['--resume'] : []
  // Key is passed via env (AGENT_KEY), NOT argv — so it never shows in `ps aux`.
  const argv = [SCRIPTS[type], ...addressArgs, ...extraArgs, ...resumeArgs]
  const proc = spawn('node', [...nodeArgs(extraArgs), ...argv], { cwd: __dirname, env: { ...process.env, AGENT_KEY: envKey, HLIQ_BOT: type } })

  // Keep the spawn inputs so /api/restart can relaunch with the exact same
  // config (incl. agent key, which lives only in memory) without the UI re-sending.
  const entry = { proc, buffer: [], address, instance: (instance || '').toUpperCase(), lastError: '', agentKey: envKey, extraArgs, startedAt: Date.now() }
  procs[key] = entry

  // Persist (encrypted) so a restart/reboot auto-resumes this bot with no prompt.
  persistBot(type, address, instance, extraArgs, envKey)
  // Bind this account to the agent key controlling it, for the auth gate.
  claimOwner(address, envKey)

  let outBuf = ''
  let errBuf = ''

  proc.stdout.on('data', chunk => {
    outBuf += chunk.toString()
    const lines = outBuf.split('\n')
    outBuf = lines.pop()
    for (const l of lines) if (l) {
      if (/\[ERROR/.test(l)) entry.lastError = l
      handleLine(type, address, l, instance)
    }
  })

  proc.stderr.on('data', chunk => {
    errBuf += chunk.toString()
    const lines = errBuf.split('\n')
    errBuf = lines.pop()
    for (const l of lines) if (l) {
      entry.lastError = l
      handleLine(type, address, `[STDERR] ${l}`, instance)
    }
  })

  proc.on('exit', code => {
    const ts  = new Date().toISOString().replace('T', ' ').slice(0, 19)
    handleLine(type, address, `[${ts}] [EXIT    ] Process exited — code ${code ?? '?'}`, instance)
    const ranMs = Date.now() - (entry.startedAt || 0)
    delete procs[key]
    // A bot that exits on its own (boundary stop, crash) should NOT auto-resume.
    // But if hliq-strat is shutting down, keep the record so the next boot revives it.
    //
    // Exception: dying to a 429 within the startup window is not the bot deciding to
    // stop, it is HL's IP budget being exhausted — usually by the resume storm this very
    // restart caused. Unpersisting on that silently deleted grid bots that had been
    // running for days, and nothing ever brought them back. Keep the registry entry and
    // retry with a widening backoff instead. Bounded, so a genuinely broken config still
    // gives up rather than looping forever.
    // Within the startup window we no longer try to CLASSIFY the failure — we just keep the
    // entry and retry. The previous version only spared a 429. On 2026-08-22 Hyperliquid
    // answered 500/502 for a couple of minutes during a resume, every one of 60 bots exited,
    // none matched the 429 pattern, and all 60 were unpersisted — the registry went to `{}`
    // and there was nothing left to resume. Enumerating which upstream errors deserve mercy
    // is the bug: an exit seconds after launch is never the bot deciding to stop, whatever
    // the message says. MAX_RESUME_RETRIES still bounds a genuinely broken config.
    const earlyExit = ranMs < STARTUP_WINDOW_MS
    if (!shuttingDown && earlyExit && (resumeRetries.get(key) ?? 0) < MAX_RESUME_RETRIES) {
      const n     = (resumeRetries.get(key) ?? 0) + 1
      resumeRetries.set(key, n)
      const delay = RESUME_RETRY_BASE_MS * n
      handleLine(type, address, `[${ts}] [RETRY   ] Exited during startup (${entry.lastError || 'code ' + code}) — keeping it registered, retrying in ${Math.round(delay / 1000)}s (attempt ${n}/${MAX_RESUME_RETRIES})`, instance)
      setTimeout(() => {
        if (shuttingDown || procs[key]) return
        try { startStrategy(type, extraArgs, envKey, address, instance, true) }
        catch (e) { console.error(`  ✗ retry failed for ${type}:${instance} — ${e.message}`) }
      }, delay).unref?.()
    } else if (!shuttingDown) {
      unpersistBot(type, address, instance)
      resumeRetries.delete(key)
    }
    const exit = `data: ${JSON.stringify({ exit: code ?? -1 })}\n\n`
    for (const res of (subs[key] ?? [])) {
      try { res.write(exit) } catch (_) {}
    }
  })

  // Resume path skips the early-exit wait so N bots boot in parallel, fast.
  if (resume) return { ok: true }

  // Hold the response briefly — bots validate config (min sizes, balance) right
  // after spawn; an immediate exit should reach the UI, not a silent "started"
  return new Promise(resolve => {
    const onEarlyExit = code => {
      clearTimeout(t)
      const raw = entry.lastError || `process exited immediately (code ${code ?? '?'})`
      resolve({ ok: false, error: raw.replace(/^(\[[^\]]*\]\s*){1,2}/, '').trim() })
    }
    const t = setTimeout(() => {
      proc.removeListener('exit', onEarlyExit)
      resolve({ ok: true })
    }, 3500)
    proc.once('exit', onEarlyExit)
  })
}

function stopStrategy(type, address, instance = '') {
  const key = procKey(type, address, instance)
  const p = procs[key]
  if (!p) return { ok: false, error: 'not running' }
  unpersistBot(type, address, instance)   // explicit stop = don't auto-resume
  p.proc.kill('SIGTERM')
  return { ok: true }
}

// On boot, decrypt the persisted registry and relaunch every bot that was running
// (deploy / pm2 restart / server reboot) — fully automatic, no user interaction.
// Boot used to launch every persisted bot in one tight loop. Each bot's startup is
// request-heavy — a grid alone pulls meta, clearinghouse state and open orders, then
// cancels and places — and HL's 1200 weight/min budget is per IP, shared across all of
// them. With ~68 bots that blew the budget in seconds: two grids that had been running
// for days died to "Fatal: 429 Too Many Requests" moments after resuming, and the
// exit handler then unpersisted them, so they were gone until noticed by hand.
//
// Spacing the launches spreads the same work across several rate-limit windows. Boot
// takes longer, which is fine — a bot that starts a minute late still works, one that
// gets 429'd out of the registry does not.
const RESUME_STAGGER_MS   = 1500
const STARTUP_WINDOW_MS   = 120_000   // "died during startup" cutoff for the 429 retry
const RESUME_RETRY_BASE_MS = 30_000   // 30s, 60s, 90s
const MAX_RESUME_RETRIES  = 3
const resumeRetries = new Map()   // procKey -> consecutive rate-limited startup deaths

async function resumeBots() {
  const reg = loadRegistry()
  const entries = Object.values(reg)
  if (!entries.length) return
  const eta = Math.round((entries.length * RESUME_STAGGER_MS) / 1000)
  console.log(`  Resuming ${entries.length} persisted bot(s), ${RESUME_STAGGER_MS}ms apart (~${eta}s)…`)
  // Claim ownership for ALL of them up front. This is local work, and doing it before
  // the staggered spawns means an owner-gated API call during the boot window is not
  // rejected just because that bot's turn to launch has not come round yet.
  const ready = []
  for (const r of entries) {
    let agentKey
    try { agentKey = decryptKey(r.key) } catch (e) { console.error(`  ✗ decrypt failed for ${r.type}:${r.instance} — ${e.message}`); continue }
    claimOwner(r.address, agentKey)
    ready.push({ r, agentKey })
  }
  for (let i = 0; i < ready.length; i++) {
    if (shuttingDown) { console.log('  … resume aborted (shutting down)'); return }
    const { r, agentKey } = ready[i]
    try {
      startStrategy(r.type, r.extraArgs ?? [], agentKey, r.address ?? '', r.instance ?? '', true)
      console.log(`  ✓ resumed ${r.type}${r.instance ? ':' + r.instance : ''} (${r.address})`)
    } catch (e) { console.error(`  ✗ resume failed for ${r.type}:${r.instance} — ${e.message}`) }
    if (i < ready.length - 1) await new Promise(res => setTimeout(res, RESUME_STAGGER_MS))
  }
  console.log('  Resume complete.')
}

// Shutdown: mark so child 'exit' handlers KEEP the registry (for auto-resume), then STOP the
// children before going.
//
// This used to say "let the children die with the parent", which is only true when the signal
// reaches the whole process group. pm2 signals the parent alone, so every restart left the
// running bots alive and re-parented while `procs` — the only record of them — died with this
// process: still trading, invisible to getStatus, and beyond stopStrategy, which can only kill
// what is in that map. strategies/_orphanguard.js is the other half, for the times no handler
// here gets to run at all (SIGKILL, an OOM kill, a crash).
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    shuttingDown = true
    const live = Object.values(procs)
    if (live.length) console.log(`  Stopping ${live.length} running bot(s) before shutdown…`)
    for (const p of live) { try { p.proc.kill('SIGTERM') } catch (e) { console.error('  ✗ could not stop a bot:', e.message) } }
    setTimeout(() => process.exit(0), 300)
  })
}

/**
 * Bots left over from a parent that did not take them with it, stopped before any are resumed.
 *
 * The guard in strategies/_orphanguard.js stops a bot whose parent has gone, so nothing started
 * from here should ever reach this. It is for the ones that predate the guard, and for a child
 * that somehow started without it. Runs at boot, where `procs` is still empty — so every
 * strategy of THIS deployment that is already running is by definition unsupervised.
 *
 * Matched on the working directory, read from /proc, not on the command line: strategies are
 * spawned with a relative script path, so a second checkout of this app on the same box would
 * otherwise look identical. Two servers sharing one directory would still collide, but that is
 * one deployment running twice, which is its own problem.
 *
 * Linux only, and silently nothing anywhere else — this is a safety net, not a dependency.
 */
function sweepOrphanBots() {
  let pids
  try { pids = readdirSync('/proc').filter(x => /^[0-9]+$/.test(x)) } catch { return 0 }
  let killed = 0
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue
    let cwd, parts
    try { cwd = readlinkSync(`/proc/${pid}/cwd`) } catch { continue }       // gone, or not ours to read
    if (cwd !== __dirname) continue
    try { parts = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) } catch { continue }
    // A strategy of ours, and not this server: the script argument is what tells them apart.
    if (!parts.some(a => /^(\.\/)?strategies\/[A-Za-z0-9_]+\.js$/.test(a))) continue
    if (parts.includes('--plan')) continue                                  // a preview, it exits on its own
    try {
      process.kill(Number(pid), 'SIGTERM')
      killed++
      console.log(`  ✓ stopped orphaned bot pid ${pid}: ${parts.slice(1).join(' ').slice(0, 120)}`)
    } catch (e) { console.error(`  ✗ could not stop orphaned pid ${pid} — ${e.message}`) }
  }
  if (killed) console.log(`  ${killed} orphaned bot(s) stopped. Any that should be running are resumed below.`)
  return killed
}

// Drop --lower/--upper (and their values) from grid args so a restart re-derives the
// AUTO range (position-anchored) instead of pinning to the bounds it last ran with.
function stripGridBounds(type, args = []) {
  if (type !== 'grid') return args
  const out = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--lower' || args[i] === '--upper') { i++; continue }
    out.push(args[i])
  }
  return out
}

// Restart: kill the running process, wait for it to exit, then relaunch. Grid bounds
// are stripped so the restart always re-derives the auto range.
async function restartStrategy(type, address, instance = '') {
  const key = procKey(type, address, instance)
  const p = procs[key]
  if (!p) return { ok: false, error: 'not running' }
  const { agentKey } = p
  const extraArgs = stripGridBounds(type, p.extraArgs)
  await new Promise(resolve => {
    let done = false
    const fin = () => { if (!done) { done = true; resolve() } }
    p.proc.once('exit', fin)
    p.proc.kill('SIGTERM')
    setTimeout(fin, 6000)   // fallback if exit never fires
  })
  delete procs[key]         // ensure the slot is free before relaunch
  return await startStrategy(type, extraArgs, agentKey, address, instance)
}

// Pause/Resume: keep the process (and its in-memory key) alive — just signal the
// bot to cancel its orders and idle (SIGUSR1) or re-arm (SIGUSR2). No key loss.
function pauseStrategy(type, address, instance = '') {
  const p = procs[procKey(type, address, instance)]
  if (!p) return { ok: false, error: 'not running' }
  if (p.paused) return { ok: true }
  try { p.proc.kill('SIGUSR1'); p.paused = true; return { ok: true } } catch (e) { return { ok: false, error: e.message } }
}
function resumeStrategy(type, address, instance = '') {
  const p = procs[procKey(type, address, instance)]
  if (!p) return { ok: false, error: 'not running' }
  if (!p.paused) return { ok: true }
  try { p.proc.kill('SIGUSR2'); p.paused = false; return { ok: true } } catch (e) { return { ok: false, error: e.message } }
}

// Guardian persists cumulative cap state (totalAdded / fires) to .guardian-state.json,
// keyed `mode:addr:COIN`. Read it so the UI's Projected Plan can show the REAL remaining
// budget on an armed guard instead of a fresh-from-zero ladder.
const GUARDIAN_STATE_FILE = join(__dirname, '.guardian-state.json')
function readGuardianState() {
  try { return existsSync(GUARDIAN_STATE_FILE) ? JSON.parse(readFileSync(GUARDIAN_STATE_FILE, 'utf8')) : {} }
  catch { return {} }
}

function getStatus(address) {
  // { grid: true } = any instance running (back-compat) +
  // _instances: { 'grid:HYPE': true, 'grid:NEAR': true, 'dca:': true }
  const out = { _instances: {}, _paused: {}, _guards: {}, _configs: {} }
  const addrL = (address || '').toLowerCase()
  const gState = readGuardianState()
  for (const t of Object.keys(SCRIPTS)) out[t] = false
  for (const [key, p] of Object.entries(procs)) {
    const [t, a] = key.split(':')
    if (a !== addrL) continue
    out[t] = true
    out._instances[`${t}:${p.instance || ''}`] = true
    if (p.paused) out._paused[`${t}:${p.instance || ''}`] = true
    // Expose each running instance's launch args so the UI can pre-fill an Edit form and
    // re-launch that ONE instance with a changed config.
    out._configs[`${t}:${p.instance || ''}`] = { type: t, instance: p.instance || '', args: p.extraArgs || [] }
    // Expose guard config + cumulative cap state so the UI can pre-fill the modal and
    // show the true remaining budget when editing an armed guard.
    if (t === 'liqguard' || t === 'levbrake') {
      const st = gState[`${t}:${addrL}:${p.instance || ''}`]
      out._guards[`${t}:${p.instance || ''}`] = {
        type: t, instance: p.instance || '', args: p.extraArgs || [],
        added: parseFloat(st?.totalAdded) || 0, fires: parseInt(st?.fires) || 0,
      }
    }
  }
  // Portfolio bots: each one's ledger — equity, positions, what it last decided — so the page
  // can show how a running portfolio is doing. Keyed "addr:ID" in its state file.
  try {
    const pfFile = join(__dirname, '.portfolio-state.json')
    if (existsSync(pfFile)) {
      const all = JSON.parse(readFileSync(pfFile, 'utf8'))
      for (const [k, v] of Object.entries(all)) {
        const i = k.lastIndexOf(':')
        if (i < 0 || k.slice(0, i).toLowerCase() !== addrL) continue
        out._portfolios = out._portfolios || {}
        out._portfolios[k.slice(i + 1)] = { name: v?.name, strategy: v?.strategy, budget: v?.budget, equity: v?.equity ?? null, units: v?.units ?? {},
          fees: v?.fees ?? 0, trades: v?.trades ?? 0, reason: v?.reason ?? '', startedAt: v?.startedAt, lastRebal: v?.lastRebal ?? null, skipped: v?.skipped ?? [], at: v?.at,
          pid: pfPid(k), public: (() => { const vis = pfVisLoad(); const kl = k.toLowerCase(); if (kl in vis) return !!vis[kl]; const p = Object.entries(procs).find(([pk, pp]) => pk.startsWith('portfolio:') && pk.split(':')[1] === addrL && (pp.instance || '') === k.slice(i + 1)); return p ? visibilityDefault(p[1].extraArgs) : false })() }
      }
    }
  } catch {}
  // Profit Stack (accumulator) live buffer + lifetime, so the UI can show "buffer $X/$Y"
  // instead of the user guessing why no buy fired. Keyed by "addr:ASSET" in its state file.
  try {
    const accFile = join(__dirname, '.accumulator-state.json')
    if (existsSync(accFile)) {
      const all = JSON.parse(readFileSync(accFile, 'utf8'))
      for (const [k, v] of Object.entries(all)) {
        const i = k.lastIndexOf(':')
        if (i < 0) continue
        if (k.slice(0, i).toLowerCase() !== addrL) continue
        out._accum = out._accum || {}
        out._accum[k.slice(i + 1)] = {
          buffer:        parseFloat(v?.toBuyUsd) || 0,
          lifetimeQty:   parseFloat(v?.lifetimeQty) || 0,
          lifetimeSpent: parseFloat(v?.lifetimeSpent) || 0,
          daySkimmed:    parseFloat(v?.daySkimmed) || 0,
        }
      }
    }
  } catch {}
  return out
}

// ─── WIN READERS ──────────────────────────────────────────────────────────────
function readWins(type, addr) {
  const p = winsPath(type, addr)
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8')
    .split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean)
    .reverse()
}

function readAllWins(addr) {
  const out = {}
  for (const t of Object.keys(SCRIPTS)) out[t] = readWins(t, addr)
  return out
}

// ─── LIVE PORTFOLIOS, PUBLICLY (src/pflivepub.js) ─────────────────────────────
// Who may see a running portfolio. Paper runs are public unless their owner hides them;
// real-money runs are private unless their owner shows them — and even then only in percent.
const PF_VIS_FILE = join(__dirname, 'data', 'pf-visibility.json')
function pfVisLoad() { try { return existsSync(PF_VIS_FILE) ? JSON.parse(readFileSync(PF_VIS_FILE, 'utf8')) : {} } catch { return {} } }
function pfVisSet(key, on) {
  const v = pfVisLoad(); v[key.toLowerCase()] = !!on
  try { mkdirSync(join(__dirname, 'data'), { recursive: true }); writeFileSync(PF_VIS_FILE + '.tmp', JSON.stringify(v)); renameSync(PF_VIS_FILE + '.tmp', PF_VIS_FILE) } catch {}
}
const pfPid = (key) => createHash('sha256').update('pf:' + key.toLowerCase()).digest('hex').slice(0, 16)
// A run's log since it began: every day-file for that portfolio id, oldest first, from the
// day it started. Cached on the files' sizes, since this is read for every visitor.
const _pfLogCache = new Map()
function pfLogText(addr, inst, since) {
  const d = join(LOGS_DIR, 'portfolio', addr.toLowerCase())
  if (!existsSync(d)) return ''
  const from = new Date(Math.max(0, (since || 0) - 86_400_000)).toISOString().slice(0, 10)
  const files = readdirSync(d).filter(f => f.startsWith(inst + '-') && f.endsWith('.log') && f.slice(inst.length + 1, inst.length + 11) >= from).sort()
  const sig = files.map(f => { try { return f + ':' + statSync(join(d, f)).size } catch { return f } }).join('|')
  const key = addr + ':' + inst
  const hit = _pfLogCache.get(key)
  if (hit && hit.sig === sig) return hit.text
  const text = files.map(f => { try { return readFileSync(join(d, f), 'utf8') } catch { return '' } }).join('\n')
  _pfLogCache.set(key, { sig, text })
  return text
}
// Prices for the holdings: the main dex and spot in one call, plus each HIP-3 dex a run holds
// ("xyz:CRCL" is priced by dex "xyz", not by the main allMids). A minute's cache per dex.
const _pfPx = new Map()
async function pfMids(dexes = []) {
  const out = {}
  for (const d of ['', ...new Set(dexes)]) {
    const hit = _pfPx.get(d)
    if (hit && Date.now() - hit.at < 60_000) { Object.assign(out, hit.px); continue }
    try { const px = await hlInfo(d ? { type: 'allMids', dex: d } : { type: 'allMids' }); _pfPx.set(d, { at: Date.now(), px }); Object.assign(out, px) }
    catch { _pfPx.set(d, { at: Date.now(), px: hit?.px ?? {} }); Object.assign(out, hit?.px ?? {}) }
  }
  return out
}
const pfDexes = (runs) => runs.flatMap(r => Object.keys(r.state?.units ?? {}).filter(c => c.includes(':')).map(c => c.split(':')[0]))
// Every running portfolio bot: { key, addr, inst, args, paused, state, pid, isPublic }.
function pfRuns() {
  let states = {}
  try { const f = join(__dirname, '.portfolio-state.json'); if (existsSync(f)) states = JSON.parse(readFileSync(f, 'utf8')) } catch {}
  const vis = pfVisLoad()
  const out = []
  for (const [k, p] of Object.entries(procs)) {
    const [t, a] = k.split(':')
    if (t !== 'portfolio') continue
    const inst = p.instance || ''
    const key = (a + ':' + inst).toLowerCase()
    const state = Object.entries(states).find(([sk]) => sk.toLowerCase() === key)?.[1] ?? null
    if (!state) continue
    const isPublic = key in vis ? !!vis[key] : visibilityDefault(p.extraArgs)
    out.push({ key, addr: a, inst, args: p.extraArgs ?? [], paused: !!p.paused, state, pid: pfPid(key), isPublic })
  }
  return out
}

// ─── LOG FILE LIST ────────────────────────────────────────────────────────────
function logFiles(type, addr) {
  const d = join(LOGS_DIR, type, addr.toLowerCase())
  if (!existsSync(d)) return []
  return readdirSync(d)
    .filter(f => f.endsWith('.log'))
    .sort().reverse()
}

function readLogFile(type, addr, filename) {
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) return null
  const p = join(LOGS_DIR, type, addr.toLowerCase(), filename)
  if (!existsSync(p)) return null
  return readFileSync(p, 'utf8')
}

// ─── HTTP HELPERS ─────────────────────────────────────────────────────────────
function body(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end',  () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) } })
    req.on('error', reject)
  })
}

function json(res, status, data) {
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' })
  res.end(JSON.stringify(data))
}

// ─── LEADERBOARD ──────────────────────────────────────────────────────────────
// The board used to be computed in every visitor's browser: ~7 Hyperliquid calls
// per address, serially. That is fine for a hand-curated list and hopeless once
// accounts auto-join. So the server now fetches once, caches, and hands browsers
// one pre-computed JSON.

const sleep = ms => new Promise(r => setTimeout(r, ms))
const isAddr = a => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a)

// Cache for the proxied real liquidation-heatmap feed (HyperPerps). Their endpoint has
// no CORS header, so the browser can't call it directly — we proxy + cache here.
const _heatmapCache = {}

// This server's own reads of Hyperliquid, metered like the browser's (src/hlbudget.js).
//
// They were not metered at all. The leaderboard refresh, the subscription poll and the combined
// snapshot each fired as fast as they could, and the error log was 3,021 lines of HL 429 out of
// 3,758 ([lb] 1,195, [subs] 959, [combined] 867). The visible cost: the combined snapshot could
// not complete a round, so every device was served one ten hours old and All Accounts withheld
// Net PnL all day ("net pnl is for some reason not loading"). The invisible one is worse: this IP
// is also where the trading bots place their orders, and the limit is per IP.
//
// So reads claim weight before they go and wait for the bucket to refill, keeping a large
// RESERVE untouched for the bots' orders and cancels, which this model cannot see. A 429 drains
// the model and halves what it assumes is ours for a while, exactly as in the browser. Waits are
// capped so a request answering a person never hangs; past the cap it goes and is counted.
const _srvBudget = createBudget({ startLevel: HL_BUDGET / 2, reserve: 500 })
const SRV_HL_MAX_WAIT_MS = 20_000
async function hlInfo(payload) {
  const w = hlWeightOf(payload?.type)
  const ms = Math.min(_srvBudget.waitFor(w), SRV_HL_MAX_WAIT_MS)
  _srvBudget.spend(w)
  if (ms > 0) await sleep(ms)
  const r = await fetch(HL_INFO, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (r.status === 429) { _srvBudget.drain(); throw Object.assign(new Error('HL 429'), { rateLimited: true }) }
  if (!r.ok) throw new Error('HL ' + r.status)
  return r.json()
}

// ─── EXCHANGE VOLUME HISTORY (for the Pulse fee chart) ────────────────────────
//
// Hyperliquid publishes no historical exchange volume — metaAndAssetCtxs gives the
// trailing 24h and nothing before it. Fees are volume times a rate, so a fee chart needs
// a volume series that does not exist.
//
// Reconstructing one from candles was the obvious shortcut and it is wrong: it would mean
// summing a handful of top markets and scaling them by TODAY's share of total volume,
// and Hyperliquid's coin mix a year ago was nothing like today's. That distorts exactly
// the part of the chart people would read most.
//
// So the server records it instead. One reading an hour, kept here rather than in each
// browser, which means every user shares one series and the client costs one cheap call.
// The history starts the day this shipped and fills in from there; the endpoint reports
// `since` so the UI can say so instead of implying it goes back further.
const VOL_FILE   = join(__dirname, 'pulse-volume.json')
const VOL_POLL_MS = 60 * 60 * 1000
const VOL_MAX    = 2000

function volRead() {
  try { const j = JSON.parse(readFileSync(VOL_FILE, 'utf8')); return Array.isArray(j) ? j : [] }
  catch { return [] }
}

/**
 * Hourly detail is only interesting while it is recent. Past two weeks one point per day
 * is the same chart at a fraction of the size, and it keeps the file bounded without
 * throwing away the long history the 1y and all-time views are for.
 */
function volCompact(points) {
  const cutoff = Date.now() - 14 * 24 * 3600e3
  const out = [], seenDay = new Set()
  for (const pt of points) {
    if (pt[0] >= cutoff) { out.push(pt); continue }
    const day = Math.floor(pt[0] / 86400e3)
    if (seenDay.has(day)) continue
    seenDay.add(day)
    out.push(pt)
  }
  return out.slice(-VOL_MAX)
}

async function volPoll() {
  try {
    const [perp, spot] = await Promise.all([
      hlInfo({ type: 'metaAndAssetCtxs' }),
      hlInfo({ type: 'spotMetaAndAssetCtxs' }).catch(() => null),
    ])
    const sum = (ctxs) => (ctxs ?? []).reduce((a, c) => {
      const v = parseFloat(c?.dayNtlVlm ?? 0)
      return a + (Number.isFinite(v) ? v : 0)
    }, 0)
    const perpVol = sum(perp?.[1])
    const spotVol = sum(spot?.[1])
    if (!(perpVol > 0)) return   // a bad read must not land as a zero and dent the chart

    // Builder (HIP-3) dexes too. The Pulse headline counts them - $2.26B of daily volume
    // and $3.67B of open interest against the main dex's $7.41B / $9.38B - so a chart that
    // measured only the main dex would sit under a headline it no longer matched. Ten
    // extra calls an hour.
    let hip3Vol = 0, hip3Oi = 0
    try {
      const names = (await hlInfo({ type: 'perpDexs' }) ?? []).map(d => d?.name).filter(Boolean)
      for (const dex of names) {
        const pair = await hlInfo({ type: 'metaAndAssetCtxs', dex }).catch(() => null)
        for (const c of (pair?.[1] ?? [])) {
          const v = parseFloat(c?.dayNtlVlm ?? 0)
          const o = parseFloat(c?.openInterest ?? 0) * parseFloat(c?.markPx ?? 0)
          if (Number.isFinite(v)) hip3Vol += v
          if (Number.isFinite(o)) hip3Oi  += o
        }
      }
    } catch (e) { if (e.rateLimited) throw e }

    // Open interest is published per coin in BASE units, so it needs the mark price to be
    // comparable — the same conversion computeEcosystem does for the live figure. Recorded
    // here because Hyperliquid has no historical OI endpoint either.
    const ois = (perp?.[1] ?? []).map(c => {
      const o = parseFloat(c?.openInterest ?? 0) * parseFloat(c?.markPx ?? 0)
      return Number.isFinite(o) ? o : 0
    })
    const oi = ois.reduce((a, v) => a + v, 0)
    // How top-heavy the exchange is: the share of OI held by the three largest markets.
    const top3 = ois.slice().sort((a, b) => b - a).slice(0, 3).reduce((a, v) => a + v, 0)
    const top3Pct = oi > 0 ? (top3 / oi) * 100 : 0

    const points = volRead()
    const last = points[points.length - 1]
    // dayNtlVlm is a TRAILING 24h figure, so consecutive readings overlap. That is the
    // right thing to chart — "fees earned in the 24h up to this moment" — but it means a
    // duplicate timestamp would draw a flat step, so a reading inside the same hour
    // replaces the previous one rather than appending.
    const hour = Math.floor(Date.now() / VOL_POLL_MS)
    if (last && Math.floor(last[0] / VOL_POLL_MS) === hour) points.pop()
    // Appended, not restructured: rows recorded before this shipped are 3 long and stay
    // valid — they simply carry no OI, and the OI chart skips them rather than reading a
    // zero as a real reading.
    // Appended again rather than restructured: readings taken before builder dexes were
    // counted stay valid at their own length, and the series simply steps once where the
    // basis widened. Backfilling is impossible - Hyperliquid publishes no history for any
    // of this (see the note above the file constants).
    points.push([Date.now(), Math.round(perpVol), Math.round(spotVol), Math.round(oi), +top3Pct.toFixed(2),
                 Math.round(hip3Vol), Math.round(hip3Oi)])
    writeFileSync(VOL_FILE, JSON.stringify(volCompact(points)))
  } catch (e) {
    if (!e.rateLimited) console.warn('[vol]', e.message)
  }
}

function lbReadList() {
  if (!existsSync(LEADERBOARD_FILE)) return []
  try {
    const raw = JSON.parse(readFileSync(LEADERBOARD_FILE, 'utf8'))
    // legacy files stored bare strings
    return raw.map(x => (typeof x === 'string' ? { addr: x, label: '' } : x)).filter(e => isAddr(e.addr))
  } catch { return [] }
}
function lbWriteList(list) { writeFileSync(LEADERBOARD_FILE, JSON.stringify(list)) }

// There is no "removed" list any more. It blocked automatic joins for any address that had
// ever been taken off the board, and every wallet a user holds a key for now joins on its own
// — so one of the owner's own bot wallets sat off the board with nothing saying why. Hiding
// (leaderboard-hidden.json) does the job instead: an owner who leaves is hidden, which
// automatic joining cannot undo, and a dev removal simply deletes the row.
// The old file is deleted once at startup so nothing stale is left lying next to the live one.
try { unlinkSync(join(__dirname, 'leaderboard-removed.json')) } catch {}

// ─── PAPER LEADERBOARD ────────────────────────────────────────────────────────
// Deliberately SEPARATE from the real board. Real entries are computed server-side
// from Hyperliquid, so they cannot be faked; paper entries are simulated on the
// user's device and SUBMITTED by the client, so the server has no way to verify
// them. Keeping the two files apart is what stops unverifiable numbers from
// contaminating a ranking that is otherwise trustworthy.
//
// Identity is a chosen name (no wallet). To stop one person overwriting another's
// entry, the first submit mints a secret that the client stores; later updates to
// that name must present it. That is anti-griefing, NOT proof of honesty — a
// determined user can still submit invented figures, which is why the board is
// labelled self-reported in the UI.
// HIDDEN is deliberately NOT the same as REMOVED. Removed drops the account from the
// tracked list entirely and blocks silent re-entry. Hidden keeps it tracked and keeps its
// stats fresh, but withholds it from the public board — for curating what the leaderboard
// shows without losing the account or its history. Only a PIN-holder can see or set it.
const LB_HIDDEN_FILE = join(__dirname, 'leaderboard-hidden.json')
function lbReadHidden() {
  if (!existsSync(LB_HIDDEN_FILE)) return []
  try { const a = JSON.parse(readFileSync(LB_HIDDEN_FILE, 'utf8')); return Array.isArray(a) ? a.map(x => String(x).toLowerCase()) : [] }
  catch { return [] }
}
function lbWriteHidden(list) { writeFileSync(LB_HIDDEN_FILE, JSON.stringify([...new Set(list.map(x => String(x).toLowerCase()))])) }
/** What an owner signs to show or hide their own row. The client builds the same string. */
function lbVisibilityMessage(addr, hidden, ts) {
  return `Insolvent Trade — ${hidden ? 'hide from' : 'show on'} leaderboard\naddress: ${String(addr).toLowerCase()}\nts: ${ts}`
}
/** What an owner signs to join the board. The client (src/lbjoin.js) builds the same string. */
function lbJoinMessage(addr, ts) {
  return `Insolvent Trade — join leaderboard\naddress: ${String(addr).toLowerCase()}\nts: ${ts}`
}
/**
 * Does this request prove its sender controls `addr`? The three proofs every owner-only
 * write accepts (src/ownerproof.js says why): the operator PIN; an agent-key session that
 * Hyperliquid CURRENTLY lists as approved for `addr`; or `b.signature` over `message(ts)`
 * from `addr` itself, `b.ts` at most ten minutes old. Fails closed.
 * Resolves to null when proven, else { status, body } to send back.
 */
async function ownerProofError(req, b, addr, message) {
  const key = String(addr).toLowerCase()
  const pinHdr = req.headers['x-lb-pin'] ?? ''
  if (pinHdr) return LB_PIN && pinHdr === LB_PIN ? null : { status: 403, body: { error: 'forbidden' } }
  const auth = getAuth(req)
  if (auth && (auth.admin || await agentApprovedFor(key, auth.signer))) return null
  if (!b?.signature) return { status: 401, body: { error: 'sign with that wallet to confirm', needSignature: true } }
  const ts = Number(b.ts ?? 0)
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > PROOF_MAX_AGE_MS)
    return { status: 400, body: { error: 'stale request — try again' } }
  let signer
  try { signer = ethers.verifyMessage(message(ts), String(b.signature)) }
  catch { return { status: 400, body: { error: 'bad signature' } } }
  if (signer.toLowerCase() !== key) return { status: 403, body: { error: 'signature does not match that address' } }
  return null
}
function lbSetHidden(addr, on) {
  const k = String(addr).toLowerCase()
  const cur = lbReadHidden()
  if (on && !cur.includes(k)) lbWriteHidden([...cur, k])
  if (!on && cur.includes(k)) lbWriteHidden(cur.filter(x => x !== k))
}

// ─── COMBINED ACCOUNT VALUE (All Accounts) ────────────────────────────────────
//
// Why this is server-side. The combined view used to rebuild its total on each device from
// that device's OWN cached snapshot+anchor per wallet, so two browsers showing the same
// eight wallets produced different equity — measured at $3,432.46 on desktop against
// $3,417.08 on mobile at the same instant, with "today" $85 apart. Every figure taken
// straight from live clearinghouse data (positions, maintenance margin, free margin, net
// PnL) matched; only the three derived from accountValue disagreed. There was no
// authoritative number to agree ON.
//
// So compute the snapshot ONCE, here, and let every client bridge from the same pair:
//     equity = accountValue + (liveTotalPerp − perpBase)
// accountValue and perpBase are read together for each wallet and returned together, so a
// client never mixes a snapshot from one moment with an anchor from another — the same
// pairing rule the single-account path follows. What remains device-dependent is only the
// live perp delta, which comes from HL and is identical on both within a tick.
const COMBINED_TTL_MS = 60_000
const _combinedCache = new Map()   // key(sorted addrs) -> { at, data }
/**
 * The last snapshot that covered EVERY wallet, kept separately.
 *
 * A partial snapshot is useless to the client — it refuses anything that does not cover the
 * whole set, because a missing wallet would understate the total and read as a loss. But a
 * partial one was still cached here and served for the next minute, so with ten wallets and
 * HL rate-limiting the fan-out, the client refused every snapshot it was offered and went on
 * bridging from whatever anchor it happened to hold. Telemetry has anchors 1.8 HOURS old.
 *
 * That is what makes two devices disagree: the headline is the shared server anchor plus a
 * delta each device measures from its OWN rows since IT adopted that anchor, so the longer an
 * anchor is held, the further apart two devices that adopted at different moments drift.
 *
 * So a complete snapshot is never displaced by a partial one. Serving a slightly old complete
 * snapshot keeps every client re-anchoring on the same number about once a minute; serving a
 * partial one keeps them all anchor-less.
 */
const _combinedComplete = new Map()   // key -> { at, data }
// Three minutes, not ten. Offered in place of a partial answer, a ten-minute-old total was a
// headline that had stopped tracking the market; now that a snapshot finishes a wallet at a
// time, a complete one is rarely more than a minute or two behind.
const COMBINED_COMPLETE_MAX_MS = 3 * 60_000

/**
 * ...and it survives a restart.
 *
 * It lived only in memory, so every deploy that touched server.js threw it away. The next
 * snapshot then had to be computed cold, across every wallet at once — and if HL rate-limited
 * that fan-out there was no complete one left to fall back on, so every All Accounts client
 * refused what it was offered and printed a dash for its equity and Net PnL until a complete
 * one landed. Reported as "the account equity sometimes does not render", right after a deploy
 * whose one-off hold-time backfill was also pulling every board wallet's fill history.
 *
 * The same ten-minute age cap applies to what is read back, so a long outage cannot serve a
 * snapshot that stopped describing the account. Mode 0600: it is account values keyed by
 * address, the same sensitivity as the leaderboard stats beside it.
 */
const COMBINED_COMPLETE_FILE = join(__dirname, 'combined-complete.json')
try {
  const saved = JSON.parse(readFileSync(COMBINED_COMPLETE_FILE, 'utf8'))
  for (const [k, v] of Object.entries(saved ?? {})) {
    if (v && Number(v.at) > 0 && Date.now() - Number(v.at) < COMBINED_COMPLETE_MAX_MS) _combinedComplete.set(k, v)
  }
} catch (_) { /* none yet */ }
let _combinedSaveTimer = null
function combinedCompleteSave() {
  if (_combinedSaveTimer) return
  // Coalesced: ten clients refreshing the same set within a second is one write, not ten.
  _combinedSaveTimer = setTimeout(() => {
    _combinedSaveTimer = null
    const out = {}
    for (const [k, v] of _combinedComplete) if (Date.now() - v.at < COMBINED_COMPLETE_MAX_MS) out[k] = v
    try { writeFileSync(COMBINED_COMPLETE_FILE, JSON.stringify(out), { mode: 0o600 }) } catch (_) {}
  }, 5_000)
}
const _isComplete = (d, addrs) => !!d && (d.missing?.length ?? 0) === 0 && d.wallets === addrs.length

// Value of an HL [ts, "value"] series at an instant, by linear interpolation. Clamped: a
// baseline has nothing to extrapolate from before the first sample.
function _hlSeriesAt(hist, ts) {
  if (!Array.isArray(hist) || !hist.length) return 0
  const v = i => parseFloat(hist[i][1]) || 0
  if (ts <= +hist[0][0]) return v(0)
  if (ts >= +hist[hist.length - 1][0]) return v(hist.length - 1)
  let lo = 0, hi = hist.length - 1
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (+hist[m][0] <= ts) lo = m; else hi = m }
  const t0 = +hist[lo][0], t1 = +hist[hi][0]
  return t1 === t0 ? v(lo) : v(lo) + (v(hi) - v(lo)) * ((ts - t0) / (t1 - t0))
}

// ─── Combined realized PnL / fees / funding, accrued once and kept ────────────
//
// Net PnL was being derived on each DEVICE from that device's own cached fill history, so
// a phone and a desktop reported different numbers for the same nine wallets (-$25 against
// -$168) and each jumped as its cache filled. Realized PnL, fees and funding are facts
// about the past; they should be computed once, here, exactly like the combined equity.
//
// Accrued INCREMENTALLY and persisted: the whole history is paged once per wallet, then
// only fills newer than the last cursor are added. Re-pulling all-time history for nine
// wallets every refresh would be both slow and a rate-limit hazard.
const PNL_FILE = join(__dirname, 'combined-pnl.json')

function pnlRead() {
  if (!existsSync(PNL_FILE)) return {}
  try { const o = JSON.parse(readFileSync(PNL_FILE, 'utf8')); return (o && typeof o === 'object') ? o : {} }
  catch { return {} }
}
function pnlWrite(o) {
  try { writeFileSync(PNL_FILE, JSON.stringify(o)) }
  catch (e) { console.error('[pnl] save failed:', e.message) }
}

const PNL_GENESIS = 1667260800000

// Bring one address up to date and return { realizedPnl, fees, funding }.
async function pnlAccrue(addr) {
  const all = pnlRead()
  const k   = String(addr).toLowerCase()
  const st  = all[k] ?? { realizedPnl: 0, fees: 0, funding: 0, lastFillTs: PNL_GENESIS - 1, lastFundingTs: PNL_GENESIS - 1 }

  const fills = await hlFillsSince(addr, st.lastFillTs)
  for (const f of fills) {
    st.realizedPnl += parseFloat(f.closedPnl ?? 0)
    st.fees        += parseFloat(f.fee ?? 0)
    if (+f.time > st.lastFillTs) st.lastFillTs = +f.time
  }

  const fund = await hlInfo({ type: 'userFunding', user: addr, startTime: st.lastFundingTs + 1 }).catch(() => [])
  for (const f of (Array.isArray(fund) ? fund : [])) {
    st.funding += parseFloat(f.delta?.usdc ?? 0)
    if (+f.time > st.lastFundingTs) st.lastFundingTs = +f.time
  }

  all[k] = st
  pnlWrite(all)
  return st
}

/**
 * Each wallet's half of the snapshot, kept on its own.
 *
 * Reported as "account equity is not loading", and the log said why in one line repeated for an
 * hour: `[combined] HL 429 — serving what we have`, with the client recording `no server
 * snapshot for 3117s rows=10`. The snapshot was rebuilt from nothing every minute -- portfolio,
 * clearinghouse, fills and funding for every wallet, one after another -- on an IP the trading
 * bots also spend, and the first 429 threw the whole attempt away. With ten wallets it never
 * reached the tenth, so it was never complete, so every device refused it.
 *
 * Now a wallet is read and KEPT. An attempt refreshes only the wallets that have gone stale,
 * stops at the first 429 without losing the ones it did, and the next attempt carries on from
 * there. A snapshot is assembled from wallets read within WALLET_MAX_MS, each wallet's value and
 * perp anchor still read together, so the pairing the bridge relies on holds per wallet.
 *
 * The realized-PnL accrual (fills and funding, the heaviest calls) runs every five minutes per
 * wallet rather than every minute: it is history, and it does not change between two ticks.
 */
const _combinedWallet = new Map()   // addr -> { at, accountValue, perpBase, dayAgo, unreal, pnl, pnlAt }
const WALLET_FRESH_MS = 50_000      // re-read a wallet after this
// A wallet read this recently still counts toward a snapshot. Was 150 s: with the server's IP
// rate-limited (22 bots share it), a ten-wallet set never had every wallet that fresh at once,
// so it never had a complete snapshot and every device showed a dash for equity and Net PnL.
// A wallet's value is carried to now by its live perp equity on the client either way.
const WALLET_MAX_MS   = 10 * 60_000
const PNL_EVERY_MS    = 5 * 60_000

// Spot prices for the wallet books below, shared by every wallet read within a few seconds.
let _seedSpotPx = null   // { at, px }
async function seedSpotPx() {
  if (_seedSpotPx && Date.now() - _seedSpotPx.at < 10_000) return _seedSpotPx.px
  const px = spotPxFrom(await hlInfo({ type: 'spotMetaAndAssetCtxs' }))
  _seedSpotPx = { at: Date.now(), px }
  return px
}

/**
 * Each wallet's value with what it held when read (src/comboseed.js). For every wallet the
 * server has, complete set or not: a phone uses them one wallet at a time, and refuses one
 * older than SEED_MAX_MS itself.
 */
function combinedSeeds(addrs) {
  const now = Date.now(), seeds = {}
  for (const addr of addrs) {
    const w = _combinedWallet.get(addr)
    if (w?.at && w.book && now - w.at <= SEED_MAX_MS) {
      seeds[String(addr).toLowerCase()] = { value: w.accountValue, at: w.at, book: w.book }
    }
  }
  return seeds
}

/**
 * Keeping the seeds warm for the wallet sets people open.
 *
 * A phone reopened after hours found the server's copies as old as its own, so the server read
 * all eight wallets before it could answer and the equity waited on that instead. The wallet sets
 * asked for in the last SEED_KEEP_MS are re-read here, value only (the PnL accrual stays on
 * demand), each wallet at most every SEED_EVERY_MS: about 24 weight per wallet (portfolio 20,
 * clearinghouse 2, spot 2), so eight wallets are ~100 of the IP's 1200 weight a minute. It stops
 * at the first 429 like every other read here, and never runs two at once.
 */
const SEED_KEEP_MS  = 12 * 3600_000
const SEED_EVERY_MS = 110_000
const _seedSets = new Map()   // key -> { addrs, askedAt }
let _seedWarming = false
const SEED_SETS_MAX = 8        // the endpoint is public; a stranger cannot make it warm the world
function seedWatch(addrs) {
  if (!addrs.length || addrs.length > 20) return
  _seedSets.delete(addrs.join(','))
  _seedSets.set(addrs.join(','), { addrs, askedAt: Date.now() })
  while (_seedSets.size > SEED_SETS_MAX) _seedSets.delete(_seedSets.keys().next().value)   // oldest ask
}
async function seedWarm() {
  if (_seedWarming) return
  _seedWarming = true
  try {
    for (const [key, e] of _seedSets) {
      if (Date.now() - e.askedAt > SEED_KEEP_MS) { _seedSets.delete(key); continue }
      await computeCombined(e.addrs, { pnl: false, freshMs: SEED_EVERY_MS })
    }
  } catch (e) { console.warn('[seeds]', e.message) }
  finally { _seedWarming = false }
}

async function computeCombined(addrs, { pnl = true, freshMs = WALLET_FRESH_MS } = {}) {
  let limited = false
  // Stalest first. A 429 stops the round, and the round always began at the first wallet —
  // so under steady limiting the same first few were re-read every time and the last ones
  // aged out forever. Reading the oldest first means every wallet gets its turn.
  const order = [...addrs].sort((a, b) => (_combinedWallet.get(a)?.at ?? 0) - (_combinedWallet.get(b)?.at ?? 0))
  for (const addr of order) {
    if (limited) break
    const t0 = Date.now()
    const w = _combinedWallet.get(addr)
    const needVal = !w || t0 - w.at >= freshMs
    const needPnl = pnl && (!w?.pnl || t0 - (w.pnlAt ?? 0) >= PNL_EVERY_MS)
    if (!needVal && !needPnl) continue
    try {
      const next = { ...(w ?? {}) }
      if (needVal) {
        // Portfolio FIRST, then the anchor — never the other way round. Reading the anchor
        // before the (slower) portfolio call would pair a snapshot with a perp value from
        // before it, and every later bridge would re-apply that gap.
        const port = await hlInfo({ type: 'portfolio', user: addr })
        const cs   = await hlInfo({ type: 'clearinghouseState', user: addr })
        const hist = (port ?? []).find(p => p[0] === 'allTime')?.[1]?.accountValueHistory ?? []
        // A day ago from the 1-DAY history: the all-time one has points up to two weeks apart
        // (measured: 20,256 minutes), so reading "24h ago" off it interpolated across a
        // fortnight. That was the phone's "today" disagreeing with desktop's 1D by $80.
        const dayHist = (port ?? []).find(p => p[0] === 'day')?.[1]?.accountValueHistory ?? []
        if (hist.length) {
          next.at           = Date.now()
          next.accountValue = parseFloat(hist[hist.length - 1][1]) || 0
          next.dayAgo       = _hlSeriesAt(dayHist.length ? dayHist : hist, next.at - 86_400_000)
          next.perpBase     = parseFloat(cs?.marginSummary?.accountValue ?? 0)
          next.unreal       = (cs?.assetPositions ?? [])
            .reduce((t, ap) => t + parseFloat(ap.position?.unrealizedPnl ?? 0), 0)
          // What the wallet held at this read, and at what prices, so a phone can carry the
          // value to now while its own read of the wallet is still on the way (src/comboseed.js).
          // Read right after, like the anchor; null when it cannot be, never a book missing a part.
          try {
            const spot = await hlInfo({ type: 'spotClearinghouseState', user: addr })
            next.book = seedBook(cs?.assetPositions, spot?.balances, await seedSpotPx())
          } catch (e) { if (e.rateLimited) throw e; next.book = null }
        }
      }
      // A PnL failure must not lose the wallet its equity contribution, so it is caught
      // separately; the client declines only the PnL figure when pnlWallets comes up short.
      if (needPnl) {
        try { next.pnl = await pnlAccrue(addr); next.pnlAt = Date.now() }
        catch (e) { if (e.rateLimited) limited = true; else console.warn('[pnl]', addr, e.message) }
      }
      if (next.at) _combinedWallet.set(addr, next)
    } catch (e) {
      if (e.rateLimited) { limited = true; console.warn('[combined] HL 429 — keeping what we have') }
      else console.warn('[combined]', addr, e.message)
    }
    // Spread the reads. Hyperliquid's limiter is a bucket: the same weight in a burst empties
    // it where the same weight over a few seconds does not.
    await sleep(150)
  }

  const now = Date.now()
  let accountValue = 0, perpBase = 0, dayAgo = 0
  // Net PnL travels with the same snapshot as the equity, and for the same reason: one
  // authoritative source that every device bridges from, instead of nine per-device sums.
  let realizedPnl = 0, fees = 0, funding = 0, unrealBase = 0
  let pnlWallets = 0, newest = 0
  const missing = []
  // Per wallet as well as summed. The account cards used to derive their own Net PnL from
  // each DEVICE's cached fill history, so nine cards never added up to the header — the
  // same split that had a phone reading -$25 against a desktop's -$168. Handing back the
  // pieces lets every surface build its figure the one way, from the one source.
  const perWallet = {}
  const seeds = combinedSeeds(addrs)
  for (const addr of addrs) {
    const w = _combinedWallet.get(addr)
    // A wallet that is not here, or is too old to describe now, is reported, never dropped —
    // dropping it would shrink the total and read as a real loss.
    if (!w || now - w.at > WALLET_MAX_MS) { missing.push(addr); continue }
    accountValue += w.accountValue
    dayAgo       += w.dayAgo
    perpBase     += w.perpBase
    if (w.at > newest) newest = w.at
    if (w.pnl) {
      realizedPnl += w.pnl.realizedPnl
      fees        += w.pnl.fees
      funding     += w.pnl.funding
      unrealBase  += w.unreal ?? 0
      perWallet[String(addr).toLowerCase()] = {
        settledPnl: w.pnl.realizedPnl + w.pnl.funding - w.pnl.fees,
        realizedPnl: w.pnl.realizedPnl, fees: w.pnl.fees, funding: w.pnl.funding,
      }
      pnlWallets++
    }
  }
  return {
    // The NEWEST read, so a snapshot in which any wallet was re-read is a new snapshot to the
    // client -- it re-measures its base against it. One in which nothing was re-read is the
    // same snapshot, and keeps the base it had.
    updatedAt: newest || now, accountValue, perpBase, dayAgo,
    wallets: addrs.length - missing.length, missing,
    // settledPnl is the part that does NOT move with price: realized, funding, fees. The
    // client adds its own live unrealized and gets Net PnL.
    //
    // It used to send netPnl plus the unrealized inside it and have the client bridge
    // `netPnl + (liveUnrealized - unrealBase)`. That only holds if both unrealized figures
    // cover the same positions, and they never did: unrealBase comes from a plain
    // clearinghouseState, which excludes HIP-3 dexes, while the client's figure includes
    // them. So whenever a HIP-3 position appeared, moved or briefly dropped out of a row,
    // Net PnL swung by its unrealized — hundreds of dollars — while equity, which is
    // anchored on main-dex perp value, barely moved. That is the reported symptom exactly.
    //
    // A settled total has no such base to disagree about. Net PnL now moves precisely as
    // much as the Unrealized figure next to it, which is the only self-consistent answer.
    settledPnl: realizedPnl + funding - fees,
    netPnl: realizedPnl + unrealBase + funding - fees,   // retained for older clients
    realizedPnl, fees, funding, unrealBase, pnlWallets, perWallet, seeds,
  }
}

// ─── STRATEGY SUBSCRIPTIONS ───────────────────────────────────────────────────
//
// Strategies run HERE — /api/start spawns a process that trades with the user's agent key.
// So the paywall lives here too. Hiding the tab in the client would stop nobody: a POST to
// /api/start would still launch a bot. The client gate is cosmetic; THIS is the gate.
//
// Payment is a plain Hyperliquid USDC send to the treasury below — the same "Send" dialog
// people already use, no bridge, no gas, no second chain to explain. Nothing is asked of
// the user afterwards: a watcher polls the treasury's own ledger and credits the SENDER.
// That is the whole reason to pay on HyperCore rather than Arbitrum — the sender is in the
// ledger entry, so a transaction hash never has to be copied anywhere.
const SUBS_FILE      = join(__dirname, 'subscriptions.json')
const SUB_PAY_FILE   = join(__dirname, 'sub-payments.json')
const SUB_TREASURY   = '0x8fe3c39057b6348a27d912423a9770b242911c5d'   // lowercase for comparison
const SUB_PRICE_USDC  = 10        // per period
const SUB_PERIOD_DAYS = 30
const SUB_TRIAL_DAYS  = 7         // 0 disables the free trial
const SUB_POLL_MS     = 30_000
const SUB_POKE_MS     = 5_000     // floor between user-triggered "check now" polls

function subsRead() {
  if (!existsSync(SUBS_FILE)) return {}
  try { const o = JSON.parse(readFileSync(SUBS_FILE, 'utf8')); return (o && typeof o === 'object') ? o : {} }
  catch { return {} }
}
function subsWrite(o) { try { writeFileSync(SUBS_FILE, JSON.stringify(o, null, 2)) } catch (e) { console.error('[subs] save failed:', e.message) } }
function subGet(addr) { return subsRead()[String(addr).toLowerCase()] ?? null }
function subActive(addr) {
  const r = subGet(addr)
  return !!(r && Number(r.until) > Date.now())
}
// Extend from whatever is later — paying early tops up rather than throwing away the
// remainder of the current period.
function subExtend(addr, days, patch = {}) {
  const all = subsRead()
  const k = String(addr).toLowerCase()
  const cur = all[k] ?? { until: 0, trialUsed: false, credit: 0 }
  const from = Math.max(Date.now(), Number(cur.until) || 0)
  all[k] = { ...cur, ...patch, until: from + days * 86400_000 }
  subsWrite(all)
  return all[k]
}

// Watcher bookkeeping: how far we have read, and which ledger entries were already
// applied. Kept out of subscriptions.json so that file stays a clean wallet → entitlement
// map that a human can read and edit.
function subPayRead() {
  if (!existsSync(SUB_PAY_FILE)) return { floor: 0, since: 0, seen: [], binds: {} }
  try {
    const o = JSON.parse(readFileSync(SUB_PAY_FILE, 'utf8'))
    return {
      floor: Number(o.floor) || 0,
      since: Number(o.since) || 0,
      seen: Array.isArray(o.seen) ? o.seen : [],
      binds: o.binds ?? {},
    }
  } catch { return { floor: 0, since: 0, seen: [], binds: {} } }
}
function subPayWrite(o) {
  try { writeFileSync(SUB_PAY_FILE, JSON.stringify({ ...o, seen: o.seen.slice(-500) }, null, 2)) }
  catch (e) { console.error('[subs] payments save failed:', e.message) }
}

// A send can be identified by nonce alone, but hash+time+nonce costs nothing and survives
// a nonce reset. Never key on hash by itself: Hyperliquid returns 0x0…0 for some entries.
const subPayKey = (e) => `${e.time}:${e.hash}:${e.delta?.nonce ?? ''}`

let _subPollAt = 0
let _subPolling = false

// Reads the treasury's own ledger and credits whoever sent USDC to it. Runs on a timer and
// on demand from /api/sub/check. Never throws — a Hyperliquid hiccup must not take the
// process down, and skipping a poll costs nothing because the next one re-reads the window.
async function subPollPayments() {
  if (_subPolling) return
  _subPolling = true
  _subPollAt = Date.now()
  try {
    const st = subPayRead()
    // First ever run: start the clock now. Sends that predate the feature are not
    // subscriptions and must not retroactively grant anyone anything. `floor` is written
    // once and never moves; `since` is just how far we have read.
    if (!st.floor) { st.floor = st.since = Date.now(); subPayWrite(st); return }

    // Re-read a small overlap so an entry that lands out of order is still picked up. The
    // dedupe below makes re-reading free, and `floor` keeps the overlap from ever
    // reaching back past the install.
    const from = Math.max(st.floor, st.since - 10 * 60_000)
    const rows = await hlInfo({ type: 'userNonFundingLedgerUpdates', user: SUB_TREASURY, startTime: from })
    if (!Array.isArray(rows)) return

    const seen = new Set(st.seen)
    let newest = st.since
    let changed = false

    for (const e of rows) {
      const d = e?.delta ?? {}
      if (Number(e.time) > newest) newest = Number(e.time)
      // Deliberately NOT matched on delta.type. Hyperliquid reports a HyperCore transfer
      // as `send`, `internalTransfer` or `spotTransfer` depending on which pocket it left
      // and which API version answered — and the in-app button uses usdSend (perp) while a
      // manual send from the Hyperliquid UI is usually spot. Keying on the type would mean
      // one of those two silently never activating. What actually matters is: money, in
      // USDC, addressed to us. Deposits and withdrawals carry no `destination`, so they
      // fall out here on their own.
      if (String(d.destination ?? '').toLowerCase() !== SUB_TREASURY) continue
      if (d.token !== undefined && String(d.token) !== 'USDC') continue   // pricing another token is a mess we do not need
      if (Number(e.time) < st.floor) continue
      const key = subPayKey(e)
      if (seen.has(key)) continue

      const usdc = Number(d.usdcValue ?? d.usdc ?? d.amount ?? 0)
      const payer = String(d.user ?? '').toLowerCase()
      seen.add(key); changed = true
      if (!isAddr(payer) || !(usdc > 0)) continue

      // A wallet may nominate a different wallet to enable before paying, for people
      // running several accounts off one funded address.
      const target = isAddr(st.binds?.[payer]) ? String(st.binds[payer]).toLowerCase() : payer

      // Underpayment is banked rather than swallowed: two $5 sends buy a month. Anything
      // left over after whole periods stays on the account toward the next one.
      const cur = subGet(target)
      const pot = (Number(cur?.credit) || 0) + usdc
      const periods = Math.floor(pot / SUB_PRICE_USDC)
      const credit = +(pot - periods * SUB_PRICE_USDC).toFixed(6)

      if (periods > 0) {
        subExtend(target, periods * SUB_PERIOD_DAYS, { credit, lastPayment: e.time })
        console.log(`[subs] ${target} +${periods * SUB_PERIOD_DAYS}d from ${payer} ($${usdc})`)
      } else {
        const all = subsRead()
        all[target] = { ...(all[target] ?? { until: 0, trialUsed: false }), credit, lastPayment: e.time }
        subsWrite(all)
        console.log(`[subs] ${target} banked $${usdc} (credit $${credit}, needs $${SUB_PRICE_USDC})`)
      }
      if (st.binds?.[payer]) { delete st.binds[payer]; }
    }

    if (changed || newest > st.since) subPayWrite({ ...st, since: newest, seen: [...seen] })
  } catch (e) {
    console.warn('[subs] poll failed:', e.message)
  } finally {
    _subPolling = false
    _subPollAt = Date.now()
  }
}

const LB_PAPER_FILE = join(__dirname, 'leaderboard-paper.json')
const LB_PAPER_MAX  = 300
const LB_PAPER_PER_HOUR = 120

function lbPaperRead() {
  if (!existsSync(LB_PAPER_FILE)) return []
  try {
    const raw = JSON.parse(readFileSync(LB_PAPER_FILE, 'utf8'))
    return Array.isArray(raw) ? raw : []
  } catch { return [] }
}
function lbPaperWrite(list) {
  try { writeFileSync(LB_PAPER_FILE, JSON.stringify(list)) } catch (e) { console.error('paper lb write:', e.message) }
}

/**
 * A paper account's recent fills, one small file per account.
 *
 * Asked for: "lets make paper accounts visitable, able to copy trade them". Both need the
 * TRADES, not just the snapshot the board row carries — a visitor wants to see what the
 * account did, and a copy bot cannot follow an account whose decisions it never sees.
 *
 * One file each rather than a field on the board row: the row list is rewritten whole on
 * every post (up to 120/hour per IP), and 300 rows × 40 fills would make that a multi-megabyte
 * write every time. A per-account file is a few KB and only its owner's posts touch it.
 *
 * Capped and merged by `tid`: a client re-posts its last fills on every sync, so the same fill
 * arrives many times and must not pile up.
 */
const PAPER_FILL_DIR = join(LOGS_DIR, 'paper-fills')
const PAPER_FILL_MAX = 200
const paperFillFile = (name) =>
  join(PAPER_FILL_DIR, Buffer.from(String(name).toLowerCase()).toString('hex').slice(0, 96) + '.json')

function paperFillsRead(name) {
  try { return JSON.parse(readFileSync(paperFillFile(name), 'utf8')) ?? [] } catch { return [] }
}
function paperFillsMerge(name, incoming) {
  if (!incoming?.length) return paperFillsRead(name)
  const have = paperFillsRead(name)
  const seen = new Set(have.map(f => f.tid))
  const next = [...incoming.filter(f => !seen.has(f.tid)), ...have]
    .sort((a, b) => b.time - a.time)
    .slice(0, PAPER_FILL_MAX)
  try {
    if (!existsSync(PAPER_FILL_DIR)) mkdirSync(PAPER_FILL_DIR, { recursive: true })
    writeFileSync(paperFillFile(name), JSON.stringify(next))
  } catch (e) { console.error('paper fills write:', e.message) }
  return next
}
function paperFillsDelete(name) {
  try { unlinkSync(paperFillFile(name)) } catch {}
}

// Same character policy as the real board's display names.
function lbCleanName(s) {
  return String(s ?? '')
    .split('').filter(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('')
    .replace(/\s+/g, ' ').trim().slice(0, 24)
}

function lbReadStats() {
  if (!existsSync(LB_STATS_FILE)) return { updatedAt: 0, rows: {} }
  try { return JSON.parse(readFileSync(LB_STATS_FILE, 'utf8')) } catch { return { updatedAt: 0, rows: {} } }
}
function lbWriteStats(s) { writeFileSync(LB_STATS_FILE, JSON.stringify(s)) }

// Pull every fill newer than `since`, following HL's 2000-row page limit.
async function hlFillsSince(addr, since) {
  const out = []
  let start = since + 1
  for (let page = 0; page < 25; page++) {
    const batch = await hlInfo({ type: 'userFillsByTime', user: addr, startTime: start })
    if (!Array.isArray(batch) || !batch.length) break
    out.push(...batch)
    if (batch.length < 2000) break
    const maxT = Math.max(...batch.map(f => +f.time))
    if (maxT < start) break
    start = maxT + 1
  }
  return out
}

// Refresh one account. Fills/funding accumulate incrementally so we never re-pull
// an account's entire history after the first sync.
// HIP-3 dex names, cached for an hour — the list changes rarely and this is called
// once per account per refresh cycle.
let _dexNames = { at: 0, names: [] }
async function lbPerpDexNames() {
  if (Date.now() - _dexNames.at < 60 * 60 * 1000 && _dexNames.names.length) return _dexNames.names
  try {
    const d = await hlInfo({ type: 'perpDexs' })
    const names = (Array.isArray(d) ? d : []).filter(Boolean).map(x => x?.name).filter(Boolean)
    if (names.length) _dexNames = { at: Date.now(), names }
  } catch (_) { /* keep whatever we had */ }
  return _dexNames.names
}

async function lbRefreshOne(addr, label, prev) {
  const st = prev ?? {
    realizedPnl: 0, fees: 0, volume: 0, funding: 0,
    lastFillTs: LB_GENESIS - 1, lastFundingTs: LB_GENESIS - 1, windows: {},
  }

  const [cs, portfolio, spot, openOrders] = await Promise.all([
    hlInfo({ type: 'clearinghouseState', user: addr }),
    hlInfo({ type: 'portfolio', user: addr }).catch(() => []),
    hlInfo({ type: 'spotClearinghouseState', user: addr }).catch(() => ({ balances: [] })),
    hlInfo({ type: 'frontendOpenOrders', user: addr }).catch(() => []),
  ])

  // HIP-3 (builder-deployed) markets live on separate dexes and are INVISIBLE to the
  // plain clearinghouseState above. Without this the board under-reports anyone
  // holding one — an account with 5 positions showed 4, and its unrealized PnL was
  // short by that position's PnL, disagreeing with every other view in the app.
  //
  // Fanning all 9 dexes for all accounts every cycle would be ~4,500 extra calls and
  // would rate-limit us, so: normally query only the dexes this account is KNOWN to
  // use (almost always none), and re-discover the full set about once an hour.
  const dexAll     = await lbPerpDexNames()
  const lastSweep  = st.dexSweepAt ?? 0
  const doSweep    = Date.now() - lastSweep > 55 * 60 * 1000
  const dexToCheck = doSweep ? dexAll : (st.dexes ?? []).filter(d => dexAll.includes(d))

  const hip3Pos = []
  const dexesWithPos = []
  for (const dex of dexToCheck) {
    try {
      const dcs = await hlInfo({ type: 'clearinghouseState', user: addr, dex })
      const ps  = (dcs?.assetPositions ?? []).filter(ap => parseFloat(ap.position?.szi ?? 0) !== 0)
      if (ps.length) { hip3Pos.push(...ps); dexesWithPos.push(dex) }
    } catch (e) {
      if (e.rateLimited) throw e          // let the caller back off
      // otherwise treat this dex as empty for now
    }
    if (doSweep) await sleep(120)         // pace the hourly sweep
  }

  // Win-rate buckets: closing fills grouped per coin per hour, carried across
  // refreshes so a window that gains fills later still resolves correctly.
  const windows = { ...(st.windows ?? {}) }
  const fills = await hlFillsSince(addr, st.lastFillTs)
  let { realizedPnl, fees, volume, lastFillTs } = st
  // Hold times (src/trackrecord.js holdsStep), carried across refreshes like the windows. A
  // row cached before this existed has no hold state, and its old fills will never be read
  // again incrementally — so it gets ONE backfill from genesis. Without it the average would
  // be built from whatever trades happen after the deploy, and read "held 4m" off one scalp.
  let holds
  if (st.holds) holds = holdsStep(st.holds, fills)
  else if (prev) {
    try { holds = holdsStep(emptyHolds(), await hlFillsSince(addr, LB_GENESIS - 1)) }
    catch (e) { if (e.rateLimited) throw e; holds = null }   // try again next refresh
  } else holds = holdsStep(emptyHolds(), fills)
  for (const f of fills) {
    const pnl = parseFloat(f.closedPnl ?? 0)
    const fee = parseFloat(f.fee ?? 0)
    realizedPnl += pnl
    fees        += fee
    volume      += parseFloat(f.sz ?? 0) * parseFloat(f.px ?? 0)
    if (pnl !== 0) {
      const k = `${f.coin}_${Math.floor(+f.time / 3600000)}`
      windows[k] = (windows[k] ?? 0) + pnl - fee
    }
    if (+f.time > lastFillTs) lastFillTs = +f.time
  }

  let { funding, lastFundingTs } = st
  const fund = await hlInfo({ type: 'userFunding', user: addr, startTime: lastFundingTs + 1 }).catch(() => [])
  for (const f of (Array.isArray(fund) ? fund : [])) {
    funding += parseFloat(f.delta?.usdc ?? 0)
    if (+f.time > lastFundingTs) lastFundingTs = +f.time
  }

  // Money that came in, for the ROE of a row whose profits were withdrawn (src/depositbasis.js).
  // Carried forward like the fills: a row cached before this has no lastLedgerTs and reads its
  // whole ledger once. A failed read keeps what it had and tries again next refresh — a
  // half-read ledger would publish a partial sum as the total.
  let dep = { deposited: st.deposited, lastLedgerTs: st.lastLedgerTs }
  try {
    const rows = []
    let start = (Number.isFinite(st.lastLedgerTs) ? st.lastLedgerTs : LB_GENESIS - 1) + 1
    for (let page = 0; page < 10; page++) {
      const batch = await hlInfo({ type: 'userNonFundingLedgerUpdates', user: addr, startTime: start })
      if (!Array.isArray(batch) || !batch.length) break
      rows.push(...batch)
      if (batch.length < 2000) break
      const maxT = Math.max(...batch.map(e => +e.time))
      if (!(maxT >= start)) break
      start = maxT + 1
    }
    dep = depositStep({ deposited: st.deposited, lastLedgerTs: Number.isFinite(st.lastLedgerTs) ? st.lastLedgerTs : LB_GENESIS - 1 }, rows, addr)
  } catch (e) { if (e.rateLimited) throw e }

  // Main-dex positions plus any HIP-3 ones found above, so the count and the
  // unrealized total both cover the whole account.
  const rawPos = [
    ...(cs.assetPositions ?? []).filter(ap => parseFloat(ap.position?.szi ?? 0) !== 0),
    ...hip3Pos,
  ]
  const unrealizedPnl = rawPos.reduce((s, ap) => s + parseFloat(ap.position.unrealizedPnl ?? 0), 0)
  // Keep HL's `{ position: {...} }` wrapper — the client's _lbPosHtml reads p.position.
  const positions = rawPos.map(ap => ({
    position: {
      coin: ap.position.coin,
      szi: ap.position.szi,
      entryPx: ap.position.entryPx,
      positionValue: ap.position.positionValue,
      unrealizedPnl: ap.position.unrealizedPnl,
      liquidationPx: ap.position.liquidationPx,
      leverage: ap.position.leverage,
      returnOnEquity: ap.position.returnOnEquity,
      // The margin actually posted, which is not always value/leverage: an isolated position
      // carries whatever was added to it, and a cross one is sized against the whole account.
      // The client can derive an estimate without it and says so when it has to.
      marginUsed: ap.position.marginUsed,
    },
  }))

  const perpAcctVal   = parseFloat(cs.marginSummary?.accountValue ?? 0)
  const spotUSDCTotal = parseFloat((spot?.balances ?? []).find(b => b.coin === 'USDC')?.total ?? 0)
  const avHist        = (portfolio ?? []).find(p => p[0] === 'allTime')?.[1]?.accountValueHistory ?? []
  // HL's portfolio value is the unified account value. perp + spot double-counts on a unified
  // account (the perp margin is inside the spot USDC), so a missing snapshot holds the row's
  // last known value — the rule the browser side follows — and the sum is only a cold start.
  const prevVal       = parseFloat(prev?.accountValue)
  const accountValue  = avHist.length ? parseFloat(avHist.at(-1)[1])
    : (Number.isFinite(prevVal) && prevVal > 0 ? prevVal : perpAcctVal + spotUSDCTotal)

  // Health = 100 − HL's Unified Account Ratio (maint margin / unified USDC balance)
  const maintMargin = parseFloat(cs.crossMaintenanceMarginUsed ?? 0)
  const marginBase  = spotUSDCTotal > 0 ? spotUSDCTotal : perpAcctVal
  const healthPct   = marginBase > 0 ? Math.max(0, (1 - maintMargin / marginBase) * 100) : 0
  const healthCls   = healthPct > 60 ? 'pos' : healthPct > 30 ? 'warn' : 'neg'

  const allW = Object.values(windows)

  return {
    addr, label,
    accountValue,
    unrealizedPnl,
    realizedPnl,
    // fees are summed in the token they were charged in; HYPE-denominated fees are
    // a small approximation here rather than converted at the mid.
    netPnl: realizedPnl + unrealizedPnl + funding - fees,
    positions,
    openOrders: Array.isArray(openOrders) ? openOrders : [],
    outcomes: [],                 // prediction-market marks aren't computed server-side yet
    maintMargin, healthPct, healthCls,
    totalVolume: volume,
    winCount: allW.filter(n => n > 0).length,
    totalWindows: allW.length,
    // Profit factor, average win and loss, drawdown, 7D/30D, record length — what a copier
    // needs and win rate alone hides. From the same windows as win rate, so they agree.
    track: trackRecord({ windows, portfolio, lastFillAt: lastFillTs >= LB_GENESIS ? lastFillTs : null,
                         openLoss: openLossOf(rawPos), holds }),
    totalFees: fees,
    allTimeFunding: funding,
    // internal accumulators (stripped before the row is served)
    fees, volume, funding, lastFillTs, lastFundingTs, windows,
    // Served: what ROE falls back to. lastLedgerTs is internal and stripped with the rest.
    deposited: Number.isFinite(dep.deposited) ? dep.deposited : undefined, lastLedgerTs: dep.lastLedgerTs,
    // null when the backfill failed, so the next refresh tries it again
    holds: holds ?? undefined,
    // which HIP-3 dexes this account uses, so later refreshes skip the other 8
    dexes: dexesWithPos,
    dexSweepAt: doSweep ? Date.now() : (st.dexSweepAt ?? 0),
    updatedAt: Date.now(),
    error: null,
  }
}

let _lbRefreshing = false
async function lbRefreshAll() {
  if (_lbRefreshing) return
  _lbRefreshing = true
  try {
    const list  = lbReadList()
    const stats = lbReadStats()

    // Drop cached rows for accounts that are no longer on the board, otherwise a
    // removed address keeps showing up (its row is never overwritten again).
    const listed = new Set(list.map(e => e.addr.toLowerCase()))
    for (const key of Object.keys(stats.rows ?? {})) {
      if (!listed.has(key)) delete stats.rows[key]
    }

    for (const { addr, label } of list) {
      const key = addr.toLowerCase()
      try {
        stats.rows[key] = await lbRefreshOne(addr, label ?? '', stats.rows[key])
      } catch (e) {
        if (e.rateLimited) { console.warn('[lb] HL 429 — backing off 60s'); await sleep(60_000) }
        else console.warn('[lb] refresh failed', addr, e.message)
        // keep the previous row rather than dropping the account from the board
      }
      await sleep(300)
    }
    stats.updatedAt = Date.now()
    lbWriteStats(stats)
  } finally { _lbRefreshing = false }
}

/**
 * { equity, volume } for an address.
 *
 * equity is what it holds on Hyperliquid, in USDC — HL's own portfolio value, the same figure
 * the app shows as Account Equity.
 *
 * NOT perp + spot. On a unified account the USDC backing perp positions sits inside the spot
 * USDC balance (as `hold`), so the sum counts it twice: a wallet showing $960.46 was measured
 * here as $1,058.76, another at $1,872 against a real $1,553. Only the portfolio call knows the
 * unified value. If it fails, the larger of the two parts is used — it can only UNDERstate the
 * account, which for a $10 floor errs toward asking again later (the client retries in 6h).
 */
/*
 * volume is its all-time traded volume, from the same portfolio call. It is what makes a $0
 * wallet worth listing: "allow even $0 wallets … it can be an old forgotten wallet with good
 * history data".
 */
async function lbAccountFacts(addr) {
  const pf = await hlInfo({ type: 'portfolio', user: addr }).catch(() => null)
  const all = (pf ?? []).find(p => p[0] === 'allTime')?.[1]
  const volume = parseFloat(all?.vlm ?? 0) || 0
  const hist = all?.accountValueHistory ?? []
  if (hist.length) {
    const v = parseFloat(hist.at(-1)[1])
    if (Number.isFinite(v)) return { equity: v, volume }
  }
  const [cs, spot] = await Promise.all([
    hlInfo({ type: 'clearinghouseState', user: addr }),
    hlInfo({ type: 'spotClearinghouseState', user: addr }).catch(() => ({ balances: [] })),
  ])
  const perp = parseFloat(cs?.marginSummary?.accountValue ?? 0) || 0
  const usdc = parseFloat((spot?.balances ?? []).find(x => x.coin === 'USDC')?.total ?? 0) || 0
  return { equity: Math.max(perp, usdc), volume }
}

// Cheap spam gate for the public join endpoint.
const _lbJoinHits = new Map()   // ip -> [timestamps]
// Paper submissions are re-sent whenever a score changes, so they need a looser
// budget than the once-ever real-board join.
const _lbPaperHits = new Map()
function lbPaperAllowed(ip) {
  const now = Date.now(), win = 3600_000
  const hits = (_lbPaperHits.get(ip) ?? []).filter(t => now - t < win)
  // 120, not 30: every paper account on a device now posts (up to 13 of them), and the
  // active one alone can post every 90s. The name secret, not this, is what protects rows.
  if (hits.length >= LB_PAPER_PER_HOUR) { _lbPaperHits.set(ip, hits); return false }
  hits.push(now); _lbPaperHits.set(ip, hits)
  return true
}

// 5/hr was sized for the only caller there used to be: one wallet connect per person. The
// client now joins every address it LOOKS UP, so someone comparing a handful of traders used
// to hit the wall within a minute and the rest of what they opened silently never landed.
// 30/hr still makes filling the 500-cap from one IP a 17-hour job, and the real guard was
// never this number — it is the join's eligibility check: an address must have traded on
// Hyperliquid (any balance) or hold $10, so a made-up address costs a real trade or real funds.
function lbJoinAllowed(ip) {
  const now = Date.now(), win = 3600_000
  const hits = (_lbJoinHits.get(ip) ?? []).filter(t => now - t < win)
  if (hits.length >= 30) { _lbJoinHits.set(ip, hits); return false }
  hits.push(now); _lbJoinHits.set(ip, hits)
  return true
}

// Early-beta bug-report inbox (see POST /api/bug-report). Rate-limited so a bad actor
// can't flood the file; 10 reports/hour/IP is plenty for genuine feedback.
const BUG_FILE = join(__dirname, 'bug-reports.json')
const _bugHits = new Map()
function bugReportAllowed(ip) {
  const now = Date.now(), win = 3600_000
  const hits = (_bugHits.get(ip) ?? []).filter(t => now - t < win)
  if (hits.length >= 10) { _bugHits.set(ip, hits); return false }
  hits.push(now); _bugHits.set(ip, hits)
  return true
}

// Community bot submissions (see POST /api/bot-submit). A user who wrote a device bot can
// offer it for inclusion; the operator reads them in dev mode.
//
// NOTHING HERE EVER RUNS THE SUBMITTED CODE. It is stored as text and displayed as text.
// Shipping one is a person reading it and committing it through the normal path -- there
// is deliberately no button that turns a stranger's file into something this server
// executes, because that is a remote code execution hole with a friendly label on it.
const SUBMIT_FILE = join(__dirname, 'bot-submissions.json')
const _submitHits = new Map()
function submitAllowed(ip) {
  const now = Date.now(), win = 3600_000
  const hits = (_submitHits.get(ip) ?? []).filter(t => now - t < win)
  if (hits.length >= 5) { _submitHits.set(ip, hits); return false }
  hits.push(now); _submitHits.set(ip, hits)
  return true
}
function loadSubmissions() {
  try { if (existsSync(SUBMIT_FILE)) { const d = JSON.parse(readFileSync(SUBMIT_FILE, 'utf8')); return Array.isArray(d) ? d : [] } } catch (_) {}
  return []
}

// Uncaught-error telemetry (see POST /api/error). Deduped by message so the file stays small
// even under a crash loop; per-IP rate-limited so it can't be used to flood the disk.
const ERR_FILE = join(__dirname, 'client-errors.json')
const _errHits = new Map()
function errAllowed(ip) {
  const now = Date.now(), win = 60_000
  const hits = (_errHits.get(ip) ?? []).filter(t => now - t < win)
  if (hits.length >= 30) { _errHits.set(ip, hits); return false }
  hits.push(now); _errHits.set(ip, hits)
  return true
}
function recordError(entry) {
  let map = {}
  try { if (existsSync(ERR_FILE)) map = JSON.parse(readFileSync(ERR_FILE, 'utf8')) } catch {}
  if (!map || typeof map !== 'object') map = {}
  const key = (entry.message || '').slice(0, 140)
  const prev = map[key] || { count: 0, first: entry.at }
  map[key] = { ...entry, count: prev.count + 1, first: prev.first, last: entry.at }
  // Keep the 500 most-recently-seen distinct errors.
  const keys = Object.keys(map)
  if (keys.length > 500) {
    const trimmed = {}
    for (const k of keys.sort((a, b) => (map[b].last || 0) - (map[a].last || 0)).slice(0, 500)) trimmed[k] = map[k]
    map = trimmed
  }
  try { writeFileSync(ERR_FILE, JSON.stringify(map, null, 2)) } catch (e) { console.error('[err] save failed:', e.message) }
}

// ── Global chat (POST/GET /api/chat) ─────────────────────────────────────────
// Simple file-backed global chatroom. Poll-based (no WS) — fine at this scale. Rate-limited
// per IP and length-capped so it can't flood the disk; last 300 messages retained.
const CHAT_FILE = join(__dirname, 'chat.json')
const _chatHits = new Map()
function chatAllowed(ip) {
  const now = Date.now(), win = 60_000
  const hits = (_chatHits.get(ip) ?? []).filter(t => now - t < win)
  if (hits.length >= 15) { _chatHits.set(ip, hits); return false }   // 15 msgs/min/IP
  hits.push(now); _chatHits.set(ip, hits)
  return true
}
function loadChat() { try { const a = JSON.parse(readFileSync(CHAT_FILE, 'utf8')); return Array.isArray(a) ? a : [] } catch { return [] } }
function saveChat(a) { try { writeFileSync(CHAT_FILE, JSON.stringify(a)) } catch (e) { console.error('[chat] save failed:', e.message) } }
const _chatClean = s => String(s ?? '').split('').filter(c => { const n = c.charCodeAt(0); return n >= 32 && n !== 127 }).join('').replace(/\s+/g, ' ').trim()

// ── pictures in the chat ─────────────────────────────────────────────────────
//
// A message may carry ONE picture. The client re-draws every file through a canvas first
// (src/imgstore.js) — which bounds the size and drops the EXIF a phone photo carries,
// including its GPS tag — but this checks what ARRIVED rather than trusting that, because
// the client is not the only thing that can post here.
//
// The bytes go to disk under their own id and the message keeps only that id; serve-prod.js
// serves them at /chatimg/<id>, the way it already serves /pfp/. They are NOT put in
// chat.json: that file is rewritten in full on every message, and a few hundred kilobytes
// of base64 per row would turn each message into a multi-megabyte write.
//
// Anyone can post one. That was a deliberate choice and it is worth writing down: the
// operator's Delete (POST /api/chat/remove, already here) is the moderation, and the caps
// below are what stop the disk being the problem in the meantime.
const CHAT_IMG_DIR = join(__dirname, 'data', 'chatimg')
const _chatImgHits = new Map()
/** Pictures are rarer than messages and cost far more, so they have their own, meaner limit. */
function chatImgAllowed(ip) {
  const now = Date.now(), win = 3600_000
  const hits = (_chatImgHits.get(ip) ?? []).filter(t => now - t < win)
  if (hits.length >= 12) { _chatImgHits.set(ip, hits); return false }   // 12 pictures/hour/IP
  hits.push(now); _chatImgHits.set(ip, hits)
  return true
}
/** Write one and answer with its id, or null — a picture that will not store is not a
 *  reason to lose the message it came with. */
function saveChatImg(dataUrl) {
  let buf
  try { buf = Buffer.from(String(dataUrl).split(',')[1] ?? '', 'base64') } catch { return null }
  if (!buf?.length) return null
  // Every one of these is a JPEG by the time it gets here: the client's canvas re-encode
  // has no other output. Checking the magic bytes is what makes that true of what ARRIVED,
  // so nothing but a JPEG is ever written into a directory the web server serves.
  if (buf[0] !== 0xFF || buf[1] !== 0xD8 || buf[2] !== 0xFF) return null
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  try {
    mkdirSync(CHAT_IMG_DIR, { recursive: true })
    writeFileSync(join(CHAT_IMG_DIR, id + '.jpg'), buf)
    return id
  } catch (e) { console.warn('[chat] image write failed', e.message); return null }
}
/**
 * Throw away every picture no retained message points at. The message list is capped at 300,
 * so without this the directory would keep every picture ever posted while the feed that
 * shows them has long since scrolled past. Cheap: one readdir on the rare write that had a
 * picture in it, not on every message.
 */
function sweepChatImgs(list) {
  try {
    if (!existsSync(CHAT_IMG_DIR)) return
    const live = new Set((list ?? []).map(m => m.img).filter(Boolean))
    for (const f of readdirSync(CHAT_IMG_DIR)) {
      if (!f.endsWith('.jpg')) continue
      if (live.has(f.slice(0, -4))) continue
      try { unlinkSync(join(CHAT_IMG_DIR, f)) } catch {}
    }
  } catch (e) { console.warn('[chat] image sweep failed', e.message) }
}

// Deleted-message tombstones. The poll is incremental — a client asks for messages newer
// than what it holds — so simply dropping a message from the file would leave it on every
// screen that already had it until the next full reload. Recording the id with the time it
// went lets the same poll carry the removal. Kept for a day, which is far longer than any
// client's polling gap, then discarded so the file cannot grow without bound.
const CHAT_TOMB_FILE = join(__dirname, 'chat-deleted.json')
const CHAT_TOMB_TTL  = 24 * 3600e3
function loadChatTombs() {
  try {
    const a = JSON.parse(readFileSync(CHAT_TOMB_FILE, 'utf8'))
    const now = Date.now()
    return Array.isArray(a) ? a.filter(x => x && now - Number(x.ts ?? 0) < CHAT_TOMB_TTL) : []
  } catch { return [] }
}
function saveChatTombs(a) { try { writeFileSync(CHAT_TOMB_FILE, JSON.stringify(a)) } catch (e) { console.error('[chat] tomb save failed:', e.message) } }

// Referral attribution: { code → { addrs: [...] } }. Recorded when a referred wallet joins the
// leaderboard (deduped by addr). No addresses in the URL — only opaque per-device codes.
const REF_FILE = join(__dirname, 'referrals.json')
const REF_CODE_RE = /^[a-z0-9]{4,16}$/i
function loadRefs()  { try { const d = JSON.parse(readFileSync(REF_FILE, 'utf8')); return (d && typeof d === 'object') ? d : {} } catch { return {} } }
function saveRefs(d) { try { writeFileSync(REF_FILE, JSON.stringify(d, null, 2)) } catch (e) { console.error('[ref] save failed:', e.message) } }
function recordReferral(code, addr) {
  if (!REF_CODE_RE.test(String(code || '')) || !isAddr(addr)) return
  const refs = loadRefs()
  const key  = String(code)
  const a    = String(addr).toLowerCase()
  const list = Array.isArray(refs[key]?.addrs) ? refs[key].addrs : []
  if (list.includes(a)) return                  // one credit per referred wallet
  list.push(a)
  refs[key] = { addrs: list, updatedAt: new Date().toISOString() }
  saveRefs(refs)
  console.log(`[ref] ${a.slice(0, 8)}… credited to code ${key} (total ${list.length})`)
}

// ─── PAPER-TRADING CHALLENGE ──────────────────────────────────────────────────
// Time-boxed contest: everyone starts with $1000 paper (deposits disabled, enforced client
// side), highest net PnL at the deadline wins the prize. Anyone can play; a wallet is only
// needed to CLAIM. Paper scores are self-reported (client-computed) and unverifiable — the
// board is for fun/competition; the owner pays the winner manually after sanity-checking.
//
// >>> EDIT THESE to run / extend / end a round: <<<
const CHALLENGE = {
  start:  1000,
  target: 500,                                   // headline goal (progress bar); winner = highest at deadline
  prize:  '$100 USDC',
  end:    Date.parse('2026-08-31T23:59:59Z'),    // deadline (UTC). Change to open a new round.
}
const CHAL_FILE = join(__dirname, 'challenge.json')
const CHAL_NAME_RE = /^.{1,24}$/
const _chalHits = new Map()
function chalAllowed(ip) {
  const now = Date.now(), win = 60_000
  const hits = (_chalHits.get(ip) ?? []).filter(t => now - t < win)
  if (hits.length >= 20) { _chalHits.set(ip, hits); return false }
  hits.push(now); _chalHits.set(ip, hits)
  return true
}
function loadChal()  { try { const d = JSON.parse(readFileSync(CHAL_FILE, 'utf8')); return (d && typeof d === 'object') ? d : {} } catch { return {} } }
function saveChal(d) { try { writeFileSync(CHAL_FILE, JSON.stringify(d, null, 2)) } catch (e) { console.error('[chal] save failed:', e.message) } }
function chalBoard(store) {
  return Object.entries(store)
    .map(([id, e]) => {
      const s = e.snap || {}
      return {
        id, name: e.name, netPnl: Number(e.netPnl) || 0, claimed: !!e.addr,
        // Live snapshot for the expandable row (watch positions / PnL breakdown).
        equity:        Number(s.equity),
        unrealizedPnl: Number(s.unrealizedPnl) || 0,
        realizedPnl:   Number(s.realizedPnl)   || 0,
        volume:        Number(s.volume)        || 0,
        healthPct:     Number(s.healthPct)     || 0,
        trades:        Number(s.trades)        || 0,
        wins:          Number(s.wins)          || 0,
        positions:     Array.isArray(s.positions) ? s.positions : [],
      }
    })
    .sort((a, b) => b.netPnl - a.netPnl)
}

// ── Challenge audit trail (winner verification) ───────────────────────────────
// Players submit their full paper fill log; it's stored privately (never served on the
// public board) so a winning run can be reviewed: the claimed PnL is reconciled against
// the fills, and each fill's price is cross-checked against real Hyperliquid candles.
const CHAL_AUDIT_FILE = join(__dirname, 'challenge-audit.json')
function loadChalAudit()  { try { const d = JSON.parse(readFileSync(CHAL_AUDIT_FILE, 'utf8')); return (d && typeof d === 'object') ? d : {} } catch { return {} } }
function saveChalAudit(d) { try { writeFileSync(CHAL_AUDIT_FILE, JSON.stringify(d)) } catch (e) { console.error('[chal] audit save failed:', e.message) } }
const _cNum = (v, lo, hi) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0 }
function chalSanitizeFills(arr) {
  if (!Array.isArray(arr)) return []
  return arr.slice(0, 400).map(f => {
    const coin = String(f.coin ?? '').slice(0, 24)
    if (!/^[A-Za-z0-9:#+._-]{1,24}$/.test(coin)) return null
    return {
      coin,
      px:        _cNum(f.px, 0, 1e12),
      sz:        _cNum(f.sz, 0, 1e12),
      side:      f.side === 'B' ? 'B' : 'A',
      time:      Math.round(_cNum(f.time, 0, 1e15)),
      closedPnl: _cNum(f.closedPnl, -1e12, 1e12),
      dir:       String(f.dir ?? '').slice(0, 24),
      fee:       _cNum(f.fee, 0, 1e9),
    }
  }).filter(Boolean)
}
const _IVL_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 }
// Pick the finest interval that keeps a coin's whole fill span under ~800 candles per request.
function _chalInterval(spanMs) {
  for (const k of ['1m', '5m', '15m', '1h', '4h', '1d']) if (spanMs / _IVL_MS[k] <= 800) return k
  return '1d'
}
// Cross-check each fill's price against the real HL candle covering its timestamp. Best-effort:
// coins we can't fetch (HIP-3 dex coins, prediction outcomes, API errors) are marked 'unverified'
// rather than failed. A fill whose price sits outside the real [low,high] (±1% for slippage) is
// flagged — that's the tell of a fabricated "bought the exact bottom at a price that never traded".
async function chalPriceCheck(fills) {
  const TOL = 0.01
  const byCoin = new Map()
  for (const f of fills) { if (!byCoin.has(f.coin)) byCoin.set(f.coin, []); byCoin.get(f.coin).push(f) }
  const out = new Map()   // fill -> { ok, market }
  let checked = 0, flagged = 0, unverified = 0
  for (const [coin, cfills] of byCoin) {
    // Skip coins HL candles can't answer for: HIP-3 dex-qualified ("dex:SYM") and outcomes ("#..").
    if (coin.includes(':') || coin.startsWith('#') || byCoin.size > 20) {
      for (const f of cfills) { out.set(f, { ok: null, reason: 'unverifiable market' }); unverified++ }
      continue
    }
    const times = cfills.map(f => f.time)
    const lo = Math.min(...times), hi = Math.max(...times)
    const ivl = _chalInterval(Math.max(_IVL_MS['1m'], hi - lo))
    try {
      const candles = await hlInfo({ type: 'candleSnapshot', req: { coin, interval: ivl, startTime: lo - _IVL_MS[ivl], endTime: hi + _IVL_MS[ivl] } })
      const cs = (Array.isArray(candles) ? candles : []).map(c => ({ t: +c.t, T: +c.T, l: parseFloat(c.l), h: parseFloat(c.h) })).sort((a, b) => a.t - b.t)
      if (!cs.length) { for (const f of cfills) { out.set(f, { ok: null, reason: 'no candles' }); unverified++ }; continue }
      for (const f of cfills) {
        const c = cs.find(c => f.time >= c.t && f.time <= (c.T || c.t + _IVL_MS[ivl]))
              || cs.reduce((best, c) => Math.abs(c.t - f.time) < Math.abs(best.t - f.time) ? c : best, cs[0])
        const ok = f.px >= c.l * (1 - TOL) && f.px <= c.h * (1 + TOL)
        out.set(f, { ok, market: [c.l, c.h] })
        if (ok) checked++; else flagged++
      }
    } catch { for (const f of cfills) { out.set(f, { ok: null, reason: 'candle fetch failed' }); unverified++ } }
  }
  return { out, checked, flagged, unverified }
}

function text(res, status, data) {
  res.writeHead(status, { ...CORS, 'Content-Type': 'text/plain' })
  res.end(data)
}

// ─── ROUTER ───────────────────────────────────────────────────────────────────
const server = createServer(async (req, res) => {
  const url    = new URL(req.url, `http://localhost:${PORT}`)
  const path   = url.pathname
  const method = req.method

  if (method === 'OPTIONS') { res.writeHead(204, CORS); return res.end() }

  // PIN GUESSING. Checked here, once, before any route sees the PIN: a request carrying one
  // from an IP (or a server) that has been guessing is refused whatever route it names.
  const offeredPin = String(req.headers['x-lb-pin'] || url.searchParams.get('pin') || '')
  if (offeredPin && LB_PIN) {
    const ip = clientIp(req)
    if (pinLocked(ip)) return json(res, 429, { error: 'too many wrong PINs — try again later' })
    if (!pinMatches(offeredPin)) pinFailed(ip)
  }

  // ── GET /api/auth/nonce → { nonce } to be signed by the account's agent key ──
  if (method === 'GET' && path === '/api/auth/nonce') {
    return json(res, 200, { nonce: issueNonce(), ttl: NONCE_TTL_MS })
  }

  // ── POST /api/auth/login { address, nonce, signature } → { token, exp } ──────
  // The client signs authMsg(address, nonce) with the account's agent key. The
  // recovered signer becomes the session identity; ownership is checked per-route.
  if (method === 'POST' && path === '/api/auth/login') {
    const b = await body(req)
    if (!isAddr(b.address) || !b.nonce || !b.signature) return json(res, 400, { error: 'bad request' })
    if (!consumeNonce(b.nonce)) return json(res, 400, { error: 'nonce expired or unknown' })
    let signer
    try { signer = ethers.verifyMessage(authMsg(b.address, b.nonce), b.signature).toLowerCase() }
    catch { return json(res, 400, { error: 'bad signature' }) }
    const exp = Date.now() + TOKEN_TTL_MS
    return json(res, 200, { token: signToken({ s: signer, e: exp }), exp })
  }

  // ── POST /api/start ───────────────────────────────────────────────────────
  if (method === 'POST' && path === '/api/start') {
    const b = await body(req)
    // Must present a token whose signer == the agent key being submitted (proves you
    // hold the key), and the account must be unclaimed or already yours. Admin bypasses.
    const auth = getAuth(req)
    if (!auth) return json(res, 401, { error: 'authentication required' })
    if (!auth.admin) {
      const agentAddr = agentAddrFromKey(b.agentKey ?? '')
      if (!agentAddr || agentAddr !== auth.signer) return json(res, 403, { error: 'start with your own agent key' })
      // A stale claim must not lock the real owner out — see agentApprovedFor.
      const owner = botOwner.get(String(b.address ?? '').toLowerCase())
      if (owner && owner !== auth.signer && !(await agentApprovedFor(b.address ?? '', auth.signer)))
        return json(res, 403, { error: 'account controlled by another key' })
    }
    // The paywall. Enforced here because this is where a strategy actually starts —
    // the client-side gate only hides the UI. A resume (deploy/reboot) does not come
    // through this route, so an expiring subscription never kills a bot mid-flight, it
    // just stops new ones being armed.
    //
    // Dev mode used to bypass the gate in the CLIENT only — the server had never heard of
    // it — so the owner got an unlocked Run button and a 402 the moment they pressed it.
    // Dev mode is already earned by verifying LB_PIN against this server, so the same PIN
    // is what proves it here. Deliberately scoped to the paywall alone: it is an
    // entitlement, not a key, and the agent-key ownership checks above still apply in full.
    const _operator = auth.admin || (!!LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN)
    if (!_operator && !subActive(b.address ?? '')) {
      return json(res, 402, { error: 'subscription required', subscribe: true })
    }
    const result = await startStrategy(b.type, b.args ?? [], b.agentKey ?? '', b.address ?? '', b.instance ?? '')
    return json(res, result.ok ? 200 : 400, result)
  }

  // ── POST /api/plan → what the bot WOULD do, without doing any of it ───────
  // Runs the real strategy with --plan: it performs its own setup (range resolution,
  // capital lookup, per-level sizing) and prints the resulting orders, then exits before
  // placing anything or moving any funds. The preview is the bot's own arithmetic, which
  // is the only version that cannot drift from what Run actually does.
  //
  // Same ownership check as /api/start, and deliberately NOT behind the paywall: it
  // places no orders, and someone deciding whether to subscribe should be able to see
  // what they would be getting.
  if (method === 'POST' && path === '/api/plan') {
    const b = await body(req)
    const auth = getAuth(req)
    if (!auth) return json(res, 401, { error: 'authentication required' })
    if (!auth.admin) {
      const agentAddr = agentAddrFromKey(b.agentKey ?? '')
      if (!agentAddr || agentAddr !== auth.signer) return json(res, 403, { error: 'preview with your own agent key' })
    }
    const script = SCRIPTS[b.type]
    if (!script) return json(res, 400, { error: 'unknown strategy' })
    const envKey = b.agentKey || process.env.WALLET_KEY
    if (!envKey) return json(res, 400, { error: 'Agent key not provided' })

    const plan = await runPlan(b.type, script, [...(b.address ? ['--address', b.address] : []), ...(b.args ?? [])], envKey)
    return json(res, 200, plan)
  }

  // ── paper portfolio bots ──────────────────────────────────────────────────
  // strategies/portfolio.js --paper <account>: the live bot, trading one of the owner's paper
  // accounts (src/paperexchange.js) instead of Hyperliquid. Paper users may have no wallet, so
  // these are authorised by the paper OWNER's secret (src/papersync.js), whose hash is the
  // owner; the bot's address is 0x + that hash. The secret travels as the bot's AGENT_KEY —
  // persisted encrypted like any key, never in argv or /api/status — and the bot signs with a
  // throwaway key. No subscription: nothing here can touch money. Capped per owner and in
  // total, since each is a process on the box that runs the live bots.
  if (method === 'POST' && path.startsWith('/api/paper/')) {
    const b = await body(req)
    const secret = String(b.secret ?? '')
    if (!/^[0-9a-f]{64}$/.test(secret)) return json(res, 400, { ok: false, error: 'bad owner' })
    const owner = '0x' + createHash('sha256').update(secret).digest('hex').slice(0, 40)
    const act = path.slice('/api/paper/'.length)
    const inst = String(b.instance ?? '').toUpperCase()
    // Any of the paper-capable bots; /portfolios sends none, and means its own.
    const type = String(b.type ?? 'portfolio')
    if (!PAPER_TYPES.has(type)) return json(res, 400, { ok: false, error: `${type} does not run on paper` })
    if (!/^[A-Z0-9_:@/.-]{0,60}$/.test(inst)) return json(res, 400, { ok: false, error: 'bad instance' })
    if (act === 'visibility') {
      const key = (owner + ':' + inst).toLowerCase()
      if (!pfRuns().some(r => r.key === key)) return json(res, 404, { ok: false, error: 'not running' })
      pfVisSet(key, !!b.public)
      return json(res, 200, { ok: true, public: !!b.public })
    }
    if (act === 'stop' || act === 'pause' || act === 'resume') {
      const r = act === 'stop' ? stopStrategy(type, owner, inst) : act === 'pause' ? pauseStrategy(type, owner, inst) : resumeStrategy(type, owner, inst)
      return json(res, r.ok ? 200 : 400, r)
    }
    if (act !== 'start' && act !== 'plan') return json(res, 404, { ok: false, error: 'not found' })
    const slot = String(b.slot ?? '')
    if (!/^[a-z0-9]{1,40}$/.test(slot)) return json(res, 400, { ok: false, error: 'bad paper account' })
    // The page's arguments, without any that would point the bot somewhere else.
    const raw = Array.isArray(b.args) ? b.args.map(String) : []
    const args = []
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '--paper' || raw[i] === '--address' || raw[i] === '--wallet') { i++; continue }
      args.push(raw[i])
    }
    args.push('--paper', slot)
    if (act === 'plan') return json(res, 200, await runPlan(type, SCRIPTS[type], ['--address', owner, ...args], secret))
    if (type === 'portfolio' && !/^[A-Z0-9_-]{1,40}$/.test(inst)) return json(res, 400, { ok: false, error: 'bad portfolio id' })
    const mine = Object.keys(procs).filter(k => k.split(':')[1] === owner.toLowerCase()).length
    const all = Object.values(procs).filter(p => (p.extraArgs ?? []).includes('--paper')).length
    if (mine >= PAPER_BOTS_PER_OWNER) return json(res, 429, { ok: false, error: `at most ${PAPER_BOTS_PER_OWNER} paper bots at once — stop one first` })
    if (all >= PAPER_BOTS_MAX) return json(res, 503, { ok: false, error: 'paper bots are full right now — try again later' })
    const r = await startStrategy(type, args, secret, owner, inst)
    return json(res, r.ok ? 200 : 400, { ...r, address: owner })
  }

  // ── POST /api/stop ────────────────────────────────────────────────────────
  if (method === 'POST' && path === '/api/stop') {
    const b = await body(req)
    if (!await requireOwner(req, res, b.address ?? '')) return
    const result = stopStrategy(b.type, b.address ?? '', b.instance ?? '')
    return json(res, result.ok ? 200 : 400, result)
  }

  // ── POST /api/restart ─────────────────────────────────────────────────────
  if (method === 'POST' && path === '/api/restart') {
    const b = await body(req)
    if (!await requireOwner(req, res, b.address ?? '')) return
    const result = await restartStrategy(b.type, b.address ?? '', b.instance ?? '')
    return json(res, result.ok ? 200 : 400, result)
  }

  if (method === 'POST' && path === '/api/pause') {
    const b = await body(req)
    if (!await requireOwner(req, res, b.address ?? '')) return
    const r = pauseStrategy(b.type, b.address ?? '', b.instance ?? '')
    return json(res, r.ok ? 200 : 400, r)
  }

  if (method === 'POST' && path === '/api/resume') {
    const b = await body(req)
    if (!await requireOwner(req, res, b.address ?? '')) return
    const r = resumeStrategy(b.type, b.address ?? '', b.instance ?? '')
    return json(res, r.ok ? 200 : 400, r)
  }

  // ── Grid Ladder: the panel's numbers, and stop / stop-and-close ──────────────
  // Start, pause and resume are the generic /api/start, /api/pause, /api/resume (type
  // "gridladder", instance "L<n>"). Stopping needs to say HOW, so the mode is written to the
  // bot's store first and the bot reads it when the SIGTERM arrives; a SIGTERM with no mode is
  // a deploy, after which the orders stay on the book.
  if (method === 'GET' && path === '/api/gridladder/status') {
    const addr = String(url.searchParams.get('address') ?? '').toLowerCase()
    if (!await requireOwner(req, res, addr)) return
    return json(res, 200, { bots: await gridLadderBots(addr) })
  }
  if (method === 'POST' && path === '/api/gridladder/stop') {
    const b = await body(req)
    const addr = String(b.address ?? '').toLowerCase()
    if (!await requireOwner(req, res, addr)) return
    const mode = b.mode === 'close' ? 'close' : 'stop'
    const inst = String(b.instance ?? '')
    const p = procs[procKey('gridladder', addr, inst)]
    if (!p) return json(res, 400, { error: 'not running' })
    const { ladderKey } = await gridStoreMod()
    const a = parseArgsList(p.extraArgs)
    ;(await gridDb()).setControl(ladderKey(a.network || 'testnet', a.vault || addr, a.bot || inst.replace(/\D/g, '')), mode)
    if (p.paused) { try { p.proc.kill('SIGUSR2'); p.paused = false } catch {} }
    return json(res, 200, stopStrategy('gridladder', addr, inst))
  }

  // ── GET /api/portfolios/live — every PUBLIC running portfolio, no addresses ──
  if (method === 'GET' && path === '/api/portfolios/live') {
    const runs = pfRuns().filter(r => r.isPublic)
    const px = await pfMids(pfDexes(runs))
    const list = runs
      .map(r => publicRun({ pid: r.pid, state: r.state, args: r.args, paused: r.paused, text: pfLogText(r.addr, r.inst, r.state.startedAt), px }))
      .sort((a, b) => (b.ret ?? -1) - (a.ret ?? -1))
    return json(res, 200, { ok: true, runs: list })
  }
  // ── GET /api/portfolios/live/:pid — one run in full (a long curve, its recent actions) ──
  if (method === 'GET' && path.startsWith('/api/portfolios/live/')) {
    const pid = path.slice('/api/portfolios/live/'.length)
    const r = pfRuns().find(x => x.pid === pid)
    if (!r || !r.isPublic) return json(res, 404, { ok: false, error: 'not found' })
    return json(res, 200, { ok: true, run: publicRun({ pid: r.pid, state: r.state, args: r.args, paused: r.paused, text: pfLogText(r.addr, r.inst, r.state.startedAt), px: await pfMids(pfDexes([r])), full: true }) })
  }
  // ── POST /api/portfolios/mine/:pid — its OWNER opens their run, public or not ──
  // Proven the way Pause is: a real account by its sign-in, a paper one by its secret. Money
  // figures and fills are included (it is theirs).
  if (method === 'POST' && path.startsWith('/api/portfolios/mine/')) {
    const pid = path.slice('/api/portfolios/mine/'.length)
    const b = await body(req)
    let owner = ''
    if (b.secret != null) {
      if (!/^[0-9a-f]{64}$/.test(String(b.secret))) return json(res, 400, { ok: false, error: 'bad owner' })
      owner = '0x' + createHash('sha256').update(String(b.secret)).digest('hex').slice(0, 40)
    } else {
      if (!await requireOwner(req, res, b.address ?? '')) return
      owner = String(b.address ?? '').toLowerCase()
    }
    const r = pfRuns().find(x => x.pid === pid && x.addr === owner.toLowerCase())
    if (!r) return json(res, 404, { ok: false, error: 'not found' })
    return json(res, 200, { ok: true, run: publicRun({ pid: r.pid, state: r.state, args: r.args, paused: r.paused, text: pfLogText(r.addr, r.inst, r.state.startedAt), px: await pfMids(pfDexes([r])), full: true, owner: true }) })
  }
  // ── POST /api/portfolio/visibility — the owner shows or hides a real-money run ──
  if (method === 'POST' && path === '/api/portfolio/visibility') {
    const b = await body(req)
    if (!await requireOwner(req, res, b.address ?? '')) return
    const key = (String(b.address ?? '') + ':' + String(b.instance ?? '').toUpperCase()).toLowerCase()
    if (!pfRuns().some(r => r.key === key)) return json(res, 404, { ok: false, error: 'not running' })
    pfVisSet(key, !!b.public)
    return json(res, 200, { ok: true, public: !!b.public })
  }

  // ── GET /api/status?address=0x... ─────────────────────────────────────────
  if (method === 'GET' && path === '/api/status') {
    const addr = url.searchParams.get('address') || ''
    return json(res, 200, getStatus(addr))
  }

  // ── GET /api/status/all  → { "0xaddr": ["grid","dca",...] } ───────────────
  // Answers for the addresses NAMED (?addrs=a,b,…, at most 50), never the whole list without
  // the operator's PIN or token: that list was every wallet running real-money bots here, and a
  // scripted scan on 2026-11-12 read it to choose its targets.
  if (method === 'GET' && path === '/api/status/all') {
    const auth = getAuth(req)
    const operator = (auth?.admin) || (!!LB_PIN && pinMatches(req.headers['x-lb-pin'] || url.searchParams.get('pin') || ''))
    const named = new Set(String(url.searchParams.get('addrs') ?? '').toLowerCase().split(',').filter(a => /^0x[0-9a-f]{40}$/.test(a)).slice(0, 50))
    if (!operator && !named.size) return json(res, 200, {})
    const out = {}
    for (const [key, p] of Object.entries(procs)) {
      const [type, addr] = key.split(':')
      if (!operator && !named.has(addr)) continue
      if (!out[addr]) out[addr] = []
      out[addr].push(p.instance ? `${type}:${p.instance}` : type)
    }
    return json(res, 200, out)
  }

  // ── GET /api/wins?address=0x...          → all strategies ─────────────────
  // ── GET /api/wins/:type?address=0x...    → one strategy ───────────────────
  if (method === 'GET' && path.startsWith('/api/wins')) {
    const addr  = url.searchParams.get('address') || ''
    if (!await requireOwner(req, res, addr)) return
    const parts = path.split('/').filter(Boolean)   // ['api','wins','type'?]
    if (parts.length >= 3) return json(res, 200, readWins(parts[2], addr))
    return json(res, 200, readAllWins(addr))
  }

  // ── GET /api/history/:type?address=0x...                  → list log files ─
  // ── GET /api/history/:type/:filename?address=0x...         → read one file ──
  if (method === 'GET' && path.startsWith('/api/history/')) {
    const addr  = url.searchParams.get('address') || ''
    if (!await requireOwner(req, res, addr)) return
    const parts = path.split('/').filter(Boolean)   // ['api','history','type','file'?]
    const type  = parts[2]
    if (!type) return json(res, 400, { error: 'missing type' })
    if (parts[3]) {
      const content = readLogFile(type, addr, parts[3])
      if (!content) return json(res, 404, { error: 'not found' })
      return text(res, 200, content)
    }
    return json(res, 200, logFiles(type, addr))
  }

  // ── GET /api/logs/:type?address=0x...  → SSE live stream ─────────────────
  if (method === 'GET' && path.startsWith('/api/logs/')) {
    const type = path.split('/')[3]
    const addr = url.searchParams.get('address') || ''
    const inst = url.searchParams.get('instance') || ''
    if (!type) return json(res, 400, { error: 'missing type' })
    if (!await requireOwner(req, res, addr, url.searchParams.get('token'))) return

    res.writeHead(200, {
      ...CORS,
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection':    'keep-alive',
    })

    const key = procKey(type, addr, inst)

    // Replay buffer to late subscriber
    for (const line of (procs[key]?.buffer ?? [])) {
      res.write(`data: ${JSON.stringify({ line })}\n\n`)
    }

    if (!subs[key]) subs[key] = new Set()
    subs[key].add(res)

    req.on('close', () => { subs[key]?.delete(res) })
    return
  }

  // ── GET /api/leaderboard  → return saved extra addresses ─────────────────
  // ── GET /api/leaderboard/paper → the simulated board ─────────────────────
  if (method === 'GET' && path === '/api/leaderboard/paper') {
    const isAdmin = !!LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    const rows = lbPaperRead()
      .filter(r => isAdmin || !r.hidden)         // the same rule as the real board
      .map(({ secret, ...pub }) => pub)          // never leak the update secrets
      .sort((a, b) => (b.pnl ?? 0) - (a.pnl ?? 0))
    return json(res, 200, { rows, simulated: true, updatedAt: Date.now() })
  }

  // ── POST /api/leaderboard/paper/hide { name, hidden } → dev-only, like the real board ──
  if (method === 'POST' && path === '/api/leaderboard/paper/hide') {
    if (!LB_PIN) return json(res, 503, { error: 'admin PIN not configured' })
    if ((req.headers['x-lb-pin'] ?? '') !== LB_PIN) return json(res, 403, { error: 'forbidden' })
    const b = await body(req)
    const name = lbCleanName(b.name)
    const list = lbPaperRead()
    const i = list.findIndex(e => (e.name ?? '').toLowerCase() === name.toLowerCase())
    if (i < 0) return json(res, 404, { error: 'not on the paper board' })
    list[i] = { ...list[i], hidden: !!b.hidden }
    lbPaperWrite(list)
    return json(res, 200, { ok: true, name: list[i].name, hidden: !!b.hidden })
  }

  // ── GET /api/leaderboard/paper/one?name=..[&since=ts] → one account + its trades ──
  // What a visitor reads, and what a copy bot follows. `since` returns only newer fills, so a
  // bot polling every 30s transfers almost nothing. Hidden accounts are withheld like any row.
  if (method === 'GET' && path === '/api/leaderboard/paper/one') {
    const name  = lbCleanName(url.searchParams.get('name') ?? '')
    const since = Number(url.searchParams.get('since') ?? 0) || 0
    if (!name) return json(res, 400, { error: 'name required' })
    // An Agent Arena agent: run by serve-prod (the Agent Arena runner), which writes its board row and
    // trades to data/agents/board.json. Answered from there so a copy bot can follow one — asked:
    // "make the agents copy-tradeable from the paper leaderboard". Nobody can post a "(agent)" row.
    if (isAgentName(name)) {
      let board = null
      try { board = JSON.parse(readFileSync(AGENTS_BOARD_FILE, 'utf8')) } catch {}
      // Unknown is not "none": no file yet is a 503 the bot retries, not a 404 that reads as gone.
      if (!board) return json(res, 503, { error: 'agents not running yet' })
      const a = (board.agents ?? []).find(x => !x.hidden && (x.row?.name ?? '').toLowerCase() === name.toLowerCase())
      if (!a) return json(res, 404, { error: 'no such paper account' })
      return json(res, 200, { ok: true, row: a.row, fills: (a.fills ?? []).filter(f => f.time > since), simulated: true, agent: true })
    }
    const isAdmin = !!LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    const row = lbPaperRead().find(r => (r.name ?? '').toLowerCase() === name.toLowerCase())
    if (!row || (row.hidden && !isAdmin)) return json(res, 404, { error: 'no such paper account' })
    const { secret, ...pub } = row
    const fills = paperFillsRead(row.name).filter(f => f.time > since)
    return json(res, 200, { ok: true, row: pub, fills, simulated: true })
  }

  // ── POST /api/leaderboard/paper { name, secret?, equity, pnl, trades, wins } ──
  // Self-reported simulated results. Clamped to sane ranges so a bad payload
  // can't wreck the board's rendering, but the figures are NOT verifiable.
  if (method === 'POST' && path === '/api/leaderboard/paper') {
    const ip = clientIp(req)
    if (!lbPaperAllowed(ip)) return json(res, 429, { error: 'too many submissions, try later' })

    const b    = await body(req)
    const name = lbCleanName(b.name)
    if (name.length < 2) return json(res, 400, { error: 'name must be at least 2 characters' })
    if (/^0x[0-9a-fA-F]{6,}/.test(name)) return json(res, 400, { error: 'name cannot look like an address' })

    const num = (v, lo, hi) => {
      const n = parseFloat(v)
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0
    }
    // Sanitize the open-position list so the board's expandable detail can render
    // the same way the real one does. Everything is clamped and re-stringified —
    // nothing the client sends is echoed back raw.
    const positions = Array.isArray(b.positions) ? b.positions.slice(0, 20).map(ap => {
      const p = ap?.position ?? {}
      const coin = String(p.coin ?? '').slice(0, 24)
      if (!/^[A-Za-z0-9:#+._-]{1,24}$/.test(coin)) return null
      return { position: {
        coin,
        szi:            String(num(p.szi, -1e12, 1e12)),
        entryPx:        String(num(p.entryPx, 0, 1e12)),
        positionValue:  String(num(p.positionValue, 0, 1e12)),
        unrealizedPnl:  String(num(p.unrealizedPnl, -1e12, 1e12)),
        liquidationPx:  p.liquidationPx == null ? null : String(num(p.liquidationPx, 0, 1e12)),
        returnOnEquity: String(num(p.returnOnEquity, -1e6, 1e6)),
        leverage: { type: p.leverage?.type === 'isolated' ? 'isolated' : 'cross',
                    value: Math.round(num(p.leverage?.value, 1, 100)) || 1 },
      } }
    }).filter(Boolean) : []

    // The same detail a real row carries — asked for: "make paper account leaderboard section
    // exactly the same as the real". Every field is clamped or re-typed; nothing the client
    // sends is echoed back raw, and none of it is verifiable (it is simulated on the device).
    const openOrders = Array.isArray(b.openOrders) ? b.openOrders.slice(0, 50).map(o => {
      const coin = String(o?.coin ?? '').slice(0, 24)
      if (!/^[A-Za-z0-9:#@+._-]{1,24}$/.test(coin)) return null
      const type = ['Limit', 'Take Profit Market', 'Stop Market'].includes(o?.orderType) ? o.orderType : 'Limit'
      return {
        coin, side: o?.side === 'B' ? 'B' : 'A',
        sz: String(num(o?.sz, 0, 1e12)), limitPx: String(num(o?.limitPx, 0, 1e12)),
        orderType: type, tif: type === 'Limit' ? 'Gtc' : null,
        triggerPx: String(num(o?.triggerPx, 0, 1e12)),
        triggerCondition: type === 'Take Profit Market' ? 'Take Profit' : type === 'Stop Market' ? 'Stop Loss' : 'N/A',
        reduceOnly: !!o?.reduceOnly, timestamp: Math.round(num(o?.timestamp, 0, 1e14)),
      }
    }).filter(Boolean) : []
    // The account's own trades, so it can be visited and followed. Same clamping rule as
    // everything else here: re-typed field by field, nothing echoed back raw.
    const fills = Array.isArray(b.fills) ? b.fills.slice(0, 60).map(f => {
      const coin = String(f?.coin ?? '').slice(0, 24)
      if (!/^[A-Za-z0-9:#@+._-]{1,24}$/.test(coin)) return null
      const tid = String(f?.tid ?? '').slice(0, 32)
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(tid)) return null
      const time = Math.round(num(f?.time, 0, 1e14))
      if (!time) return null
      return {
        coin, tid, time,
        side: f?.side === 'B' ? 'B' : 'A',
        px: String(num(f?.px, 0, 1e12)), sz: String(num(f?.sz, 0, 1e12)),
        closedPnl: String(num(f?.closedPnl, -1e12, 1e12)), fee: String(num(f?.fee, -1e9, 1e9)),
        // Needed to tell an open from a close; null when the client did not send it.
        startPosition: f?.startPosition == null ? null : String(num(f.startPosition, -1e12, 1e12)),
        dir: String(f?.dir ?? '').slice(0, 24),
      }
    }).filter(Boolean) : []
    const tr = b.track && typeof b.track === 'object' ? b.track : null
    const optNum = (v, lo, hi) => (v == null || !Number.isFinite(parseFloat(v))) ? null : num(v, lo, hi)
    const track = tr ? {
      trades: Math.round(num(tr.trades, 0, 1e7)), wins: Math.round(num(tr.wins, 0, 1e7)), losses: Math.round(num(tr.losses, 0, 1e7)),
      grossWin: num(tr.grossWin, 0, 1e12), grossLoss: num(tr.grossLoss, 0, 1e12),
      profitFactor: optNum(tr.profitFactor, 0, 1e9), noLosses: !!tr.noLosses,
      openLoss: num(tr.openLoss, 0, 1e12), profitFactorOpen: optNum(tr.profitFactorOpen, 0, 1e9),
      avgWin: optNum(tr.avgWin, 0, 1e12), avgLoss: optNum(tr.avgLoss, 0, 1e12),
      expectancy: optNum(tr.expectancy, -1e12, 1e12),
      best: optNum(tr.best, -1e12, 1e12), worst: optNum(tr.worst, -1e12, 1e12),
      tradingDays: Math.round(num(tr.tradingDays, 0, 1e5)),
      firstTradeAt: optNum(tr.firstTradeAt, 0, 1e14), lastFillAt: optNum(tr.lastFillAt, 0, 1e14),
      pnl7d: optNum(tr.pnl7d, -1e12, 1e12), pnl30d: optNum(tr.pnl30d, -1e12, 1e12),
      maxDrawdown: tr.maxDrawdown && typeof tr.maxDrawdown === 'object' ? {
        usd: num(tr.maxDrawdown.usd, 0, 1e12), pct: optNum(tr.maxDrawdown.pct, 0, 100),
      } : null,
    } : null
    if (track && track.wins > track.trades) track.wins = track.trades

    const row = {
      name,
      equity:  num(b.equity, 0, 1e12),
      pnl:     num(b.pnl,   -1e12, 1e12),
      trades:  Math.round(num(b.trades, 0, 1e6)),
      wins:    Math.round(num(b.wins,   0, 1e6)),
      unrealizedPnl: num(b.unrealizedPnl, -1e12, 1e12),
      realizedPnl:   num(b.realizedPnl,   -1e12, 1e12),
      volume:        num(b.volume, 0, 1e12),
      healthPct:     num(b.healthPct, 0, 100),
      positions,
      openOrders,
      track,
      updated: Date.now(),
    }
    if (row.wins > row.trades) row.wins = row.trades

    const list = lbPaperRead()
    const i    = list.findIndex(e => e.name.toLowerCase() === name.toLowerCase())

    // Only after the ownership check below — a stranger must not be able to append trades to
    // someone else's account. Done inside each branch.
    if (i >= 0) {
      // Existing name — only the holder of the original secret may update it.
      const given = String(b.secret ?? '')
      const want  = String(list[i].secret ?? '')
      const ok = given.length === want.length && given.length > 0 &&
        timingSafeEqual(Buffer.from(given), Buffer.from(want))
      if (!ok) return json(res, 403, { error: 'that name is taken — pick another' })
      list[i] = { ...list[i], ...row }
      lbPaperWrite(list)
      paperFillsMerge(name, fills)
      return json(res, 200, { ok: true, updated: true })
    }

    if (list.length >= LB_PAPER_MAX) return json(res, 507, { error: 'paper board full' })
    const secret = randomBytes(16).toString('hex')
    list.push({ ...row, secret, created: Date.now() })
    lbPaperWrite(list)
    paperFillsMerge(name, fills)
    return json(res, 200, { ok: true, added: true, secret })
  }

  if (method === 'GET' && path === '/api/leaderboard') {
    const addrs = existsSync(LEADERBOARD_FILE)
      ? JSON.parse(readFileSync(LEADERBOARD_FILE, 'utf8'))
      : []
    // Hidden accounts are withheld from everyone EXCEPT a PIN-holder, who gets them
    // flagged so the dev UI can show and un-hide them. Filtering client-side instead
    // would leave the addresses sitting in a public response, which is not hidden.
    const hidden = new Set(lbReadHidden())
    if (!hidden.size) return json(res, 200, addrs)
    const isAdmin = LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    if (isAdmin) return json(res, 200, addrs.map(e => hidden.has(String(e.addr).toLowerCase()) ? { ...e, hidden: true } : e))
    return json(res, 200, addrs.filter(e => !hidden.has(String(e.addr).toLowerCase())))
  }

  // ── GET /api/leaderboard/stats → pre-computed rows (no client fan-out) ────
  if (method === 'GET' && path === '/api/leaderboard/stats') {
    const s = lbReadStats()
    const listed = new Set(lbReadList().map(e => e.addr.toLowerCase()))
    const hidden  = new Set(lbReadHidden())
    const isAdmin = LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    const rows = Object.values(s.rows ?? {})
      .filter(r => listed.has(r.addr.toLowerCase()))   // never serve a de-listed account
      // Hidden rows are withheld unless the caller holds the PIN, in which case they come
      // back flagged so the dev board can render them as hidden rather than omit them.
      .filter(r => isAdmin || !hidden.has(r.addr.toLowerCase()))
      .map(r => hidden.has(r.addr.toLowerCase()) ? { ...r, hidden: true } : r)
      // drop internal accumulators/cursors — `windows` in particular is large
      .map(({ lastFillTs, lastFundingTs, lastLedgerTs, windows, holds, fees, volume, funding, dexes, dexSweepAt, ...row }) => row)
      .sort((a, b) => b.accountValue - a.accountValue)
    return json(res, 200, { updatedAt: s.updatedAt ?? 0, rows })
  }

  // ── GET /api/pulse/volume → recorded exchange volume, for the fee chart ────
  // Public and cheap: one file read. `since` lets the UI say how far back the record
  // actually goes rather than implying the chart covers all of Hyperliquid's history.
  if (method === 'GET' && path === '/api/pulse/volume') {
    const points = volRead()
    return json(res, 200, { since: points[0]?.[0] ?? 0, points })
  }

  // ── POST /api/bug-report { message, diag } → append to bug-reports.json ────
  // Public (no auth): early-beta feedback channel from the in-app "Report a Bug"
  // sheet. Rate-limited per IP, size-capped, and it stores no keys/addresses —
  // only the lightweight diagnostics the client chose to attach.
  // ── POST /api/error → record an uncaught client error (telemetry) ────────────
  if (method === 'POST' && path === '/api/error') {
    const ip = clientIp(req)
    if (!errAllowed(ip)) return json(res, 200, { ok: true })   // silently drop floods
    const b = await body(req)
    const message = String(b.message ?? '').trim().slice(0, 500)
    if (!message) return json(res, 400, { error: 'empty' })
    recordError({
      message,
      kind:   String(b.kind ?? 'error').slice(0, 20),
      stack:  String(b.stack ?? '').slice(0, 2000),
      url:    String(b.url ?? '').slice(0, 200),
      ua:     String(b.ua ?? '').slice(0, 300),
      screen: String(b.screen ?? '').slice(0, 20),
      lang:   String(b.lang ?? '').slice(0, 8),
      at:     Date.now(),
    })
    return json(res, 200, { ok: true })
  }

  // ── GET /api/errors → read back what POST /api/error collects (OWNER-ONLY) ───
  // Same gate as /api/challenge/audit: ADMIN_TOKEN bearer, or LB_PIN by header or
  // ?pin= query. The query form is the point — it opens in a phone browser, which
  // is where a rate-limit episode actually gets noticed. Newest-seen first.
  //   /api/errors?pin=…&kind=ratelimit
  if (method === 'GET' && path === '/api/errors') {
    const tok    = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '')
    const pin    = req.headers['x-lb-pin'] || url.searchParams.get('pin') || ''
    const authed = (ADMIN_TOKEN && tok === ADMIN_TOKEN) || (LB_PIN && pin === LB_PIN)
    if (!authed) return json(res, 403, { error: 'forbidden' })
    let map = {}
    try { if (existsSync(ERR_FILE)) map = JSON.parse(readFileSync(ERR_FILE, 'utf8')) } catch {}
    if (!map || typeof map !== 'object') map = {}
    const kind  = String(url.searchParams.get('kind') || '')
    const limit = Math.min(parseInt(url.searchParams.get('limit'), 10) || 100, 500)
    const entries = Object.entries(map)
      .map(([message, v]) => ({ message, ...v }))
      .filter(e => !kind || e.kind === kind)
      .sort((a, b) => (b.last || 0) - (a.last || 0))
    return json(res, 200, { total: entries.length, entries: entries.slice(0, limit) })
  }

  if (method === 'POST' && path === '/api/bug-report') {
    const ip = clientIp(req)
    if (!bugReportAllowed(ip)) return json(res, 429, { error: 'too many reports, try later' })
    const b = await body(req)
    const message = String(b.message ?? '').trim().slice(0, 4000)
    if (!message) return json(res, 400, { error: 'empty message' })
    const diag = (b && typeof b.diag === 'object' && b.diag) ? b.diag : {}
    const entry = { message, diag, ip, receivedAt: new Date().toISOString() }
    try {
      let list = []
      try { if (existsSync(BUG_FILE)) list = JSON.parse(readFileSync(BUG_FILE, 'utf8')) } catch {}
      if (!Array.isArray(list)) list = []
      list.push(entry)
      if (list.length > 2000) list = list.slice(-2000)
      writeFileSync(BUG_FILE, JSON.stringify(list, null, 2))
      console.log(`[bug] report received (${message.length} chars) tab=${diag.tab || '?'} lang=${diag.lang || '?'}`)
      return json(res, 200, { ok: true })
    } catch (e) {
      console.error('[bug] save failed:', e.message)
      return json(res, 500, { error: 'save failed' })
    }
  }

  // ── GET /api/bug-reports → the bug inbox, operator only ───────────────────
  // Reports used to be write-only: they landed in bug-reports.json and the only way to
  // read one was to SSH into the box. Seven of them sat unread.
  if (method === 'GET' && path === '/api/bug-reports') {
    const isAdmin = LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    if (!isAdmin) return json(res, 403, { error: 'forbidden' })
    try {
      let list = []
      try { if (existsSync(BUG_FILE)) list = JSON.parse(readFileSync(BUG_FILE, 'utf8')) } catch {}
      if (!Array.isArray(list)) list = []
      // Reports predate having an id. Backfill once so a status can name one — an index
      // would not survive the 2,000-report trim, which shifts every entry along.
      let added = false
      for (const e of list) {
        if (e && !e.id) { e.id = Math.random().toString(36).slice(2, 10) + Date.parse(e.receivedAt ?? 0).toString(36); added = true }
      }
      if (added) { try { writeFileSync(BUG_FILE, JSON.stringify(list, null, 2)) } catch {} }
      // The reporter's IP is not part of reading a bug, same as for bot submissions.
      return json(res, 200, list.map(({ ip, ...rest }) => rest).reverse())
    } catch (e) {
      return json(res, 500, { error: 'read failed' })
    }
  }

  // ── POST /api/bug-report-status { id, status } → mark one handled ─────────
  if (method === 'POST' && path === '/api/bug-report-status') {
    const isAdmin = LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    if (!isAdmin) return json(res, 403, { error: 'forbidden' })
    const b = await body(req)
    const status = ['new', 'done'].includes(b.status) ? b.status : null
    if (!status || !b.id) return json(res, 400, { error: 'bad request' })
    try {
      let list = []
      try { if (existsSync(BUG_FILE)) list = JSON.parse(readFileSync(BUG_FILE, 'utf8')) } catch {}
      if (!Array.isArray(list)) list = []
      const row = list.find(x => x && x.id === b.id)
      if (!row) return json(res, 404, { error: 'not found' })
      row.status = status
      writeFileSync(BUG_FILE, JSON.stringify(list, null, 2))
      return json(res, 200, { ok: true })
    } catch (e) {
      return json(res, 500, { error: 'save failed' })
    }
  }

  // ── POST /api/bot-submit { name, code, config, author } → offer a device bot ──
  // Open to anyone, rate-limited, and capped: a bot file that will not fit in 64KB is not
  // a bot file. The code is never parsed, imported or executed here.
  if (method === 'POST' && path === '/api/bot-submit') {
    const ip = clientIp(req)
    if (!submitAllowed(ip)) return json(res, 429, { error: 'too many submissions, try later' })
    const b = await body(req)
    const code = String(b.code ?? '')
    if (!code.trim()) return json(res, 400, { error: 'no code' })
    if (code.length > 64_000) return json(res, 413, { error: 'file too large' })
    const entry = {
      id: Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
      name: String(b.name ?? 'Untitled').trim().slice(0, 80),
      note: String(b.note ?? '').trim().slice(0, 1000),
      author: String(b.author ?? '').trim().slice(0, 64),
      config: (b && typeof b.config === 'object' && b.config) ? b.config : {},
      code,
      status: 'new',
      ip,
      receivedAt: new Date().toISOString(),
    }
    try {
      const list = loadSubmissions()
      list.push(entry)
      writeFileSync(SUBMIT_FILE, JSON.stringify(list.slice(-500), null, 2))
      console.log(`[submit] bot "${entry.name}" from ${entry.author || 'anon'} (${code.length} chars)`)
      return json(res, 200, { ok: true, id: entry.id })
    } catch (e) {
      console.error('[submit] save failed:', e.message)
      return json(res, 500, { error: 'save failed' })
    }
  }

  // ── GET /api/bot-submissions → the queue, operator only ───────────────────
  if (method === 'GET' && path === '/api/bot-submissions') {
    const isAdmin = LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    if (!isAdmin) return json(res, 403, { error: 'forbidden' })
    // The IP is kept for rate limiting, not for reading: it is somebody's address and the
    // review does not need it.
    return json(res, 200, loadSubmissions().map(({ ip, ...rest }) => rest).reverse())
  }

  // ── POST /api/bot-submission-status { id, status } → mark one reviewed ────
  if (method === 'POST' && path === '/api/bot-submission-status') {
    const isAdmin = LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    if (!isAdmin) return json(res, 403, { error: 'forbidden' })
    const b = await body(req)
    const status = ['new', 'kept', 'declined'].includes(b.status) ? b.status : null
    if (!status || !b.id) return json(res, 400, { error: 'bad request' })
    try {
      const list = loadSubmissions()
      const row = list.find(x => x.id === b.id)
      if (!row) return json(res, 404, { error: 'not found' })
      row.status = status
      writeFileSync(SUBMIT_FILE, JSON.stringify(list, null, 2))
      return json(res, 200, { ok: true })
    } catch (e) {
      return json(res, 500, { error: 'save failed' })
    }
  }

  // ── GET /api/chat?since=<ts> → recent global-chat messages (or new ones since ts) ──
  if (method === 'GET' && path === '/api/chat') {
    const since = parseInt(url.searchParams.get('since') || '0') || 0
    const all   = loadChat()
    const messages = since ? all.filter(m => m.ts > since) : all.slice(-80)
    // Only deletions the caller has not already applied. A full load needs none: the
    // messages are simply absent from the file it just received.
    const deleted = since ? loadChatTombs().filter(x => Number(x.ts) > since).map(x => x.id) : []
    return json(res, 200, { messages, deleted, now: Date.now() })
  }
  // ── POST /api/chat { name, text, addr?, img?, sticker? } → append a message ──
  if (method === 'POST' && path === '/api/chat') {
    const ip = clientIp(req)
    if (!chatAllowed(ip)) return json(res, 429, { error: 'slow down — too many messages' })
    const b    = await body(req)
    const text = _chatClean(b.text).slice(0, 280)
    // A name we do not know is dropped rather than stored: the set in src/stickers.js is
    // closed, and the client draws nothing for anything outside it, so a message carrying
    // one would be a blank row forever.
    const sticker = isSticker(b.sticker) ? b.sticker : null

    let img = null
    if (b.img != null && b.img !== '') {
      // The client's canvas re-encode has exactly one output, so the chat takes exactly one
      // format. Accepting a png here would mean writing bytes nothing re-drew into a
      // directory the web server hands to every visitor, and the message would have been
      // "could not read that image" for a file that was perfectly readable.
      if (!isImageDataUrl(b.img) || !String(b.img).startsWith('data:image/jpeg;base64,'))
        return json(res, 400, { error: 'expected a jpeg data url' })
      if (dataUrlBytes(b.img) > CHAT_IMG_MAX_BYTES) return json(res, 413, { error: 'image too large' })
      if (!chatImgAllowed(ip)) return json(res, 429, { error: 'too many images — try again later' })
      img = saveChatImg(b.img)
      if (!img) return json(res, 400, { error: 'could not read that image' })
    }

    // A picture or a sticker IS a message — "here is the chart" needs no caption.
    if (!text && !img && !sticker) return json(res, 400, { error: 'empty message' })

    const name = _chatClean(b.name).slice(0, 24) || 'anon'
    // An address shown beside a message is one its sender PROVED: a session signed by that
    // wallet, or by an agent key Hyperliquid lists as approved for it. It used to be taken on
    // trust, and a scripted scan posted "test" under one of the owner's wallets. Unproven, the
    // message still goes out — without an address.
    let addr = isAddr(b.addr) ? String(b.addr).toLowerCase() : null
    if (addr) {
      const auth = getAuth(req)
      const ok = !!auth && (auth.admin || auth.signer === addr || await agentApprovedFor(addr, auth.signer))
      if (!ok) addr = null
    }
    const msg  = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, addr, text, img, sticker, ts: Date.now() }
    let list = loadChat()
    list.push(msg)
    if (list.length > 300) list = list.slice(-300)
    saveChat(list)
    // Only when one arrived: the messages this push dropped off the end may have carried
    // pictures, and that is the moment their files stop being referenced.
    if (img) sweepChatImgs(list)
    return json(res, 200, { ok: true, message: msg })
  }

  // ── POST /api/chat/remove { id } → delete one message (OPERATOR ONLY) ──────
  // Same gate as the other moderation routes: the LB_PIN that dev mode is already earned
  // with, or an ADMIN_TOKEN bearer. Deliberately not something a message's own author can
  // do — chat has no accounts, so "mine" would mean whatever name the client claimed.
  if (method === 'POST' && path === '/api/chat/remove') {
    const tok    = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '')
    const pin    = req.headers['x-lb-pin'] || ''
    const authed = (ADMIN_TOKEN && tok === ADMIN_TOKEN) || (LB_PIN && pin === LB_PIN)
    if (!authed) return json(res, 403, { error: 'forbidden' })
    const b  = await body(req)
    const id = String(b.id ?? '').slice(0, 40)
    if (!id) return json(res, 400, { error: 'missing id' })
    const list = loadChat()
    const keep = list.filter(m => m.id !== id)
    if (keep.length === list.length) return json(res, 200, { ok: true, removed: 0 })
    saveChat(keep)
    // Deleting a message takes its picture off the disk too, not just off the screen.
    sweepChatImgs(keep)
    const tombs = loadChatTombs()
    tombs.push({ id, ts: Date.now() })
    saveChatTombs(tombs)
    console.log(`[chat] removed message ${id}`)
    return json(res, 200, { ok: true, removed: 1 })
  }

  // ── GET /api/referral/count?code=XXXX → how many wallets joined via this code ──
  if (method === 'GET' && path === '/api/referral/count') {
    const code = url.searchParams.get('code') || ''
    if (!REF_CODE_RE.test(code)) return json(res, 200, { count: 0 })
    const refs = loadRefs()
    const n = Array.isArray(refs[code]?.addrs) ? refs[code].addrs.length : 0
    return json(res, 200, { count: n })
  }

  // ── GET /api/challenge → config + board (+ winner once the deadline passes) ──
  if (method === 'GET' && path === '/api/challenge') {
    const now   = Date.now()
    const board = chalBoard(loadChal())
    const ended = now > CHALLENGE.end
    const winner = ended && board.length ? board[0] : null
    return json(res, 200, { config: CHALLENGE, now, ended, board: board.slice(0, 100), winner })
  }
  // ── POST /api/challenge/submit { id, name, netPnl } → keep this player's score ──
  if (method === 'POST' && path === '/api/challenge/submit') {
    const ip = clientIp(req)
    if (!chalAllowed(ip)) return json(res, 429, { error: 'slow down' })
    if (Date.now() > CHALLENGE.end) return json(res, 200, { ok: true, ended: true })
    const b = await body(req)
    const id = String(b.id || '')
    if (!REF_CODE_RE.test(id)) return json(res, 400, { error: 'bad id' })
    const name   = CHAL_NAME_RE.test(String(b.name || '')) ? String(b.name) : ('Player-' + id.slice(0, 4))
    const netPnl = Number(b.netPnl)
    // Scores are client-reported (paper is simulated) — keep them in a sane band so the board
    // can't be trivially blown up. Real anti-fraud is manual review before paying the winner.
    if (!Number.isFinite(netPnl) || netPnl > 1_000_000 || netPnl < -CHALLENGE.start) return json(res, 400, { error: 'implausible score' })
    // Live snapshot so the standings can show each player's positions + PnL breakdown when a
    // row is expanded — sanitized/clamped exactly like the paper leaderboard (nothing echoed raw).
    const num = (v, lo, hi) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0 }
    const positions = Array.isArray(b.positions) ? b.positions.slice(0, 20).map(ap => {
      const p = ap?.position ?? {}
      const coin = String(p.coin ?? '').slice(0, 24)
      if (!/^[A-Za-z0-9:#+._-]{1,24}$/.test(coin)) return null
      return { position: {
        coin,
        szi:            String(num(p.szi, -1e12, 1e12)),
        entryPx:        String(num(p.entryPx, 0, 1e12)),
        positionValue:  String(num(p.positionValue, 0, 1e12)),
        unrealizedPnl:  String(num(p.unrealizedPnl, -1e12, 1e12)),
        liquidationPx:  p.liquidationPx == null ? null : String(num(p.liquidationPx, 0, 1e12)),
        returnOnEquity: String(num(p.returnOnEquity, -1e6, 1e6)),
        leverage: { type: p.leverage?.type === 'isolated' ? 'isolated' : 'cross',
                    value: Math.round(num(p.leverage?.value, 1, 100)) || 1 },
      } }
    }).filter(Boolean) : []
    const snap = {
      equity:        num(b.equity, 0, 1e12),
      unrealizedPnl: num(b.unrealizedPnl, -1e12, 1e12),
      realizedPnl:   num(b.realizedPnl,   -1e12, 1e12),
      volume:        num(b.volume, 0, 1e12),
      healthPct:     num(b.healthPct, 0, 100),
      trades:        Math.round(num(b.trades, 0, 1e6)),
      wins:          Math.round(num(b.wins,   0, 1e6)),
      positions,
    }
    if (snap.wins > snap.trades) snap.wins = snap.trades
    const store = loadChal()
    const prev  = store[id] || {}
    // Store the player's CURRENT net PnL (live board) — ranking and the row must match what the
    // player sees in their own card, so this is the latest value, not a best-ever peak.
    store[id] = { ...prev, name, netPnl, snap, updatedAt: new Date().toISOString() }
    saveChal(store)
    // Private audit trail: the full fill log (sent only when it changed) + total funding, kept
    // out of the public board and used to verify a winning run. See GET /api/challenge/audit.
    if (Array.isArray(b.fills)) {
      const audit = loadChalAudit()
      audit[id] = { name, funding: _cNum(b.funding, -1e12, 1e12), fills: chalSanitizeFills(b.fills), updatedAt: new Date().toISOString() }
      saveChalAudit(audit)
    }
    return json(res, 200, { ok: true })
  }
  // ── POST /api/challenge/claim { id, addr } → record a wallet to be paid ──────
  if (method === 'POST' && path === '/api/challenge/claim') {
    const b = await body(req)
    const id = String(b.id || '')
    if (!REF_CODE_RE.test(id)) return json(res, 400, { error: 'bad id' })
    if (!isAddr(b.addr))       return json(res, 400, { error: 'invalid address' })
    // A player id is not a secret — it is on the public board — so whoever knew it could
    // rewrite the winner's payout wallet. The first claim stands; only the operator changes
    // one, and nobody claims after the round has closed.
    const pinHdr = req.headers['x-lb-pin'] ?? ''
    const byOperator = !!LB_PIN && pinHdr === LB_PIN
    if (pinHdr && !byOperator) return json(res, 403, { error: 'forbidden' })
    const store = loadChal()
    if (!store[id]) return json(res, 404, { error: 'no entry for this player' })
    if (!byOperator && Date.now() > CHALLENGE.end + 14 * 86400_000) return json(res, 403, { error: 'this round is closed' })
    if (!byOperator && store[id].addr && store[id].addr !== String(b.addr).toLowerCase())
      return json(res, 409, { error: 'a payout wallet is already set — contact us to change it' })
    store[id] = { ...store[id], addr: String(b.addr).toLowerCase(), claimedAt: new Date().toISOString() }
    saveChal(store)
    console.log(`[chal] claim: ${id} → ${String(b.addr).slice(0, 8)}… (netPnl ${store[id].netPnl})`)
    return json(res, 200, { ok: true })
  }

  // ── GET /api/challenge/audit?id=..&pin=..[&prices=0] → verify a player's run ──
  // OWNER-ONLY (LB_PIN header/query, or ADMIN_TOKEN bearer). Returns the player's full fill
  // log, a PnL reconciliation (does the claimed net PnL follow from the fills + funding +
  // unrealized?), and a per-fill price cross-check against real Hyperliquid candles. This is
  // the tool for reviewing a winner before paying — it can't PROVE simulated results, but it
  // catches fabricated numbers and impossible fill prices.
  if (method === 'GET' && path === '/api/challenge/audit') {
    const tok    = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '')
    const pin    = req.headers['x-lb-pin'] || url.searchParams.get('pin') || ''
    const authed = (ADMIN_TOKEN && tok === ADMIN_TOKEN) || (LB_PIN && pin === LB_PIN)
    if (!authed) return json(res, 403, { error: 'forbidden' })
    const id = String(url.searchParams.get('id') || '')
    if (!REF_CODE_RE.test(id)) return json(res, 400, { error: 'bad id' })
    const store = loadChal(), audit = loadChalAudit()
    const entry = store[id]
    if (!entry) return json(res, 404, { error: 'no entry for this player' })
    const a = audit[id] || {}
    const fills = Array.isArray(a.fills) ? a.fills : []
    const snap  = entry.snap || {}

    // Reconcile: net PnL should equal realized(Σ closedPnl) − fees(Σ fee) + funding + unrealized.
    const realized = fills.reduce((s, f) => s + (Number(f.closedPnl) || 0), 0)
    const fees     = fills.reduce((s, f) => s + (Number(f.fee) || 0), 0)
    const funding  = Number(a.funding) || 0
    const unreal   = Number(snap.unrealizedPnl) || 0
    const reconciled = realized - fees + funding + unreal
    const claimed    = Number(entry.netPnl) || 0
    const gap        = claimed - reconciled
    const reconcileOk = Math.abs(gap) <= Math.max(1, Math.abs(claimed) * 0.02)   // ±$1 or 2%

    // Per-fill price cross-check (skip with ?prices=0 to avoid the HL calls).
    let priceSummary = { checked: 0, flagged: 0, unverified: 0, skipped: true }
    let fillsOut = fills
    if (url.searchParams.get('prices') !== '0' && fills.length) {
      try {
        const { out, checked, flagged, unverified } = await chalPriceCheck(fills)
        priceSummary = { checked, flagged, unverified, skipped: false }
        fillsOut = fills.map(f => ({ ...f, price: out.get(f) || { ok: null } }))
      } catch (e) { priceSummary = { checked: 0, flagged: 0, unverified: fills.length, skipped: false, error: e.message } }
    }

    return json(res, 200, {
      id, name: entry.name, claimed, wallet: entry.addr || null, updatedAt: entry.updatedAt,
      reconcile: { claimed, reconciled, realized, fees, funding, unrealized: unreal, gap, ok: reconcileOk },
      prices: priceSummary,
      fillCount: fills.length,
      fills: fillsOut,
    })
  }

  // ── POST /api/leaderboard/join { addr } → self-serve add ──────────────────
  // It used to be called for every address the app looked up, not just for a wallet the
  // caller owns, and the server took that on trust. Now the caller must prove ownership (see
  // PROOF OF OWNERSHIP below). The per-IP rate limit, the 500 cap and the traded-or-funded
  // floor still apply on top of that.
  if (method === 'POST' && path === '/api/leaderboard/join') {
    const ip = clientIp(req)
    if (!lbJoinAllowed(ip)) return json(res, 429, { error: 'too many joins, try later' })

    const b = await body(req)
    if (!isAddr(b.addr)) return json(res, 400, { error: 'invalid address' })
    const key   = b.addr.toLowerCase()
    const jlog = (what) => console.log(`[lb] join ${key.slice(0, 10)}… ${what}`)

    // PROOF OF OWNERSHIP. A wallet joins only on its owner's word — asked for: "only connecting
    // should make a wallet appear in leaderboard. not just looking", then "require a signed
    // message to join", after a stranger's lookup put 0xEE98… on the board. Same three proofs
    // as /api/pfp: the operator PIN; an agent-key session Hyperliquid CURRENTLY lists as
    // approved for the address (how most people here join, with no wallet prompt); or a
    // personal_sign of lbJoinMessage from the address itself. Fails closed.
    const pinHdr = req.headers['x-lb-pin'] ?? ''
    const byOperator = !!LB_PIN && pinHdr === LB_PIN
    if (pinHdr && !byOperator) return json(res, 403, { error: 'forbidden' })
    const auth = byOperator ? null : getAuth(req)
    const byAgent = byOperator || (!!auth && (auth.admin || await agentApprovedFor(key, auth.signer)))
    if (!byAgent) {
      if (!b.signature) { jlog('refused: no proof of ownership'); return json(res, 401, { error: 'sign to join', needSignature: true }) }
      const ts = Number(b.ts ?? 0)
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 10 * 60 * 1000)
        return json(res, 400, { error: 'stale request — try again' })
      let signer
      try { signer = ethers.verifyMessage(lbJoinMessage(key, ts), String(b.signature)) }
      catch { return json(res, 400, { error: 'bad signature' }) }
      if (signer.toLowerCase() !== key) { jlog('refused: signature from another address'); return json(res, 403, { error: 'signature does not match that address' }) }
    }
    if (b.refBy) recordReferral(b.refBy, b.addr)   // attribute the invite that brought this wallet

    const list  = lbReadList()
    // Already listed. Say whether it is hidden: an owner pressing "Add me" on a row they hid
    // earlier needs to know it is there but not shown, not a bare "ok".
    // Every outcome is logged (jlog, above). "Why is this wallet not joining" had to be answered
    // by reading state files; this answers it from the pm2 log.
    if (list.some(e => e.addr.toLowerCase() === key))
      return json(res, 200, { ok: true, already: true, hidden: lbReadHidden().includes(key) })
    if (list.length >= LB_MAX) { jlog('refused: board full'); return json(res, 507, { error: 'leaderboard full' }) }

    // A wallet joins if it has EVER TRADED — at any balance, $0 included — or holds at least
    // $10 (funded, not traded yet). Asked for: "allow even $0 wallets, since it can be an old
    // forgotten wallet with good history data". What is still refused is an address that has
    // never done anything: its row would be empty, and with no check at all anyone could fill
    // the 500-row cap with made-up addresses in an afternoon.
    // WHOLE account, not perps — a unified account keeps its USDC in spot.
    try {
      const { equity, volume } = await lbAccountFacts(b.addr)
      if (!(volume > 0) && !(equity >= LB_MIN_EQUITY)) {
        jlog(`refused: never traded and $${equity.toFixed(2)} < $${LB_MIN_EQUITY}`)
        return json(res, 400, { error: `has never traded on Hyperliquid and holds under $${LB_MIN_EQUITY}` })
      }
    } catch (e) { jlog(`refused: could not verify (${e?.message ?? e})`); return json(res, 503, { error: 'could not verify account' }) }

    list.push({ addr: b.addr, label: (b.label ?? '').toString().slice(0, 24) })
    lbWriteList(list)
    jlog('added')
    lbRefreshAll().catch(() => {})   // pick the newcomer up right away
    return json(res, 200, { ok: true, added: true })
  }

  // ── Subscription: status / trial / check-now / pay-from ──────────────────────
  if (method === 'GET' && path === '/api/sub/status') {
    const addr = url.searchParams.get('address') ?? ''
    const r = isAddr(addr) ? subGet(addr) : null
    return json(res, 200, {
      active: !!(r && Number(r.until) > Date.now()),
      until: r?.until ?? 0,
      credit: Number(r?.credit) || 0,          // banked from an underpayment
      lastPayment: r?.lastPayment ?? 0,
      trialAvailable: SUB_TRIAL_DAYS > 0 && !(r?.trialUsed),
      trialDays: SUB_TRIAL_DAYS,
      priceUsdc: SUB_PRICE_USDC,
      periodDays: SUB_PERIOD_DAYS,
      treasury: SUB_TREASURY,
      chain: 'Hyperliquid',
      token: 'USDC',
    })
  }

  if (method === 'POST' && path === '/api/sub/trial') {
    const b = await body(req)
    if (!isAddr(b.address)) return json(res, 400, { error: 'invalid address' })
    if (!SUB_TRIAL_DAYS)    return json(res, 400, { error: 'no trial available' })
    // Only the wallet's owner starts its trial — anyone else could spend it for them.
    const denied = await ownerProofError(req, b, b.address, ts => trialMessage(b.address, ts))
    if (denied) return json(res, denied.status, denied.body)
    const cur = subGet(b.address)
    // One trial per wallet, ever — otherwise it is not a trial, it is a free product.
    if (cur?.trialUsed) return json(res, 400, { error: 'trial already used for this wallet' })
    const r = subExtend(b.address, SUB_TRIAL_DAYS, { trialUsed: true })
    return json(res, 200, { ok: true, until: r.until, trial: true })
  }

  // "I sent it" — poll the treasury ledger right now instead of waiting for the timer.
  // Throttled globally so a page full of impatient taps cannot hammer Hyperliquid.
  if (method === 'POST' && path === '/api/sub/check') {
    const b = await body(req)
    if (Date.now() - _subPollAt >= SUB_POKE_MS) await subPollPayments()
    const r = isAddr(b.address) ? subGet(b.address) : null
    return json(res, 200, {
      active: !!(r && Number(r.until) > Date.now()),
      until: r?.until ?? 0,
      credit: Number(r?.credit) || 0,
    })
  }

  // Optional: nominate a different wallet to enable before sending. Without this the
  // sender is credited, which is what almost everyone wants; this covers the person
  // funding several accounts from one address.
  if (method === 'POST' && path === '/api/sub/payfrom') {
    const b = await body(req)
    if (!isAddr(b.address) || !isAddr(b.payer)) return json(res, 400, { error: 'invalid address' })
    // Signed by the PAYER: it says where their money's credit goes. Taken on trust, anyone
    // could point a real customer's payment at a wallet of their own.
    const denied = await ownerProofError(req, b, b.payer, ts => payFromMessage(b.payer, b.address, ts))
    if (denied) return json(res, denied.status, denied.body)
    const st = subPayRead()
    st.binds = st.binds ?? {}
    st.binds[String(b.payer).toLowerCase()] = String(b.address).toLowerCase()
    subPayWrite(st)
    return json(res, 200, { ok: true })
  }
  // ── POST /api/combined { addrs } → one authoritative combined snapshot ───────
  // Public and read-only: it returns aggregate figures for addresses the caller already
  // knows, and every input is a public Hyperliquid address whose data anyone can query
  // directly. Cached per address-set so N devices polling cost one upstream refresh.
  // ── POST /api/combined/seeds { addrs } → each wallet's last read, straight from memory ──
  // Never reads Hyperliquid on the request: it is what the equity headline is built from in the
  // first seconds after opening, so it has to answer at once. seedWarm() keeps it current.
  if (method === 'POST' && path === '/api/combined/seeds') {
    const b = await body(req)
    const addrs = [...new Set((Array.isArray(b.addrs) ? b.addrs : [])
      .filter(a => isAddr(a)).map(a => String(a).toLowerCase()))].sort()
    if (!addrs.length || addrs.length > 50) return json(res, 400, { error: 'bad addresses' })
    seedWatch(addrs)
    return json(res, 200, { seeds: combinedSeeds(addrs) })
  }

  if (method === 'POST' && path === '/api/combined') {
    const b = await body(req)
    const addrs = [...new Set((Array.isArray(b.addrs) ? b.addrs : [])
      .filter(a => isAddr(a)).map(a => String(a).toLowerCase()))].sort()
    if (!addrs.length) return json(res, 400, { error: 'no valid addresses' })
    if (addrs.length > 50) return json(res, 400, { error: 'too many addresses' })

    const key = addrs.join(',')
    seedWatch(addrs)
    // The last complete snapshot, while it is worth offering. A client can only use one that
    // covers every wallet, so this is what it is served whenever the fresh answer does not.
    const bestComplete = () => {
      const c = _combinedComplete.get(key)
      return c && (Date.now() - c.at) < COMBINED_COMPLETE_MAX_MS ? c : null
    }
    const hit = _combinedCache.get(key)
    // A partial entry is cached for seconds, not the full minute: the next request is what
    // reads the wallets it is missing, and a minute of serving the partial one from here is a
    // minute every device shows a dash.
    const ttl = hit && _isComplete(hit.data, addrs) ? COMBINED_TTL_MS : 15_000
    if (hit && (Date.now() - hit.at) < ttl) {
      if (_isComplete(hit.data, addrs)) return json(res, 200, { ...hit.data, cached: true })
      // A fresh-but-partial cache entry is no use; prefer a complete one even if it is older.
      const c = bestComplete()
      if (c) return json(res, 200, { ...c.data, cached: true, stale: true })
      return json(res, 200, { ...hit.data, cached: true })
    }

    try {
      const data = await computeCombined(addrs)
      // Never cache a fully-failed refresh: that would pin an empty total for the TTL.
      if (data.wallets > 0) _combinedCache.set(key, { at: Date.now(), data })
      if (_isComplete(data, addrs)) {
        _combinedComplete.set(key, { at: Date.now(), data })
        combinedCompleteSave()
        return json(res, 200, data)
      }
      // Partial: a wallet 429'd or errored. Hand back the last complete snapshot rather than
      // a total the client must refuse — being refused is what leaves it on a stale anchor.
      const c = bestComplete()
      if (c) return json(res, 200, { ...c.data, stale: true })
      if (data.wallets > 0) return json(res, 200, data)
      if (hit) return json(res, 200, { ...hit.data, stale: true })
      return json(res, 200, data)
    } catch (e) {
      const c = bestComplete()
      if (c) return json(res, 200, { ...c.data, stale: true })
      if (hit) return json(res, 200, { ...hit.data, stale: true })
      return json(res, 503, { error: 'could not compute' })
    }
  }

  // ── POST /api/leaderboard/hide { addr, hidden, ts?, signature? } → visibility toggle ──
  // A dev with the PIN may hide or show any row. An owner may hide or show THEIR OWN row with
  // a personal_sign — that is how "Remove me" and "Add me" work now that removal is a hide,
  // and why nobody else can un-hide someone who left. Fails closed: no PIN and no valid
  // signature is a refusal, never "anyone may curate the public board".
  if (method === 'POST' && path === '/api/leaderboard/hide') {
    const b = await body(req)
    if (!isAddr(b.addr)) return json(res, 400, { error: 'invalid address' })
    const pinOk = !!LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    if (!pinOk) {
      if (!b.signature) return json(res, LB_PIN ? 403 : 503, { error: LB_PIN ? 'forbidden' : 'admin PIN not configured' })
      const ts = Number(b.ts ?? 0)
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 10 * 60 * 1000)
        return json(res, 400, { error: 'stale request — try again' })
      const msg = lbVisibilityMessage(b.addr, !!b.hidden, ts)
      let signer
      try { signer = ethers.verifyMessage(msg, b.signature) } catch { return json(res, 400, { error: 'bad signature' }) }
      if (signer.toLowerCase() !== String(b.addr).toLowerCase())
        return json(res, 403, { error: 'signature does not match that address' })
    }
    lbSetHidden(b.addr, !!b.hidden)
    return json(res, 200, { ok: true, addr: String(b.addr).toLowerCase(), hidden: !!b.hidden })
  }

  // ── POST /api/leaderboard/name { addr, name, ts?, signature? } ────────────
  // Set the public display name shown on the board instead of the address.
  //
  // TWO proofs of ownership, because there are two kinds of owner here:
  //   a personal_sign from the address itself, or
  //   an agent-key session whose key Hyperliquid CURRENTLY lists as approved for it.
  // The second is what lets the app publish the name someone gave their own wallet without
  // a signature prompt — most people here run bots from an agent key and never connect a
  // browser wallet. Asked for: "store server side connected users wallet names so we then
  // can have the named wallet in the leaderboard instead of just the address … what is the
  // point of naming wallets of random users" — the names should come from their owners.
  // An unapproved key proves nothing and gets nothing, exactly as before.
  /**
   * POST /api/pfp { addr, dataUrl, ts, signature? } — your own profile picture.
   *
   * It lived on serve-prod.js with NO authentication at all, and the only thing stopping
   * anyone setting anyone's picture was that the button was hidden behind isDev(). Opening
   * the feature to everyone — which is the point — makes that gap load-bearing, so the write
   * moved here where the ownership proof already lives, and serve-prod now only SERVES.
   *
   * Same proof as the leaderboard name: an agent key Hyperliquid confirms is approved for the
   * address, or a signature from the address itself. Pictures are shown to every visitor on
   * the public board, so "who put this here" has to be answerable.
   */
  if (method === 'POST' && path === '/api/pfp') {
    const b = await body(req)
    if (!isAddr(b.addr)) return json(res, 400, { error: 'invalid address' })

    // A third proof, for the operator: the LB_PIN dev mode is earned with, as on the other
    // moderation routes. Asked for: "let me be able to change the photos of users as dev".
    // A PIN that is offered and wrong is refused outright rather than falling through to the
    // signature check, so the client can tell "wrong PIN" from "stale request".
    const pinHdr = req.headers['x-lb-pin'] ?? ''
    const byOperator = !!LB_PIN && pinHdr === LB_PIN
    if (pinHdr && !byOperator) return json(res, 403, { error: 'forbidden' })
    const auth = byOperator ? null : getAuth(req)
    const byAgent = byOperator || (!!auth && (auth.admin || await agentApprovedFor(b.addr, auth.signer)))
    if (!byAgent) {
      const ts = Number(b.ts ?? 0)
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 10 * 60 * 1000)
        return json(res, 400, { error: 'stale request — try again' })
      const msg = `Insolvent Trade — set profile picture\naddress: ${b.addr.toLowerCase()}\nts: ${ts}`
      let signer
      try { signer = ethers.verifyMessage(msg, b.signature ?? '') }
      catch { return json(res, 400, { error: 'bad signature' }) }
      if (signer.toLowerCase() !== b.addr.toLowerCase())
        return json(res, 403, { error: 'signature does not match that address' })
    }

    // The client re-draws every upload through a 256x256 canvas before sending, which
    // normalises the format and drops EXIF with it. This still checks what arrived rather
    // than trusting that: an image type it will actually serve, and a size a 256px JPEG
    // cannot exceed.
    const dataUrl = String(b.dataUrl ?? '')
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(dataUrl))
      return json(res, 400, { error: 'expected a jpeg, png or webp data url' })
    let buf
    try { buf = Buffer.from(dataUrl.split(',')[1] ?? '', 'base64') } catch { buf = null }
    if (!buf?.length) return json(res, 400, { error: 'could not read the image' })
    if (buf.length > 600_000) return json(res, 413, { error: 'image too large' })

    try {
      const dir = join(__dirname, 'data', 'pfp')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, b.addr.toLowerCase() + '.jpg'), buf)
      console.log('[pfp]', b.addr.toLowerCase(), buf.length + 'b', byOperator ? 'operator' : byAgent ? 'agent' : 'signed')
      return json(res, 200, { ok: true })
    } catch (e) {
      console.warn('[pfp] write failed', e.message)
      return json(res, 500, { error: 'could not save' })
    }
  }

  if (method === 'POST' && path === '/api/leaderboard/name') {
    const b = await body(req)
    if (!isAddr(b.addr)) return json(res, 400, { error: 'invalid address' })

    // Strip control chars, collapse whitespace, cap length. Reject names that could be
    // mistaken for an address.
    const name = (b.name ?? '').toString()
      .split('').filter(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('')
      .replace(/\s+/g, ' ').trim().slice(0, 24)
    if (/^0x[0-9a-fA-F]{6,}/.test(name)) return json(res, 400, { error: 'name cannot look like an address' })

    const auth = getAuth(req)
    const byAgent = !!auth && (auth.admin || await agentApprovedFor(b.addr, auth.signer))
    if (!byAgent) {
      const ts = Number(b.ts ?? 0)
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 10 * 60 * 1000)
        return json(res, 400, { error: 'stale request — try again' })

      const msg = `Insolvent Trade — set leaderboard name\naddress: ${b.addr.toLowerCase()}\nname: ${name}\nts: ${ts}`
      let signer
      try { signer = ethers.verifyMessage(msg, b.signature ?? '') }
      catch { return json(res, 400, { error: 'bad signature' }) }
      if (signer.toLowerCase() !== b.addr.toLowerCase())
        return json(res, 403, { error: 'signature does not match that address' })
    }

    const list = lbReadList()
    const i = list.findIndex(e => e.addr.toLowerCase() === b.addr.toLowerCase())
    if (i < 0) return json(res, 404, { error: 'address is not on the leaderboard' })
    if (list[i].label !== name) console.log(`[lb] name ${b.addr.toLowerCase().slice(0, 10)}… "${name}"${byAgent ? ' (agent key)' : ''}`)
    list[i].label = name
    // Who named it. A row named by its owner is never renamed by the automatic path again on
    // someone else's behalf, and the UI can say which rows are self-named.
    list[i].namedBy = byAgent ? 'agent' : 'owner'
    lbWriteList(list)
    // Reflect it in the pre-computed rows straight away, so the board shows the new name
    // without waiting for the next refresh cycle.
    try {
      const s = lbReadStats()
      const row = s.rows?.[b.addr.toLowerCase()]
      if (row) { row.label = name; lbWriteStats(s) }
    } catch {}
    return json(res, 200, { ok: true, label: name })
  }

  // ── GET /api/heatmap/:coin → proxied REAL on-chain liquidation clusters ───
  // Source: HyperPerps free market-wide feed (real positions, not a model). Cached 60s;
  // serves stale on upstream failure so the tab never hard-fails.
  if (method === 'GET' && path.startsWith('/api/heatmap/')) {
    const coin = (path.split('/')[3] || '').toUpperCase().replace(/[^A-Z0-9.]/g, '')
    if (!coin) return json(res, 400, { error: 'missing coin' })
    const cached = _heatmapCache[coin]
    if (cached && Date.now() - cached.ts < 60_000) return json(res, 200, cached.data)
    try {
      const r = await fetch(`https://trade.hyperperps.app/api/public/heatmap/${coin}`, { signal: AbortSignal.timeout(8000) })
      const data = await r.json()
      _heatmapCache[coin] = { ts: Date.now(), data }
      return json(res, 200, data)
    } catch (e) {
      if (_heatmapCache[coin]) return json(res, 200, _heatmapCache[coin].data)
      return json(res, 502, { error: 'heatmap upstream unavailable' })
    }
  }

  // ── POST /api/leaderboard/verify-pin → non-destructive dev-PIN check ───────
  // Dev mode used to "test" the PIN by overwriting the whole board, which was
  // destructive and left the client in a half-activated state. This just checks it.
  if (method === 'POST' && path === '/api/leaderboard/verify-pin') {
    if (!LB_PIN) return json(res, 503, { error: 'LB_PIN not configured on server' })
    if ((req.headers['x-lb-pin'] ?? '') !== LB_PIN) return json(res, 403, { error: 'forbidden' })
    return json(res, 200, { ok: true })
  }

  // ── POST /api/leaderboard → replace the whole list (admin) ────────────────
  if (method === 'POST' && path === '/api/leaderboard') {
    // This endpoint overwrites the public board. It previously accepted any
    // request — the x-lb-pin header the client sent was never checked.
    if (!LB_PIN) return json(res, 503, { error: 'LB_PIN not configured on server' })
    if ((req.headers['x-lb-pin'] ?? '') !== LB_PIN) return json(res, 403, { error: 'forbidden' })

    const b = await body(req)
    if (!Array.isArray(b.addrs)) return json(res, 400, { error: 'addrs must be array' })
    // Whole entries, not bare addresses. A list of strings was written as-is and wiped every
    // row's name, namedBy and hidden flag — "why you removed the accounts names". An address
    // sent alone keeps whatever its current entry holds; anything not an address is refused.
    const cur = new Map(lbReadList().map(e => [e.addr.toLowerCase(), e]))
    const next = []
    for (const x of b.addrs) {
      const e = typeof x === 'string' ? (cur.get(x.toLowerCase()) ?? { addr: x, label: '' }) : x
      if (!e || !isAddr(e.addr)) return json(res, 400, { error: 'every entry needs a valid addr' })
      next.push(e)
    }
    writeFileSync(LEADERBOARD_FILE, JSON.stringify(next))
    return json(res, 200, { ok: true })
  }

  // ── POST /api/leaderboard/remove { addr, ts, signature } — self-serve remove ──
  // Owner proves control with a personal_sign (same as /name); a dev/operator may
  // override with the LB_PIN header to remove ANY account.
  if (method === 'POST' && path === '/api/leaderboard/remove') {
    const b = await body(req)
    if (!isAddr(b.addr)) return json(res, 400, { error: 'invalid address' })
    const key = b.addr.toLowerCase()

    const pinOk = !!LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    if (!pinOk) {
      const ts = Number(b.ts ?? 0)
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 10 * 60 * 1000)
        return json(res, 400, { error: 'stale request — try again' })
      const msg = `Insolvent Trade — remove from leaderboard\naddress: ${key}\nts: ${ts}`
      let signer
      try { signer = ethers.verifyMessage(msg, b.signature ?? '') }
      catch { return json(res, 400, { error: 'bad signature' }) }
      if (signer.toLowerCase() !== key)
        return json(res, 403, { error: 'signature does not match that address' })
    }

    const list = lbReadList()
    if (!list.some(e => e.addr.toLowerCase() === key)) return json(res, 404, { error: 'address is not on the leaderboard' })
    // The OWNER leaving is a hide. Deleting their row would last until their app next loaded,
    // because every wallet a user holds a key for joins automatically.
    if (!pinOk) {
      lbSetHidden(key, true)
      return json(res, 200, { ok: true, hidden: true })
    }
    // A dev removal deletes the row. It is not a block: the wallet can join again.
    lbWriteList(list.filter(e => e.addr.toLowerCase() !== key))
    try { const s = lbReadStats(); if (s.rows?.[key]) { delete s.rows[key]; lbWriteStats(s) } } catch {}
    return json(res, 200, { ok: true, removed: true })
  }

  // ── POST /api/leaderboard/paper/remove { name, secret } — self-serve remove ──
  // Owner proves control with the row's secret; a dev/operator may override with
  // the LB_PIN header to remove ANY paper entry.
  if (method === 'POST' && path === '/api/leaderboard/paper/remove') {
    const b = await body(req)
    const name = lbCleanName(b.name)
    if (!name) return json(res, 400, { error: 'name required' })
    const list = lbPaperRead()
    const i = list.findIndex(e => (e.name ?? '').toLowerCase() === name.toLowerCase())
    if (i < 0) return json(res, 404, { error: 'not on the paper board' })

    const pinOk = !!LB_PIN && (req.headers['x-lb-pin'] ?? '') === LB_PIN
    if (!pinOk) {
      const given = String(b.secret ?? ''), want = String(list[i].secret ?? '')
      const ok = given.length === want.length && given.length > 0 &&
        timingSafeEqual(Buffer.from(given), Buffer.from(want))
      if (!ok) return json(res, 403, { error: 'wrong secret for that name' })
    }
    const gone = list[i].name
    list.splice(i, 1)
    lbPaperWrite(list)
    paperFillsDelete(gone)
    return json(res, 200, { ok: true, removed: true })
  }

  json(res, 404, { error: 'not found' })
})

// Loopback only: nginx (/api/) is the way in, and nothing should reach this port from outside.
// HLIQ_LISTEN_HOST overrides it for a dev box.
server.listen(PORT, process.env.HLIQ_LISTEN_HOST || '127.0.0.1', () => {
  console.log(`\n  Insolvent Trade — Strategy Server`)
  console.log(`  Listening on http://localhost:${PORT}`)
  console.log(`  WALLET_KEY: ${process.env.WALLET_KEY ? '✓ set' : '✗ not set (bots use per-account keys)'}`)
  console.log(`  LB_PIN:     ${LB_PIN ? '✓ set' : '✗ not set (leaderboard overwrite disabled)'}`)
  console.log(`  ADMIN_TOKEN: ${ADMIN_TOKEN ? '✓ set (operator bypass enabled)' : '✗ not set (owner-only auth)'}`)
  // Before anything is resumed: a bot still running from a previous parent would otherwise
  // trade alongside the fresh copy started below, on the same account, with neither aware of
  // the other.
  try { sweepOrphanBots() } catch (e) { console.error('  ✗ orphan sweep failed:', e.message) }
  resumeBots()
  // Watch the treasury for subscription payments. First tick seeds the watermark, so
  // sends that predate this deploy are never credited to anyone.
  setTimeout(() => subPollPayments(), 3000)
  setInterval(() => subPollPayments(), SUB_POLL_MS)
  // Keep the cached leaderboard warm so browsers never fan out to HL themselves.
  setTimeout(() => lbRefreshAll().catch(e => console.warn('[lb]', e.message)), 5000)
  setInterval(() => lbRefreshAll().catch(e => console.warn('[lb]', e.message)), 5 * 60 * 1000)
  // Record exchange volume so the Pulse fee chart has a history to draw. Seeded on boot
  // so a fresh install has a point immediately instead of an empty chart for an hour.
  setTimeout(() => volPoll(), 8000)
  setInterval(() => volPoll(), VOL_POLL_MS)
  setInterval(() => seedWarm(), 30_000)
  console.log('')
})
