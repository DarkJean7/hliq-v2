/**
 * When the stored history (All Accounts' per-wallet fills + funding, main.js's _maHistCache2)
 * can be trusted WITHOUT asking Hyperliquid for the delta — phase 04 of "The 55-Second Burst".
 *
 * Phases 01–03 stored the history on the device, fetched only what was new, and appended
 * userFills / userFundings from the socket as they happened. The REST delta still ran every
 * eight minutes per wallet as a safety net: two weight-20 calls, plus 1 per 20 rows returned.
 * This decides when that net is not needed.
 *
 * The rule: a wallet's history is complete when a REST read covered everything up to R, and
 * BOTH of its socket streams have been delivering, unbroken, since some S ≤ R. Anything after
 * R arrived over the socket; anything before it came from REST. "Unbroken" is the whole risk —
 * serving a history with a hole in it is the one failure worth avoiding — so coverage is lost,
 * not argued with, on anything that could have dropped an event:
 *  - the socket closed (the SDK reconnects and resubscribes, but what happened in between was
 *    never sent): every wallet, at once;
 *  - the subscription was stopped;
 *  - a reload: coverage lives in memory only, so the first fan after a load always asks.
 * Coverage starts at the stream's snapshot event (HL sends one on every (re)subscribe), so it
 * needs a REST read AFTER that before it is trusted. An event the app could not store (not in
 * All Accounts, or no stored baseline yet — the snapshot usually beats the first fan) does not
 * end it: the stream is still live, so coverage RESTARTS at that moment, and the next REST read,
 * which starts later and so contains the lost event, makes the wallet whole again.
 *
 * And a backstop: even a covered wallet asks once an hour (BACKSTOP_MS). When it does, gaps()
 * says whether REST found rows the socket should have delivered and did not — the evidence
 * the phase was gated on, reported as kind=histgap. A gap also drops that wallet's coverage.
 */
export const BACKSTOP_MS = 60 * 60_000
/** Rows this close to the REST read may still be in flight on the socket: not a gap. */
export const SETTLE_MS = 15_000

export function createHistCover({ now = () => Date.now() } = {}) {
  const cover = new Map()   // key → { fills: t, fundings: t } — when each stream's snapshot came

  return {
    /** A stream's snapshot arrived: it delivers everything from now on (until a drop). */
    mark(key, stream) {
      const c = cover.get(key) ?? {}
      if (c[stream] == null) { c[stream] = now(); cover.set(key, c) }
    },
    /** An event for this wallet was not stored: still streaming, but only complete from now. */
    drop(key) {
      const c = cover.get(key)
      if (!c) return
      const t = now()
      for (const k of Object.keys(c)) c[k] = t
    },
    /** REST found rows the socket never delivered: trust nothing until it resubscribes. */
    forget(key) { cover.delete(key) },
    /** The socket closed, or every subscription stopped. */
    clear() { cover.clear() },
    /**
     * May this wallet skip the REST delta? restAt: when its last complete REST read STARTED
     * (everything up to then is in the store). null/0 when it has never had one.
     */
    covered(key, restAt) {
      const c = cover.get(key)
      if (!c || c.fills == null || c.fundings == null || !restAt) return false
      if (Math.max(c.fills, c.fundings) > restAt) return false   // streaming began after the read
      return now() - restAt < BACKSTOP_MS
    },
    /** Was it covered as of restAt — i.e. should a REST read now find nothing the socket missed? */
    wasCovering(key, restAt) {
      const c = cover.get(key)
      return !!(c && c.fills != null && c.fundings != null && restAt && Math.max(c.fills, c.fundings) <= restAt)
    },
    _state: () => cover,
  }
}

/**
 * Rows REST returned that the store did not hold, from the window the socket was responsible
 * for: after the last REST read (from) and settled before this one (to − SETTLE_MS).
 */
export function gaps(stored, fresh, keyOf, from, to) {
  const have = new Set((stored ?? []).map(keyOf))
  return (fresh ?? []).filter(r => r && r.time > from && r.time < to - SETTLE_MS && !have.has(keyOf(r)))
}
