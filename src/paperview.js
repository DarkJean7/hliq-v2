/**
 * Visiting a paper account the way a real one is visited: the whole app, read-only, on its
 * positions, orders, equity history and every trade. Asked: "is possible to make paper accounts
 * visitable just like real accounts?" … "yes build it, full trade history public too".
 *
 * A paper account has no address. What the server has is its owner's synced copy
 * (src/paperhost.js: data/paper/<owner>.json, one key per account), filed under a hash of a
 * secret only that device knows — nothing in it says which board name it is. So the owner's app
 * LINKS the two: it proves it holds the board name (the row's own secret, which server.js keeps
 * in leaderboard-paper.json) AND the account (the owner secret), and from then on the name
 * resolves to that store.
 *
 * Only what is on the board is visitable, and only while it is:
 *   - a name no longer on the board, or hidden from it, answers 404;
 *   - a link is bound to the secret the name had when it was made, so a name released and
 *     claimed by someone else does not show the old owner's account under it;
 *   - opting out takes the row off the board, and with it the view.
 * The Bot Pit agents are on the board too; theirs come straight from the arena's own stores.
 *
 * Here, in serve-prod, so shipping it never restarts a bot. Pure apart from the files it is given.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
const same = (a, b) => { const x = Buffer.from(sha(a)), y = Buffer.from(sha(b)); return x.length === y.length && timingSafeEqual(x, y) }
const norm = (n) => String(n ?? '').trim().toLowerCase()

/** The store key of an account slot — the same rule as src/paper.js keyFor. Null for a bad slot. */
export function storeKeyOf(slot) {
  if (slot === 'main') return 'hliq_paper_v2'
  if (slot === 'challenge') return 'hliq_paper_chal_v2'
  return /^[a-z0-9]{1,40}$/.test(String(slot ?? '')) ? 'hliq_paper_s_' + slot : null
}

const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : [])
const fin = (v, d = 0) => (Number.isFinite(v) ? v : d)
/**
 * What a visitor is shown of a store: the engine's own fields (src/paper.js blank()), so the app
 * reads it with the same code that reads its own accounts. Nothing else is carried.
 */
export function publicStore(raw) {
  let s = raw
  if (typeof s === 'string') { try { s = JSON.parse(s) } catch { return null } }
  if (!s || typeof s !== 'object' || !Number.isFinite(s.balance) || !Array.isArray(s.positions)) return null
  return {
    balance: s.balance, deposited: fin(s.deposited, s.balance), created: fin(s.created, 0),
    positions: arr(s.positions, 200), orders: arr(s.orders, 500), fills: arr(s.fills, 2000),
    equity: arr(s.equity, 5000), ledger: arr(s.ledger, 2000), funding: arr(s.funding, 2000),
    balances: s.balances && typeof s.balances === 'object' && !Array.isArray(s.balances) ? s.balances : {},   // spot holdings
    lastFundingAt: fin(s.lastFundingAt, 0), nextOid: fin(s.nextOid, 1000),
  }
}

/**
 *   dir        where the links are kept (data/paper)
 *   readOwner  (owner) → the owner's synced record { kv: { key: { v } } } or null
 *   ownerOf    (secret) → owner id, null for a bad secret (src/paperhost.js)
 *   boardRows  () → server.js's posted rows, with their secrets (leaderboard-paper.json)
 *   agents     () → [{ id, hidden, row: { name } }] (the arena board), agentOwner: () → owner id
 */
export function createPaperViews({ dir, readOwner, ownerOf, boardRows, agents = () => [], agentOwner = () => null }) {
  const FILE = path.join(dir, 'views.json')
  const readLinks = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) ?? {} } catch { return {} } }
  const writeLinks = (m) => {
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${FILE}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(m))
    fs.renameSync(tmp, FILE)
  }
  const rowOf = (name) => (boardRows() ?? []).find(r => norm(r?.name) === norm(name)) ?? null

  /** The owner's app: "this board name is this account of mine". → { ok } | { ok: false, code, error } */
  function link({ name, boardSecret, ownerSecret, slot }) {
    const row = rowOf(name)
    if (!row) return { ok: false, code: 404, error: 'not on the board' }
    if (!row.secret || !boardSecret || !same(row.secret, boardSecret)) return { ok: false, code: 403, error: 'not your board name' }
    const owner = ownerOf(ownerSecret)
    if (!owner) return { ok: false, code: 400, error: 'bad owner' }
    const key = storeKeyOf(slot)
    if (!key) return { ok: false, code: 400, error: 'bad account' }
    // Not synced yet: the app retries after its next sync, rather than a link to nothing.
    if (!publicStore(readOwner(owner)?.kv?.[key]?.v)) return { ok: false, code: 409, error: 'account not synced yet' }
    const links = readLinks()
    const cur = links[norm(row.name)]
    const next = { owner, key, sec: sha(row.secret), at: Date.now() }
    if (!cur || cur.owner !== owner || cur.key !== key || cur.sec !== next.sec) { links[norm(row.name)] = next; writeLinks(links) }
    return { ok: true }
  }

  /**
   * A visitor: the account behind a board name. → { ok, name, store, agent? } | { ok: false, code, error }
   * opts.hidden: a hidden row too — only for a caller that has checked the dev PIN (the chart's
   * dev view, serve-prod's /lb-series). A visit never passes it.
   */
  function view(name, opts = {}) {
    const n = norm(name)
    if (!n) return { ok: false, code: 400, error: 'name required' }
    const ag = (agents() ?? []).find(a => (opts.hidden || !a.hidden) && norm(a.row?.name) === n)
    if (ag) {
      const o = agentOwner()
      const store = o ? publicStore(readOwner(o)?.kv?.[storeKeyOf(ag.id)]?.v) : null
      return store ? { ok: true, name: ag.row.name, store, agent: true } : { ok: false, code: 503, error: 'agent not running yet' }
    }
    const row = rowOf(n)
    if (!row || (row.hidden && !opts.hidden)) return { ok: false, code: 404, error: 'not on the board' }
    const l = readLinks()[n]
    // On the board but never linked: its owner's app has not been back since this shipped.
    if (!l || !row.secret || l.sec !== sha(row.secret)) return { ok: false, code: 404, error: 'not visitable yet', board: true }
    const store = publicStore(readOwner(l.owner)?.kv?.[l.key]?.v)
    if (!store) return { ok: false, code: 404, error: 'account gone' }
    return { ok: true, name: row.name, store }
  }

  return { link, view, file: FILE }
}
