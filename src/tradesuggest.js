/**
 * A suggestion for the market on screen, at the top of the Trade tab's Signals card.
 *
 * Asked: "lets also update the signals card to be more relevant. i want for it to literally give
 * me suggestion. for that it may require new data", with a BTC write-up as the model: is a move
 * real demand or forced buying, read from spot and perp flow, open interest, funding and where
 * the liquidations sit.
 *
 * What we can read, and what we cannot:
 *   - trend and momentum: the hourly closes the Signals card already loads
 *   - who is acting: open interest against price (src/oipulse.js), sampled by our server because
 *     Hyperliquid keeps no OI history. New, so it says "collecting" until a day has been recorded.
 *   - crowding: today's funding against its own last 14 days, read through the metered client
 *   - the Oracle's own call on the market (/coin-pulse, from the outlook log)
 *   - the levels and plans from the Analysis card (src/analysis.js)
 * Not read: spot taker flow on other exchanges, the Coinbase premium, a liquidation map. Nothing
 * here publishes them for Hyperliquid's markets, and a factor we cannot measure is left out, not
 * guessed at.
 *
 * Each factor scores -2..+2 and says why in a sentence. The verdict is their weighted sum; the
 * action comes from the Analysis plan on the verdict's side, so every number it names is one the
 * Analysis card also shows. It is a suggestion: it says so, and it shows its working.
 *
 * Pure apart from pulseFor(), which caches one small GET per market.
 */

const W = { trend: 1.0, momentum: 0.6, crowd: 0.8, oi: 0.8, oracle: 1.2, levels: 0.6 }
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))

export function ema(xs, n) {
  if (!xs?.length) return null
  const k = 2 / (n + 1)
  let e = xs[0]
  for (let i = 1; i < xs.length; i++) e = xs[i] * k + e * (1 - k)
  return e
}

export function rsi(xs, n = 14) {
  if (!xs || xs.length < n + 1) return null
  let up = 0, dn = 0
  for (let i = 1; i <= n; i++) { const d = xs[i] - xs[i - 1]; if (d > 0) up += d; else dn -= d }
  up /= n; dn /= n
  for (let i = n + 1; i < xs.length; i++) {
    const d = xs[i] - xs[i - 1]
    up = (up * (n - 1) + Math.max(d, 0)) / n
    dn = (dn * (n - 1) + Math.max(-d, 0)) / n
  }
  return dn === 0 ? 100 : 100 - 100 / (1 + up / dn)
}

/** Where `x` sits in `xs`, 0..100. Null with too few to say. */
export function pctile(xs, x) {
  const v = (xs ?? []).filter(Number.isFinite)
  if (v.length < 24 || !Number.isFinite(x)) return null
  return v.filter(y => y < x).length / v.length * 100
}

/**
 * @param {object} i
 *   closes   hourly closes, oldest first (≥ 50 for a trend read)
 *   price    the live price
 *   funding  { now: hourly rate, hist: [hourly rates] } | 'none' | null | undefined  (see the crowding factor)
 *   oi       { d24: change(), d4: change(), flow24, flow4, since } | null    (src/oipulse.js)
 *   oracle   { h24: { score, lean }, h4, h1 } | null
 *   setup    the Analysis setup (src/analysis.js readSetup) | null
 *   pos      { side: 'long'|'short', hedged } | null
 * @returns {{ verdict: 'long'|'short'|'wait', score: number, confidence: 'high'|'medium'|'low',
 *   factors: Array<{ id, score, text, known }>, action: { kind, side, plan } , risks: string[] } | null}
 */
