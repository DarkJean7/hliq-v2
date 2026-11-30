import { defineConfig }    from 'vite'
import { spawn }           from 'node:child_process'
import {
  existsSync, mkdirSync,
  appendFileSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs'
import { join, dirname }   from 'node:path'
import { fileURLToPath }   from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const LOGS_DIR  = join(__dirname, 'logs')
const PFP_DIR   = join(__dirname, 'pfp')

const SCRIPTS = {
  insolvent: 'strategies/manager.js',
  dca:       'strategies/dca.js',
  grid:      'strategies/grid.js',
  twap:      'strategies/twap.js',
  trend:     'strategies/trend.js',
  shorter:   'strategies/shorter.js',
  custom:    null,   // script path provided at start time
}

// ─── RUNTIME STATE ────────────────────────────────────────────────────────────
const procs = {}   // type → { proc, buffer: string[] }
const subs  = {}   // type → Set<ServerResponse>

// ─── FS HELPERS ───────────────────────────────────────────────────────────────
function stratDir(type) {
  const d = join(LOGS_DIR, type)
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}
function logPath(type) {
  return join(stratDir(type), `${new Date().toISOString().slice(0, 10)}.log`)
}
function winsPath(type) {
  return join(stratDir(type), 'wins.jsonl')
}

// ─── WIN DETECTION ────────────────────────────────────────────────────────────
const WIN_RE = /^\[(.+?)\] \[WIN\s*\] (.+)$/

function recordWin(type, line) {
  const m = WIN_RE.exec(line)
  if (!m) return
  try { appendFileSync(winsPath(type), JSON.stringify({ ts: m[1], type, msg: m[2] }) + '\n') } catch (_) {}
}

// ─── LINE HANDLER ─────────────────────────────────────────────────────────────
function handleLine(type, line) {
  try { appendFileSync(logPath(type), line + '\n') } catch (_) {}
  recordWin(type, line)
  const p = procs[type]
  if (p) { p.buffer.push(line); if (p.buffer.length > 500) p.buffer.shift() }
  const msg = `data: ${JSON.stringify({ line })}\n\n`
  for (const res of (subs[type] ?? [])) { try { res.write(msg) } catch (_) {} }
}

// ─── PROCESS MANAGEMENT ───────────────────────────────────────────────────────
function startStrategy(type, agentKey, extraArgs = [], scriptOverride = null, address = '') {
  if (procs[type])               return { ok: false, error: 'already running' }
  if (!(type in SCRIPTS))        return { ok: false, error: 'unknown strategy' }
  if (!agentKey)                 return { ok: false, error: 'Agent key not set — enter it in the Strategies tab' }

  const script = scriptOverride ?? SCRIPTS[type]
  if (!script) return { ok: false, error: 'No script path — fill in the Script Path field' }

  // Reads (positions, margin) go to the master wallet; the agent key only signs
  const argv = [script, ...(address ? ['--address', address] : []), ...extraArgs]
  const proc = spawn('node', argv, {
    cwd: __dirname,
    env: { ...process.env, AGENT_KEY: agentKey },
  })
  procs[type] = { proc, buffer: [] }

  let outBuf = '', errBuf = ''

  proc.stdout.on('data', chunk => {
    outBuf += chunk.toString()
    const lines = outBuf.split('\n'); outBuf = lines.pop()
    for (const l of lines) if (l) handleLine(type, l)
  })
  proc.stderr.on('data', chunk => {
    errBuf += chunk.toString()
    const lines = errBuf.split('\n'); errBuf = lines.pop()
    for (const l of lines) if (l) handleLine(type, `[STDERR] ${l}`)
  })
  proc.on('exit', code => {
    const ts = new Date().toISOString().replace('T',' ').slice(0,19)
    handleLine(type, `[${ts}] [EXIT    ] Process exited — code ${code ?? '?'}`)
    delete procs[type]
    const exit = `data: ${JSON.stringify({ exit: code ?? -1 })}\n\n`
    for (const res of (subs[type] ?? [])) { try { res.write(exit) } catch (_) {} }
  })

  return { ok: true }
}

function stopStrategy(type) {
  const p = procs[type]
  if (!p) return { ok: false, error: 'not running' }
  p.proc.kill('SIGTERM')
  return { ok: true }
}

function getStatus() {
  const out = {}
  for (const t of Object.keys(SCRIPTS)) out[t] = !!procs[t]
  return out
}

function readWins(type) {
  const p = winsPath(type)
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8').split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean).reverse()
}

function readAllWins() {
  const out = {}
  for (const t of Object.keys(SCRIPTS)) out[t] = readWins(t)
  return out
}

function logFiles(type) {
  const d = join(LOGS_DIR, type)
  if (!existsSync(d)) return []
  return readdirSync(d).filter(f => f.endsWith('.log')).sort().reverse()
}

// ─── BODY READER ──────────────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end',  () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) } })
    req.on('error', reject)
  })
}

