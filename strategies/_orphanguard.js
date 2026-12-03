/**
 * A bot must not outlive the server that spawned it.
 *
 * Loaded with --import into every strategy child (server.js, nodeArgs), so no strategy has to
 * know about it and one that is added later gets it for free.
 *
 * ── what went wrong without it ──
 * server.js kept its running bots in one in-memory map, `procs`. The shutdown handler set a
 * flag and called process.exit(0), trusting the children to "die with the parent" — which only
 * happens when the signal reaches the whole process group. pm2 signals the parent alone, so a
 * restart (a deploy whose server.js checksum changed, a crash, an OOM kill) left every running
 * bot alive and re-parented, while the map that was the only record of them went with the
 * parent. getStatus then reported nothing running, stopStrategy answered "not running" for a
 * process it could no longer see, and the bot kept trading an account its owner believed was
 * flat. Found on 2026-12-03: a grid on one wallet completed a rotation and re-armed both rungs
 * hours after every bot had been stopped from the app.
 *
 * ── how this catches it ──
 * When a parent dies its children are re-parented — to init, or to whichever ancestor is the
 * subreaper — so `process.ppid` CHANGES. That is true however the parent went, SIGKILL
 * included, which is why this lives in the child: there is no signal handler to run in a parent
 * that was killed outright.
 *
 * It stops the bot with SIGTERM rather than exiting outright, so a strategy that cleans up on a
 * deliberate stop (strategies/gridladder.js, strategies/portfolio.js) takes the same path it
 * would have taken had the server stopped it. Most strategies handle nothing, and for those the
 * default action ends the process, which is what a SIGTERM from server.js would have done too.
 * Per gridladder.js: a SIGTERM without a stop mode is a deploy or a restart, and resting orders
 * stay on the exchange — this does not change that, it only makes it happen.
 */

const PARENT = process.ppid
/** Slow on purpose: this is a safety net, not a heartbeat, and an orphan has already stopped
 *  being supervised — a few seconds longer costs nothing next to the hours it used to run.
 *  HLIQ_ORPHAN_CHECK_MS shortens it for the suite, which cannot wait five seconds per case. */
const EVERY_MS = Number(process.env.HLIQ_ORPHAN_CHECK_MS) > 0 ? Number(process.env.HLIQ_ORPHAN_CHECK_MS) : 5000
/** If a strategy's own SIGTERM handler hangs, the bot must still stop trading. */
const GRACE_MS = 10_000

// ppid 0 means there is nothing to watch (unusual, but do not spin on it).
if (PARENT > 1) {
  const timer = setInterval(() => {
    if (process.ppid === PARENT) return
    clearInterval(timer)
    const who = process.env.HLIQ_BOT ? `[${process.env.HLIQ_BOT}] ` : ''
    console.log(`${who}[orphanguard] the server that started this bot (pid ${PARENT}) is gone — stopping`)
    setTimeout(() => process.exit(0), GRACE_MS).unref()
    try { process.kill(process.pid, 'SIGTERM') } catch { process.exit(0) }
  }, EVERY_MS)
  // Never the reason the process stays up: a bot that has finished should still exit.
  timer.unref()
}