export function suggest(i, T = (en) => en) {
  const closes = (i.closes ?? []).filter(Number.isFinite)
  if (closes.length < 50) return null
  const px = i.price > 0 ? i.price : closes[closes.length - 1]
  const factors = []
  const risks = []
  const add = (id, score, text) => factors.push({ id, score: score == null ? null : clamp(Math.round(score), -2, 2), text, known: score != null })
  const ret = (h) => closes.length > h ? (px / closes[closes.length - 1 - h] - 1) * 100 : null
  const r24 = ret(24), r7d = ret(168)

  // 1. Trend: price against its 20- and 50-hour averages, and the week.
  const e20 = ema(closes.slice(-120), 20), e50 = ema(closes.slice(-200), 50)
  let tr = 0
  if (px > e20 && e20 > e50) tr = r7d != null && r7d > 0 ? 2 : 1
  else if (px < e20 && e20 < e50) tr = r7d != null && r7d < 0 ? -2 : -1
  add('trend', tr, tr > 0 ? T('Uptrend: price is above its 20h and 50h averages.', 'Tendencia alcista: el precio está sobre sus medias de 20h y 50h.')
    : tr < 0 ? T('Downtrend: price is below its 20h and 50h averages.', 'Tendencia bajista: el precio está bajo sus medias de 20h y 50h.')
    : T('No clear trend: the averages are tangled.', 'Sin tendencia clara: las medias están cruzadas.'))

  // 2. Momentum, and how stretched it is.
  const R = rsi(closes)
  let mo = 0, moTxt
  if (R == null) { mo = null; moTxt = '' }
  else if (R >= 75) { mo = -1; moTxt = T(`RSI ${R.toFixed(0)}: stretched. Chasing here buys the top of the move.`, `RSI ${R.toFixed(0)}: estirado. Perseguir aquí compra el techo del movimiento.`) }
  else if (R <= 25) { mo = 1; moTxt = T(`RSI ${R.toFixed(0)}: oversold. Sellers are running out of room.`, `RSI ${R.toFixed(0)}: sobrevendido. A los vendedores les queda poco recorrido.`) }
  else if (R >= 55) { mo = 1; moTxt = T(`RSI ${R.toFixed(0)}: buyers have the momentum.`, `RSI ${R.toFixed(0)}: los compradores tienen el impulso.`) }
  else if (R <= 45) { mo = -1; moTxt = T(`RSI ${R.toFixed(0)}: sellers have the momentum.`, `RSI ${R.toFixed(0)}: los vendedores tienen el impulso.`) }
  else moTxt = T(`RSI ${R.toFixed(0)}: neutral.`, `RSI ${R.toFixed(0)}: neutral.`)
  add('momentum', mo, moTxt)
  // A day's move far beyond its usual size is a move that often gives some back.
  const hr = []
  for (let k = Math.max(1, closes.length - 720); k < closes.length; k++) hr.push(Math.log(closes[k] / closes[k - 1]))
  const sd = Math.sqrt(hr.reduce((a, x) => a + x * x, 0) / Math.max(1, hr.length)) * Math.sqrt(24) * 100
  const extended = r24 != null && sd > 0 && Math.abs(r24) > 2.5 * sd
  if (extended) risks.push(T(`Extended: ${r24 > 0 ? '+' : ''}${r24.toFixed(1)}% in 24h is ${(Math.abs(r24) / sd).toFixed(1)}× a normal day. Expect a pullback before more.`,
    `Extendido: ${r24 > 0 ? '+' : ''}${r24.toFixed(1)}% en 24h es ${(Math.abs(r24) / sd).toFixed(1)}× un día normal. Espera un retroceso antes de más.`))

  // 3. Crowding: funding against its own last two weeks, read with the direction of price.
  // funding: { now, hist } | 'none' (a spot market) | null (the read failed) | undefined (loading)
  const f = i.funding
  const fp = f && typeof f === 'object' ? pctile(f.hist, f.now) : null
  if (fp == null) add('crowd', null, f === 'none' ? T('No funding on a spot market.', 'Un mercado spot no tiene funding.')
    : f === undefined ? T('Reading 14 days of funding…', 'Leyendo 14 días de funding…')
    : T('Funding history did not load.', 'El historial de funding no cargó.'))
  else {
    const rising = (r24 ?? 0) > 0.5, falling = (r24 ?? 0) < -0.5
    const pTxt = fp < 1 ? T('the lowest of the last 14 days', 'el más bajo de los últimos 14 días')
      : T(`lower than ${(100 - fp).toFixed(0)}% of the last 14 days`, `más bajo que el ${(100 - fp).toFixed(0)}% de los últimos 14 días`)
    const hTxt = fp > 99 ? T('the highest of the last 14 days', 'el más alto de los últimos 14 días')
      : T(`higher than ${fp.toFixed(0)}% of the last 14 days`, `más alto que el ${fp.toFixed(0)}% de los últimos 14 días`)
    if (fp <= 15 && rising) add('crowd', 2, T(`Funding is ${pTxt} while price rises: traders are betting against the move, and shorts are fuel for it.`, `El funding está ${pTxt} mientras el precio sube: apuestan contra el movimiento, y los cortos son combustible.`))
    else if (fp >= 85 && falling) add('crowd', -2, T(`Funding is ${hTxt} while price falls: longs are still paying to hold, and they are what gets sold next.`, `El funding está ${hTxt} mientras el precio cae: los largos siguen pagando, y son lo próximo que se vende.`))
    else if (fp >= 90) add('crowd', -1, T(`Funding is ${hTxt}: longs are crowded and paying for it.`, `El funding está ${hTxt}: los largos están saturados y lo pagan.`))
    else if (fp <= 10) add('crowd', 1, T(`Funding is ${pTxt}: shorts are crowded.`, `El funding está ${pTxt}: los cortos están saturados.`))
    else add('crowd', 0, T('Funding is in its normal range: no crowd to lean against.', 'El funding está en su rango normal: no hay multitud contra la que apostar.'))
  }

  // 4. Who is acting: open interest against price.
  const oi = i.oi
  const ch = oi?.d24 ?? oi?.d4 ?? null, flow = oi?.d24 ? oi.flow24 : oi?.flow4
  const span = oi?.d24 ? '24h' : '4h'
  if (!ch) {
    // Not yet a reading four hours back. Say when there will be, rather than only "collecting".
    const since = oi?.since, now = i.now ?? Date.now()
    const left = since ? Math.max(0, 4 - (now - since) / 3600e3) : null
    add('oi', null, !since ? T('Open interest: not recorded for this market yet.', 'Interés abierto: aún no se registra para este mercado.')
      : T(`Open interest: recording since ${Math.max(0, Math.round((now - since) / 60e3))} min ago. The first read is ready in about ${left < 1 ? Math.max(1, Math.round(left * 60)) + ' min' : Math.ceil(left) + 'h'}.`,
          `Interés abierto: se registra desde hace ${Math.max(0, Math.round((now - since) / 60e3))} min. La primera lectura estará en unas ${left < 1 ? Math.max(1, Math.round(left * 60)) + ' min' : Math.ceil(left) + 'h'}.`))
  }
  else {
    const o = `${ch.oiPct >= 0 ? '+' : ''}${ch.oiPct.toFixed(1)}%`, p = `${ch.pxPct >= 0 ? '+' : ''}${ch.pxPct.toFixed(1)}%`
    const txt = {
      newLongs: [2, T(`Open interest ${o} with price ${p} (${span}): new positions are opening into the rise. Real demand, not only shorts closing.`, `Interés abierto ${o} con el precio ${p} (${span}): se abren posiciones nuevas en la subida. Demanda real, no solo cortos cerrando.`)],
      covering: [1, T(`Open interest ${o} with price ${p} (${span}): the rise is shorts closing. A squeeze runs out when they are done.`, `Interés abierto ${o} con el precio ${p} (${span}): la subida son cortos cerrando. Un squeeze se acaba cuando terminan.`)],
      newShorts: [-2, T(`Open interest ${o} with price ${p} (${span}): new positions are opening into the drop. Sellers are pressing.`, `Interés abierto ${o} con el precio ${p} (${span}): se abren posiciones nuevas en la caída. Los vendedores presionan.`)],
      capitulation: [-1, T(`Open interest ${o} with price ${p} (${span}): longs are closing. Often late in a fall, but the selling is not done until it stops.`, `Interés abierto ${o} con el precio ${p} (${span}): los largos cierran. Suele ser tarde en la caída, pero no termina hasta que para.`)],
      quiet: [0, T(`Open interest ${o}, price ${p} (${span}): no strong flow either way.`, `Interés abierto ${o}, precio ${p} (${span}): sin flujo fuerte.`)],
    }[flow] ?? [0, '']
    add('oi', txt[0], txt[1])
  }

  // 5. The Oracle's call: its own multi-signal read, the strongest single input.
  const oc = i.oracle?.h24
  if (!oc || !Number.isFinite(oc.score)) add('oracle', null, T('No Oracle call on this market right now.', 'Ahora no hay predicción del Oráculo en este mercado.'))
  else {
    const s = oc.score
    // Its age, once it is old enough to matter.
    const hAgo = oc.t ? Math.floor(((i.now ?? Date.now()) - oc.t) / 3600e3) : 0
    const age = hAgo >= 2 ? T(`, ${hAgo}h ago`, `, hace ${hAgo}h`) : ''
    add('oracle', clamp(s / 35, -2, 2), T(`Oracle 24h call: ${s > 0 ? '+' : ''}${s.toFixed(0)} (${s >= 15 ? 'up' : s <= -15 ? 'down' : 'flat'}${age}).`, `Predicción 24h del Oráculo: ${s > 0 ? '+' : ''}${s.toFixed(0)} (${s >= 15 ? 'al alza' : s <= -15 ? 'a la baja' : 'plana'}${age}).`))
  }

  // 6. Levels: is price at a place a trade has a near stop?
  const st = i.setup
  if (!st) add('levels', null, T('Levels still loading.', 'Niveles aún cargando.'))
  else if (st.active === 'long') add('levels', 1, T('Price is at support: the long plan is live, with its stop close.', 'El precio está en soporte: el plan largo está activo, con el stop cerca.'))
  else if (st.active === 'short') add('levels', -1, T('Price is at resistance: the short plan is live, with its stop close.', 'El precio está en resistencia: el plan corto está activo, con el stop cerca.'))
  else add('levels', 0, T('Price is between levels: no nearby stop for either side.', 'El precio está entre niveles: sin stop cercano para ningún lado.'))

  const known = factors.filter(x => x.known)
  const wsum = known.reduce((a, x) => a + W[x.id], 0)
  const score = wsum > 0 ? Math.round(known.reduce((a, x) => a + x.score * W[x.id], 0) / (2 * wsum) * 100) : 0
  const verdict = score >= 25 ? 'long' : score <= -25 ? 'short' : 'wait'
  let confidence = Math.abs(score) >= 55 ? 'high' : Math.abs(score) >= 25 ? 'medium' : 'low'
  // Fewer than four inputs, or a stretched move: one notch less sure.
  const down = { high: 'medium', medium: 'low', low: 'low' }
  if (known.length < 4) confidence = down[confidence]
  if (extended && verdict !== 'wait') confidence = down[confidence]

  return { verdict, score, confidence, factors, risks, action: actionOf(verdict, st, i.pos, extended, px) }
}