function sendJson(res, status, data) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(data))
}

// ─── VITE PLUGIN ──────────────────────────────────────────────────────────────
function strategyPlugin() {
  return {
    name: 'insolvent-strategy-server',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path   = req.url?.split('?')[0] ?? ''
        const method = req.method

        // Off-exchange token prices — the dev twin of serve-prod.js /offexprice, so the Spot
        // tab's manual tokens price locally too. Same validation (src/offex.js), no cache.
        if (method === 'GET' && path === '/offexprice') {
          const { fetchQuotes, normAnyAddr, normTokenAddr, normNet, dsFindUrl, pickNetwork } = await import('./src/offex.js')
          const qs = new URLSearchParams(req.url.split('?')[1] || '')
          const find = normAnyAddr(qs.get('find') || '')
          if (find) {
            try {
              const r = await fetch(dsFindUrl(find), { signal: AbortSignal.timeout(8000) })
              return sendJson(res, 200, { net: r.ok ? pickNetwork(await r.json(), find) : null })
            } catch { return sendJson(res, 200, { net: null }) }
          }
          const want = [...new Set((qs.get('a') || '')
            .split(',').map(a => normTokenAddr(normNet(qs.get('n')), a)).filter(Boolean))].slice(0, 30)
          if (!want.length) return sendJson(res, 400, { prices: {} })
          try {
            const { quotes } = await fetchQuotes(want, async (u) => {
              const r = await fetch(u, { signal: AbortSignal.timeout(8000) })
              if (!r.ok) throw new Error(String(r.status))
              return r.json()
            }, normNet(qs.get('n')))
            return sendJson(res, 200, { prices: quotes })
          } catch { return sendJson(res, 200, { prices: {} }) }
        }

        // Dev twin of serve-prod.js /pf-history (outside price history for /portfolios). No cache.
        if (method === 'GET' && path === '/pf-history') {
          const P = await import('./src/pfsources.js')
          const qs = new URLSearchParams(req.url.split('?')[1] || '')
          const src = qs.get('src'), key = String((src === 'cg' ? qs.get('id') : qs.get('sym')) || '')
          const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; InsolventTerminal/1.0)' }
          try {
            if (src === 'yahoo') {
              if (!P.isAllowedYahoo(key)) return sendJson(res, 404, { pts: null })
              const get = async (s) => P.parseYahooDaily(await fetch(P.yahooUrl(s), { headers: UA }).then(r => r.json()))
              const a = await get(key)
              if (!a.pts.length) throw new Error('empty')
              if (!P.needsUsd(key, a.currency)) return sendJson(res, 200, { src, key, pts: a.pts, currency: a.currency || 'USD' })
              const fx = P.FX_PER_USD[a.currency]; if (!fx) throw new Error('ccy')
              return sendJson(res, 200, { src, key, pts: P.toUsd(a.pts, (await get(fx)).pts), currency: 'USD', from: a.currency })
            }
            if (src === 'cg' && /^[a-z0-9-]{1,80}$/.test(key)) {
              const r = await fetch(P.cgChartUrl(key), { headers: { accept: 'application/json' } })
              if (!r.ok) throw new Error(String(r.status))
              return sendJson(res, 200, { src, key, pts: P.parseCgChart(await r.json()), currency: 'USD' })
            }
            return sendJson(res, 400, { pts: null })
          } catch { return sendJson(res, 502, { pts: null }) }
        }

        // Dev twin of serve-prod.js /paper/sync (src/paperhost.js): paper accounts kept in the local
        // data/paper. No ticking here — the dev server is not left running with the app closed.
        // Dev twin of serve-prod.js /paper/op: a person's action on a paper account a server bot runs.
        if (path === '/paper/op') {
          if (req.method !== 'POST') return sendJson(res, 405, {})
          const H = await import('./src/paperhost.js')
          globalThis.__devPaperHost ??= H.createPaperHost({ dir: join(__dirname, 'data', 'paper') })
          const b = await readBody(req)
          const post = async (body) => (await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()
          try {
            const coin = b.fn === 'paperOrder' ? b.args?.[1] : b.args?.[0]
            const mk = await H.loadMarket(post, new Set(typeof coin === 'string' ? [coin] : []), null)
            return sendJson(res, 200, globalThis.__devPaperHost.op(b.secret, b.slot, b.fn, b.args, mk))
          } catch (e) { return sendJson(res, 503, { ok: false, error: e.message }) }
        }

        if (path === '/paper/sync') {
          if (req.method !== 'POST') return sendJson(res, 405, {})
          const H = await import('./src/paperhost.js')
          globalThis.__devPaperHost ??= H.createPaperHost({ dir: join(__dirname, 'data', 'paper') })
          const b = await readBody(req)
          try { const r = globalThis.__devPaperHost.sync({ secret: b.secret, client: b.client, hold: b.hold ?? null, release: !!b.release, seen: b.seen ?? {}, push: b.push ?? {} }); return sendJson(res, r.ok ? 200 : 400, r) }
          catch (e) { return sendJson(res, 503, { ok: false, error: e.message }) }
        }

        // Dev twin of serve-prod.js /portfolios-data (featured portfolios). Stored in the local
        // data/portfolios.json. Writes need the dev PIN: LB_PIN, or ~/.hliq/lb_pin, as on the
        // strategy server; with neither set locally, nobody can write — the same as prod.
        if (path === '/portfolios-data' || path === '/portfolios-data/save' || path === '/portfolios-data/delete') {
          const fs = await import('node:fs'), os = await import('node:os')
          const S = await import('./src/pfshared.js')
          const file = join(__dirname, 'data', 'portfolios.json')
          const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).portfolios ?? [] } catch { return [] } }
          if (path === '/portfolios-data') return method === 'GET' ? sendJson(res, 200, { portfolios: read() }) : sendJson(res, 405, {})
          if (method !== 'POST') return sendJson(res, 405, {})
          let pin = process.env.LB_PIN || ''
          try { pin = fs.readFileSync(join(os.homedir(), '.hliq', 'lb_pin'), 'utf8').trim() || pin } catch {}
          if (!pin || req.headers['x-lb-pin'] !== pin) return sendJson(res, 403, { error: 'forbidden' })
          const chunks = []
          for await (const c of req) chunks.push(c)
          let b = null
          try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
          let list = read()
          if (path === '/portfolios-data/save') {
            const p = S.cleanPortfolio(b?.portfolio)
            if (!p) return sendJson(res, 400, { error: 'not a portfolio' })
            list = S.upsertFeatured(list, p) ?? list
          } else list = list.filter(x => x.id !== String(b?.id ?? ''))
          fs.mkdirSync(dirname(file), { recursive: true })
          fs.writeFileSync(file, JSON.stringify({ portfolios: list }))
          return sendJson(res, 200, { portfolios: list })
        }

        // Dev twin of serve-prod.js /markets-revenue (no cache).
        if (method === 'GET' && path === '/markets-revenue') {
          const L = await import('./src/llama.js')
          const qs = new URLSearchParams(req.url.split('?')[1] || '')
          const sym = String(qs.get('sym') || '').toUpperCase(), type = qs.get('type') === 'fees' ? 'fees' : 'revenue'
          try {
            const get = (u) => fetch(u, { signal: AbortSignal.timeout(45_000) }).then(r => r.json())
            const [rev, lite] = await Promise.all([get(L.LLAMA_FEES_URL), get(L.LLAMA_LITE_URL)])
            const tok = L.buildRevenue(rev, lite).bySym[sym]
            if (!tok?.slugs?.length) return sendJson(res, 404, { points: null })
            const series = await Promise.all(tok.slugs.map(s => get(L.llamaSummaryUrl(s, type)).then(j => j?.totalDataChart ?? [])))
            return sendJson(res, 200, { sym, type, name: tok.name, points: L.sumDaily(series) })
          } catch { return sendJson(res, 502, { points: null }) }
        }

        // Dev twin of serve-prod.js /outlook-log + /outlook-record: accepts and forgets, and has
        // no record. The real log needs the server's own prices; dev has nothing to grade.
        if (method === 'POST' && path === '/outlook-log') { res.statusCode = 204; return res.end() }
        if (method === 'GET' && path === '/outlook-record') {
          const OL = await import('./src/outlooklog.js')
          const q = new URL(req.url, 'http://x').searchParams
          return sendJson(res, 200, OL.recordOf(OL.emptyLog(), String(q.get('coin') ?? ''), Number(q.get('h')) || 24))
        }
        // Dev twin of serve-prod.js /outlook-at (the Trade Journal): no log here, so every call is
        // unknown (null), as the server answers a moment it has no call for.
        if (method === 'GET' && path === '/outlook-at') {
          const q = new URL(req.url, 'http://x').searchParams
          return sendJson(res, 200, { calls: String(q.get('q') ?? '').split(',').filter(Boolean).slice(0, 60).map(() => null) })
        }
        // Dev twin of serve-prod.js /agents-data: the arena runs only on the server.
        if (method === 'GET' && path === '/agents-data') return sendJson(res, 503, { agents: null })
        if (method === 'POST' && path === '/agents-config') return sendJson(res, 503, { error: 'the agents run only on the server' })
        if (method === 'POST' && path === '/agents-control') return sendJson(res, 503, { error: 'the agents run only on the server' })
        // Dev twin of serve-prod.js /paper-board: the posted rows from a local strategy server when
        // one runs, quiet ones left off; the agents run only on the server, so none here.
        if (method === 'GET' && (path === '/paper-board' || path === '/paper-board/one')) {
          const PB = await import('./src/paperboard.js')
          const q = new URL(req.url, 'http://x').searchParams
          try {
            const r = await fetch('http://127.0.0.1:3002/api/leaderboard/paper' + (path.endsWith('/one') ? '/one?' + q : ''))
            const j = await r.json()
            if (path.endsWith('/one')) return sendJson(res, r.status, j)
            return sendJson(res, 200, { ...PB.paperBoard(j.rows, [], Date.now()), simulated: true, updatedAt: j.updatedAt })
          } catch { return sendJson(res, 502, { error: 'paper board unreachable' }) }
        }
        // Dev twin of serve-prod.js /lb-known (in memory, 3 minutes, unpaced -- dev only).
        if (method === 'GET' && path === '/lb-known') {
          const K = await import('./src/lbknown.js')
          const c = globalThis.__devKnown
          if (!c || Date.now() - c.at > 3 * 60_000) {
            const post = (body) => fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
            const rows = {}
            for (const { addr } of K.KNOWN) {
              try { rows[addr] = K.knownRow(addr, await post({ type: 'portfolio', user: addr }), await post({ type: 'clearinghouseState', user: addr })) } catch { rows[addr] = null }
            }
            if (Object.values(rows).some(Boolean)) globalThis.__devKnown = { at: Date.now(), rows }
          }
          const d = globalThis.__devKnown
          return d ? sendJson(res, 200, { at: d.at, rows: d.rows }) : sendJson(res, 503, { rows: null })
        }

        // Dev twin of serve-prod.js /macro-data (in memory, so a restart reads it all again).
        if (method === 'GET' && path === '/macro-data') {
          const M = await import('./src/macro.js')
          const getText = (u) => fetch(u, { headers: { 'User-Agent': M.MACRO_UA }, signal: AbortSignal.timeout(25_000) }).then(r => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
          globalThis.__devMacro = await M.refreshMacro(globalThis.__devMacro, getText)
          return M.macroHasData(globalThis.__devMacro) ? sendJson(res, 200, M.buildMacro(globalThis.__devMacro)) : sendJson(res, 503, { items: null })
        }

        // Dev twin of serve-prod.js /markets-exchanges (no cache).
        if (method === 'GET' && path === '/markets-exchanges') {
          const L = await import('./src/llama.js'), X = await import('./src/exchanges.js')
          // The fees feed is slow (~90s measured); a shorter timeout returns DEX fees as unknown.
          const get = (u) => fetch(u, { signal: AbortSignal.timeout(150_000) }).then(r => r.json())
          const [rev, lite, paid, cex, vol] = await Promise.all([get(L.LLAMA_FEES_URL), get(L.LLAMA_LITE_URL), get(L.LLAMA_FEESPAID_URL), get('https://api.llama.fi/cexs'), get(X.LLAMA_DEXVOL_URL)].map(p => p.catch(() => null)))
          const UA = { headers: { 'User-Agent': process.env.SEC_CONTACT || 'InsolventTerminal/1.0 (+https://insolvent.trade)' } }
          const shares = {}
          for (const [tk, cik] of Object.entries(X.CEX_CIK)) { try { const v = X.sharesFromFacts(await fetch(X.secFactsUrl(cik), UA).then(r => r.json())); if (v) shares[tk] = v } catch {} }
          return sendJson(res, 200, { dex: rev ? X.buildDexes(rev, paid, lite, vol) : null, cex: cex ? X.buildCexes(cex) : null, shares, at: Date.now(), source: 'DefiLlama' })
        }

        // Dev twin of serve-prod.js /markets-meta: same pipeline, cached in memory for the dev
        // session (CoinGecko's free API throttles, so it is fetched once, a few seconds apart).
        if (method === 'GET' && path === '/markets-meta') {
          const L = await import('./src/llama.js')
          try {
            const get = (u) => fetch(u, { signal: AbortSignal.timeout(45_000) }).then(r => r.json())
            if (!globalThis.__devCg) {
              const pages = []
              for (let p = 1; p <= L.CG_PAGES; p++) {
                if (p > 1) await new Promise(r => setTimeout(r, 3000))
                const r = await fetch(L.cgMarketsUrl(p)).catch(() => null)
                if (r?.ok) pages.push(await r.json())
              }
              globalThis.__devCg = L.cgForHyperliquid(pages)
            }
            const [rev, lite, paid] = await Promise.all([get(L.LLAMA_FEES_URL), get(L.LLAMA_LITE_URL), get(L.LLAMA_FEESPAID_URL).catch(() => null)])
            // Stocks (SEC): once per dev session, a handful of tickers so dev stays quick.
            if (!globalThis.__devSec) {
              const S = await import('./src/secrev.js')
              const UA = process.env.SEC_CONTACT || 'InsolventTerminal/1.0 (+https://insolvent.trade)'
              const list = await fetch(S.SEC_TICKERS_URL, { headers: { 'User-Agent': UA } }).then(r => r.json()).catch(() => ({}))
              const byT = new Map(Object.values(list).map(x => [x.ticker, x]))
              const out = {}
              for (const tk of ['NVDA', 'TSLA', 'AAPL', 'MSFT', 'COIN', 'HOOD', 'MSTR', 'AMD', 'META', 'GOOGL', 'AMZN', 'PLTR', 'INTC', 'MU', 'ORCL', 'CRCL']) {
                const co = byT.get(tk); if (!co) continue
                const by = {}
                for (const c of S.SEC_CONCEPTS) {
                  await new Promise(r => setTimeout(r, 150))
                  const r = await fetch(S.secConceptUrl(co.cik_str, c), { headers: { 'User-Agent': UA } }).catch(() => null)
                  if (r?.ok) by[c] = (await r.json())?.units?.USD ?? []
                }
                const s = S.companyRevenue(by); if (s) out[tk] = { name: co.title, ...s }
                const sub = await fetch(`https://data.sec.gov/submissions/CIK${String(co.cik_str).padStart(10, '0')}.json`, { headers: { 'User-Agent': UA } }).then(r => r.json()).catch(() => null)
                if (sub?.sic) (globalThis.__devSic ??= {})[tk] = [Number(sub.sic), String(sub.sicDescription ?? '')]
              }
              globalThis.__devSec = out
            }
            const cgTop = globalThis.__devCg
            return sendJson(res, 200, {
              revenue: L.verifyRevenue(L.buildRevenue(rev, lite, paid).bySym, cgTop).bySym,
              cg: Object.fromEntries(Object.entries(cgTop).map(([s, x]) => [s, [x.id, x.mcap]])),
              stocks: globalThis.__devSec,
              sic: globalThis.__devSic ?? null,
              at: Date.now(), source: 'DefiLlama, CoinGecko',
            })
          } catch { return sendJson(res, 503, { revenue: null }) }
        }

        if (!path.startsWith('/api/') && !path.startsWith('/pfp/')) return next()

        // POST /api/start
        if (method === 'POST' && path === '/api/start') {
          const b      = await readBody(req)
          const result = startStrategy(b.type, b.agentKey, b.args ?? [], b.script ?? null, b.address ?? '')
          return sendJson(res, result.ok ? 200 : 400, result)
        }

        // POST /api/stop
        if (method === 'POST' && path === '/api/stop') {
          const b      = await readBody(req)
          const result = stopStrategy(b.type)
          return sendJson(res, result.ok ? 200 : 400, result)
        }

        // GET /api/status
        if (method === 'GET' && path === '/api/status') {
          return sendJson(res, 200, getStatus())
        }

        // GET /api/wins  or  /api/wins/:type
        if (method === 'GET' && path.startsWith('/api/wins')) {
          const parts = path.split('/').filter(Boolean)
          return sendJson(res, 200, parts.length >= 3 ? readWins(parts[2]) : readAllWins())
        }

        // GET /api/history/:type  or  /api/history/:type/:file
        if (method === 'GET' && path.startsWith('/api/history/')) {
          const parts = path.split('/').filter(Boolean)
          const type  = parts[2]
          if (!type) return sendJson(res, 400, { error: 'missing type' })
          if (parts[3]) {
            const fname = parts[3]
            if (fname.includes('..')) return sendJson(res, 400, { error: 'invalid' })
            const p = join(LOGS_DIR, type, fname)
            if (!existsSync(p)) return sendJson(res, 404, { error: 'not found' })
            res.statusCode = 200
            res.setHeader('Content-Type', 'text/plain')
            return res.end(readFileSync(p, 'utf8'))
          }
          return sendJson(res, 200, logFiles(type))
        }

        // GET /api/logs/:type  — SSE
        if (method === 'GET' && path.startsWith('/api/logs/')) {
          const type = path.split('/')[3]
          if (!type) return sendJson(res, 400, { error: 'missing type' })

          res.statusCode = 200
          res.setHeader('Content-Type',  'text/event-stream')
          res.setHeader('Cache-Control', 'no-cache')
          res.setHeader('Connection',    'keep-alive')
          res.setHeader('X-Accel-Buffering', 'no')
          res.flushHeaders()

          for (const line of (procs[type]?.buffer ?? [])) {
            res.write(`data: ${JSON.stringify({ line })}\n\n`)
          }

          if (!subs[type]) subs[type] = new Set()
          subs[type].add(res)
          req.on('close', () => { subs[type]?.delete(res) })
          return
        }

        // GET /api/leaderboard
        if (method === 'GET' && path === '/api/leaderboard') {
          const f = join(__dirname, 'leaderboard.json')
          const addrs = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : []
          return sendJson(res, 200, addrs)
        }

        // POST /api/leaderboard
        if (method === 'POST' && path === '/api/leaderboard') {
          const pinFile = join(__dirname, 'lb_pin.txt')
          const pin     = (req.headers['x-lb-pin'] || '').trim()
          const stored  = existsSync(pinFile) ? readFileSync(pinFile, 'utf8').trim() : null
          if (stored === null && pin) {
            writeFileSync(pinFile, pin)
          } else if (stored && pin !== stored) {
            return sendJson(res, 403, { error: 'wrong pin' })
          } else if (stored && !pin) {
            return sendJson(res, 403, { error: 'pin required' })
          }
          const b = await readBody(req)
          if (!Array.isArray(b.addrs)) return sendJson(res, 400, { error: 'addrs must be array' })
          writeFileSync(join(__dirname, 'leaderboard.json'), JSON.stringify(b.addrs))
          return sendJson(res, 200, { ok: true })
        }

        // POST /pfp/:addr  — upload a profile picture
        if (method === 'POST' && path.startsWith('/pfp/')) {
          const addr = path.slice(5).toLowerCase()
          if (!/^0x[0-9a-f]{40}$/.test(addr)) return sendJson(res, 400, { error: 'invalid addr' })
          const b = await readBody(req)
          if (!b.dataUrl?.startsWith('data:image/')) return sendJson(res, 400, { error: 'invalid image' })
          if (!existsSync(PFP_DIR)) mkdirSync(PFP_DIR, { recursive: true })
          writeFileSync(join(PFP_DIR, addr + '.jpg'), Buffer.from(b.dataUrl.split(',')[1], 'base64'))
          return sendJson(res, 200, { ok: true })
        }

        // GET /pfp/:addr  — serve saved profile picture
        if (method === 'GET' && path.startsWith('/pfp/')) {
          const addr = path.slice(5).split('?')[0].toLowerCase()
          if (!/^0x[0-9a-f]{40}$/.test(addr)) return sendJson(res, 400, { error: 'invalid addr' })
          const imgPath = join(PFP_DIR, addr + '.jpg')
          if (!existsSync(imgPath)) return sendJson(res, 404, { error: 'not found' })
          res.statusCode = 200
          res.setHeader('Content-Type', 'image/jpeg')
          res.setHeader('Cache-Control', 'public, max-age=60')
          return res.end(readFileSync(imgPath))
        }

        next()
      })
    },
  }
}

