/**
 * Insolvent Index: a Bot Pit bot that trades only the markets in the featured "insolvent" index
 * (/portfolios), read live from it — change the index and the bot's universe changes with it.
 *
 * Asked: "behave like oracle 3.0 … more bullish bias … only trade the assets that are in the index …
 * x3 leverage max, small positions of max ~$60 margin / ~$200 position value. no stop losses. cross
 * margin … the most positions possible open, capped at 4 … rotate to the best 4 (only if signals say
 * is favorable). tp when doubtful in chunks. … no stop loss because the positions would have far
 * liq price (… we know is possible but thats the risk that we are willing to take)."
 *
 *   universe  the index's perps and HIP-3 markets. Its spot tokens (DRV, KNTQ) are not traded: a
 *             Bot Pit bot trades perps.
 *   entries   the Oracle's 24h call, as Oracle 3.0 reads it, with a bullish bias: long on +25 or
 *             more, short only on −60 or less. Up to 4 at once, the strongest first.
 *   size      $180 a position at 3× ($60 of margin), cross margin — four of them use $240 of a
 *             $1,000 account, so the liquidation price sits far away.
 *   no stop   a position is closed when its call flips against it (−25 the other way), when its
 *             market leaves the index, or when a rotation hands its slot to a better call.
 *   rotation  with four held, a call of 45+ replaces the held one whose call has gone neutral
 *             (below 10 on its side) — only when the signals favour the swap, one per hour.
 *   profit    taken in thirds when the call becomes doubtful — faded below 15, or the 1-hour call
 *             at 40+ the other way — at +15%, +35% and +60% on the margin; half when the call has
 *             already crossed to the other side. A call still strong lets the winner run.
 */
const HOUR = 3600e3

export const INDEX_BOT = {
  index: 'insolvent',
  notional: 180, lev: 3, max: 4,
  longIn: 25, shortIn: 60, flipOut: 25,
  doubt: 15, against: 40,
  steps: [0.15, 0.35, 0.60],       // profit on the margin (at the size it opened at)
  chunk: 1 / 3, bigChunk: 0.5,
  rotateIn: 45, weak: 10,
}

/** The tradable markets of an index ({ items: [{ coin, kind }] }): perps and HIP-3, not spot. */
export function indexMarkets(items) {
  if (!Array.isArray(items)) return null
  return [...new Set(items.filter(i => i && typeof i.coin === 'string' && i.kind !== 'spot' && !i.coin.startsWith('@')).map(i => i.coin))]
}

/** Profit to take from a held position: { frac, tier, why } or null. */
export function takeWhenDoubtful(h, s, fast, P = INDEX_BOT, now = Date.now()) {
  if (!(h.entryPx > 0) || !(h.mark > 0)) return null
  const dir = h.side === 'long' ? 1 : -1
  const lev = h.lev > 0 ? h.lev : P.lev
  const roe = dir * (h.mark / h.entryPx - 1) * lev           // on the margin, whatever is left
  const tier = h.tier ?? 0
  const step = P.steps[tier]
  if (step == null || roe < step) return null
  const f1 = fast && Number.isFinite(fast.score) && now - (fast.t ?? 0) < 3 * HOUR ? dir * fast.score : null
  const faded = s < P.doubt, turned = f1 != null && f1 <= -P.against
  if (!faded && !turned) return null                           // still favourable: let it run
  const frac = s < 0 ? P.bigChunk : P.chunk
  const why = `+${(roe * 100).toFixed(0)}% on margin, ${s < 0 ? 'call crossed to the other side' : faded ? 'call faded' : '1h call turned against'}: ${Math.round(frac * 100)}% off`
  return { frac, tier: tier + 1, why }
}

export function makeIndexBot(P = INDEX_BOT) {
  return {
    id: 'insolvent', name: 'Insolvent Index', color: '#f97316', lev: P.lev, max: P.max, every: HOUR, uses: ['readings', 'fast'], indexName: P.index,
    blurb: ['Trades only the markets in the featured "insolvent" index, on the Oracle\'s 24h calls with a bullish bias: long on +25, short only on −60. Up to 4 small positions ($180 at 3×, ~$60 margin each, cross), no stop loss — out when the call flips, or rotated to a stronger call when one goes neutral. Profit is taken in chunks when the call turns doubtful.',
            'Opera solo los mercados del índice destacado "insolvent", con las lecturas de 24 h del Oráculo y sesgo alcista: largo desde +25, corto solo desde −60. Hasta 4 posiciones pequeñas ($180 a 3×, ~$60 de margen, cruzado), sin stop loss: sale cuando la lectura se invierte, o rota a una lectura más fuerte cuando una se vuelve neutral. Toma ganancias por partes cuando la lectura se vuelve dudosa.'],
    decide(ctx) {
      const uni = indexMarkets(ctx.index)
      if (!uni || !uni.length) return null                        // the index could not be read
      const R = {}
      for (const c of uni) { const r = ctx.readings?.[c]; if (r && Number.isFinite(r.score) && ctx.now - r.t < 6 * HOUR) R[c] = r }
      if (!Object.keys(R).length) return null                     // no fresh call on any of them
      const inIndex = new Set(uni)
      const keep = []
      for (const h of ctx.held ?? []) {
        if (!inIndex.has(h.coin)) continue                        // left the index: out
        const r = R[h.coin]
        if (!r) { keep.push({ coin: h.coin, side: h.side, why: 'no fresh call: kept', s: 0 }); continue }   // unknown ≠ against
        const s = h.side === 'long' ? r.score : -r.score
        if (s <= -P.flipOut) continue                             // the call flipped: out
        const k = { coin: h.coin, side: h.side, why: `call ${r.score > 0 ? '+' : ''}${r.score}`, s }
        const tp = takeWhenDoubtful({ ...h, lev: P.lev }, s, ctx.fast?.[h.coin], P, ctx.now)
        if (tp) k.trim = tp
        keep.push(k)
      }
      const cands = Object.entries(R)
        .filter(([c, r]) => !keep.some(k => k.coin === c) && (ctx.cool?.[c] ?? 0) <= ctx.now && (r.score >= P.longIn || r.score <= -P.shortIn))
        .sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score))
        .map(([coin, r]) => ({ coin, side: r.score > 0 ? 'long' : 'short', notional: P.notional, lev: P.lev, why: `Oracle 24h call ${r.score > 0 ? '+' : ''}${r.score}`, strength: Math.abs(r.score) }))
      const out = [...keep]
      for (const c of cands) { if (out.length >= P.max) break; out.push(c) }
      // Full: one rotation an hour, the best waiting call for the weakest held, if that one has
      // gone neutral and the newcomer is strong. A position with no fresh call is never rotated out.
      if (out.length >= P.max) {
        const waiting = cands.find(c => !out.includes(c) && c.strength >= P.rotateIn)
        const weakest = keep.filter(k => k.why !== 'no fresh call: kept' && k.s < P.weak).sort((a, b) => a.s - b.s)[0]
        if (waiting && weakest) {
          out.splice(out.indexOf(weakest), 1)
          out.push({ ...waiting, why: `${waiting.why}, rotated in for ${weakest.coin} (call gone neutral)` })
        }
      }
      return out.map(({ s, strength, ...w }) => w)
    },
  }
}

export const indexBot = makeIndexBot()