/** What to do, in terms of the Analysis plan. Holding a position, about that position. */
// `px` is the live price. A plan's entry is the price itself once price is in the zone, so
// "wait for the level" must not be said while price is on it: 76.518 against 76.515 read
// "not here". At the level it is "now", or, when the move is stretched, "now, but smaller".
export function actionOf(verdict, st, pos, extended, px) {
  const plan = verdict === 'wait' ? null : st?.[verdict] ?? null
  if (pos && !pos.hedged) {
    if (verdict === 'wait') return { kind: 'holdNoAdd', side: pos.side, plan: st?.[pos.side] ?? null }
    if (verdict === pos.side) return { kind: 'hold', side: pos.side, plan: st?.[pos.side] ?? null }
    return { kind: 'against', side: pos.side, plan: st?.[pos.side] ?? null }
  }
  if (verdict === 'wait') return { kind: 'wait', side: null, plan: null, long: st?.long ?? null, short: st?.short ?? null }
  if (!plan) return { kind: 'noLevel', side: verdict, plan: null }
  const atLevel = px > 0 && plan.entry > 0 && Math.abs(px - plan.entry) <= px * 0.0015
  if (atLevel || st?.active === verdict) return { kind: extended ? 'atStretched' : 'now', side: verdict, plan }
  return { kind: 'pullback', side: verdict, plan }
}