// ─── LANDING ROUTES ───────────────────────────────────────────────────────────
// / is the landing page (landing.html), the app is /app (index.html). The app keeps the
// index.html filename so nothing that reads it — every suite, the safe-area test, the
// deploy — had to learn a new path. /app needs no rule here: it is not a file, so vite's
// SPA fallback already answers it with index.html, exactly as serve-prod.js does in prod.
// Dev and preview both get this, so a browser test hits the same routes users do.
function landingRoutes() {
  const rewrite = (req, _res, next) => {
    const [path, qs] = (req.url ?? '').split('?')
    if (path === '/') req.url = '/landing.html' + (qs ? '?' + qs : '')
    // /markets — the public markets ranking (markets.html), part of the site, not the app.
    else if (path === '/markets' || path === '/markets/') req.url = '/markets.html' + (qs ? '?' + qs : '')
    // /portfolios — the portfolio builder and backtester (portfolio.html), also part of the site.
    else if (path === '/portfolios' || path === '/portfolios/') req.url = '/portfolio.html' + (qs ? '?' + qs : '')
    next()
  }
  return {
    name: 'insolvent-landing-routes',
    configureServer(server)        { server.middlewares.use(rewrite) },
    configurePreviewServer(server) { server.middlewares.use(rewrite) },
  }
}