/** The card's top section. `fmtPx` formats a price; `prv` masks numbers in privacy mode. */
export function suggestHtml(sg, { T, fmtPx, esc, exec = false }) {
  if (!sg) return ''
  const side = (s) => s === 'long' ? T('long', 'largo') : T('short', 'corto')
  const head = { long: T('Lean long', 'Inclinación: largo'), short: T('Lean short', 'Inclinación: corto'), wait: T('Wait', 'Esperar') }[sg.verdict]
  const conf = { high: T('high confidence', 'confianza alta'), medium: T('medium confidence', 'confianza media'), low: T('low confidence', 'confianza baja') }[sg.confidence]
  const tone = sg.verdict === 'long' ? 'up' : sg.verdict === 'short' ? 'dn' : ''
  const a = sg.action, pl = a.plan
  const lv = (p) => p ? T(`entry ${fmtPx(p.entry)}, stop ${fmtPx(p.stop)}`, `entrada ${fmtPx(p.entry)}, stop ${fmtPx(p.stop)}`) + (p.t1 != null ? T(`, target ${fmtPx(p.t1)}`, `, objetivo ${fmtPx(p.t1)}`) : '') + (p.rr != null ? ` (R:R ${p.rr.toFixed(1)})` : '') : ''
  const act = {
    now: () => T(`Open a ${side(a.side)} now: ${lv(pl)}.`, `Abre un ${side(a.side)} ahora: ${lv(pl)}.`),
    pullback: () => T(`Open a ${side(a.side)} on a ${a.side === 'long' ? 'pullback' : 'bounce'} to the level, not here: ${lv(pl)}.`, `Abre un ${side(a.side)} en un ${a.side === 'long' ? 'retroceso' : 'rebote'} al nivel, no aquí: ${lv(pl)}.`),
    atStretched: () => T(`Price is at the level now, but the move is stretched. If you open a ${side(a.side)} here, go smaller: ${lv(pl)}.`, `El precio está en el nivel, pero el movimiento está estirado. Si abres un ${side(a.side)} aquí, hazlo más pequeño: ${lv(pl)}.`),
    noLevel: () => T(`Leaning ${side(a.side)}, but no level nearby to set a stop against. If you take it, take it small.`, `Inclinado a ${side(a.side)}, pero sin nivel cercano para el stop. Si entras, entra pequeño.`),
    wait: () => T('No edge either way. Stay out, or trade only at the levels:', 'Sin ventaja clara. Quédate fuera, u opera solo en los niveles:') +
      (a.long ? ' ' + T(`long near ${fmtPx(a.long.entry)}`, `largo cerca de ${fmtPx(a.long.entry)}`) : '') + (a.long && a.short ? T(', ', ', ') : '') +
      (a.short ? T(`short near ${fmtPx(a.short.entry)}`, `corto cerca de ${fmtPx(a.short.entry)}`) : '') + '.',
    hold: () => T(`Hold your ${side(a.side)}: the signals still agree with it.`, `Mantén tu ${side(a.side)}: las señales siguen a favor.`) + (pl ? ' ' + T(`Keep the stop past ${fmtPx(pl.stop)}.`, `Mantén el stop más allá de ${fmtPx(pl.stop)}.`) : ''),
    holdNoAdd: () => T(`Keep your ${side(a.side)}, but do not add: the signals are mixed.`, `Mantén tu ${side(a.side)}, pero no añadas: las señales están mezcladas.`) + (pl ? ' ' + T(`Stop past ${fmtPx(pl.stop)}.`, `Stop más allá de ${fmtPx(pl.stop)}.`) : ''),
    against: () => T(`The signals now lean against your ${side(a.side)}. Take some profit or tighten the stop`, `Las señales ahora van contra tu ${side(a.side)}. Toma algo de ganancia o ajusta el stop`) + (pl ? T(` to ${fmtPx(pl.stop)}.`, ` a ${fmtPx(pl.stop)}.`) : '.'),
  }[a.kind]()
  const NAME = { trend: T('Trend', 'Tendencia'), momentum: T('Momentum', 'Impulso'), crowd: T('Crowding', 'Saturación'), oi: T('Open interest', 'Interés abierto'), oracle: T('Oracle', 'Oráculo'), levels: T('Levels', 'Niveles') }
  const dot = (x) => !x.known ? '<i class="ts-q">·</i>' : x.score > 0 ? `<i class="up">${'▲'.repeat(x.score)}</i>` : x.score < 0 ? `<i class="dn">${'▼'.repeat(-x.score)}</i>` : '<i>•</i>'
  const rows = sg.factors.map(x => `<div class="ts-f${x.known ? '' : ' unk'}"><span>${dot(x)}${esc(NAME[x.id])}</span><small>${esc(x.text)}</small></div>`).join('')
  // The bar plots the SCORE (-100..+100, where it leans), the chip states the CONFIDENCE. They
  // are not the same number: confidence starts from |score| and is then downgraded when fewer
  // than four factors are known, or when the move is already stretched. So a score of +42 sits
  // 71% along a red-to-green bar and reads as "nearly maxed" beside the word "medium" — "the bar
  // display does not match the medium output because it looks almost full".
  //
  // Neither number was wrong; the bar was unreadable. There was no mark for zero to judge the
  // dot against, and the score itself only existed in a title attribute, which a phone never
  // shows. Both are on screen now.
  // The button only appears where the plan is an ENTRY. 'hold' and 'against' are about a
  // position that already exists, and 'wait'/'noLevel' have no entry and no stop to size from.
  const ENTRY_KINDS = new Set(['now', 'pullback', 'atStretched'])
  const canExec = exec && pl && pl.entry > 0 && pl.stop > 0 && (a.side === 'long' || a.side === 'short') && ENTRY_KINDS.has(a.kind)
  const execBtn = canExec
    ? `<button type="button" class="ts-exec" data-tb-exec="sug">${esc(T('Place this plan', 'Colocar este plan'))} \u2192</button>`
    : ''
  const pos = (sg.score + 100) / 2
  const sign = sg.score > 0 ? '+' : ''
  return `<div class="ts">
    <div class="ts-h ${tone}">${esc(head)} <span class="ts-conf c-${sg.confidence}">${esc(conf)}</span><span class="ts-score ${tone}">${sign}${sg.score}</span></div>
    <div class="ts-bar" title="${T('score', 'puntuación')} ${sign}${sg.score}"><i class="ts-mid"></i><b style="left:${pos.toFixed(1)}%"></b></div>
    <div class="ts-act">${esc(act)}</div>
    ${execBtn}
    ${sg.risks.map(r => `<div class="ts-risk">⚠ ${esc(r)}</div>`).join('')}
    <details class="ts-why"><summary>${T('Why', 'Por qué')}</summary>${rows}</details>
    <div class="tb-note">${T('A suggestion from trend, momentum, funding, open interest, the Oracle and the levels. Not financial advice: check it against your own read.', 'Una sugerencia a partir de tendencia, impulso, funding, interés abierto, el Oráculo y los niveles. No es consejo financiero: contrástala con tu propia lectura.')}</div>
  </div>`
}

// ── /coin-pulse, one small GET per market, two minutes ──
const pulse = new Map()
/** The server's OI readings and Oracle calls for `coin`: the cached answer, or undefined while loading. */
export function pulseFor(coin, fetchFn = (u) => fetch(u)) {
  const hit = pulse.get(coin)
  if (hit && Date.now() - hit.at < 120_000) return hit.v
  if (!hit?.busy) {
    pulse.set(coin, { ...(hit ?? { v: undefined }), at: hit?.at ?? 0, busy: true })
    Promise.resolve().then(() => fetchFn('/coin-pulse?coin=' + encodeURIComponent(coin)))
      .then(r => r.ok ? r.json() : null).catch(() => null)
      .then(v => pulse.set(coin, { v: v ?? null, at: Date.now(), busy: false }))
  }
  return hit?.v
}