// ─── VITE CONFIG ──────────────────────────────────────────────────────────────
export default defineConfig({
  plugins: [landingRoutes(), strategyPlugin()],
  define: {
    __HLIQ_BUILD__: JSON.stringify(Date.now().toString(36)),
  },
  server: {
    port: 5175,
    allowedHosts: true,
    hmr: false,
    proxy: {
      // notify-server.js (push subscriptions) — run it locally with `node notify-server.js`
      '/notify': 'http://localhost:3001',
    },
  },
  build: {
    target: 'esnext',
    rollupOptions: {
      input: {
        // Keyed `index` so the app's chunk stays assets/index-*.js, which is what the deploy
        // check in CLAUDE.md greps for.
        index:   join(__dirname, 'index.html'),     // the app, served at /app
        landing: join(__dirname, 'landing.html'),   // the front door, served at /
        markets: join(__dirname, 'markets.html'),   // every HL asset ranked, served at /markets
        portfolio: join(__dirname, 'portfolio.html'), // build + backtest a basket, served at /portfolios
      },
      output: {
        manualChunks(id) {
          // Both pages include vite's modulepreload polyfill. Left to rollup it lands in a
          // WalletConnect chunk, and the landing page then downloads WalletConnect and
          // chart.js to show a static page. Its own chunk is under 1 KB with no imports.
          if (id.includes('modulepreload-polyfill')) return 'preload-polyfill'
          // @reown too: its scaffold UI ships a tiny re-export module (exports/basic.js) that, left
          // to rollup, was merged into whichever shared app module sat beside it — and a page that
          // imported that module (/portfolios, for the Simulator engine and the sector view) then
          // loaded 1.6 MB of WalletConnect it never used.
          if (id.includes('@walletconnect') || id.includes('@web3modal') || id.includes('@reown') || id.includes('w3m')) {
            return 'walletconnect'
          }
          // The chart.js LIBRARY only. A bare includes('chart.js') also matched src/revchart.js, which
          // put the /markets revenue chart in this chunk and made that page download chart.js.
          if (/node_modules[\\/]chart\.js[\\/]/.test(id)) {
            return 'charts'
          }
        },
      },
    },
  },
  optimizeDeps: {
    include: ['@nktkas/hyperliquid', 'ethers', 'chart.js'],
    esbuildOptions: {
      target: 'esnext',
    },
  },
})
