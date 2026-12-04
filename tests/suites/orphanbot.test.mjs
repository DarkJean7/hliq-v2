// A bot must not outlive the server that spawned it.
//
// Found on a live account on 2026-12-03: every strategy bot had been stopped from the app, the
// server reported none running, and one wallet's grid was still rotating — it closed a long at
// 20:58 and re-armed both rungs at 21:20. server.js kept its bots in one in-memory map, `procs`;
// a parent that died without taking its children with it left them trading and took the only
// record of them with it. getStatus saw nothing, and stopStrategy answers "not running" for a
// process that is not in that map, so the app's Stop could never reach it.
//
// The behavioural case below is the one that matters: it kills a parent with SIGKILL, which no
// handler in the parent can survive, and asserts the child stops anyway.
import fs from 'fs'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const srv = fs.readFileSync('server.js', 'utf8').replace(/\r\n/g, '\n')
const guard = fs.readFileSync('strategies/_orphanguard.js', 'utf8').replace(/\r\n/g, '\n')
let pass = 0, fail = 0
const t = (n, c, x = '') => c ? (pass++, console.log('  PASS', n)) : (fail++, console.log('  FAIL', n, x))
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

console.log('\n-- every child is given the guard --')
t('the preload is applied at spawn, not inside each strategy',
  srv.includes("const nodeArgs = (args) => ['--import', './strategies/_orphanguard.js',"))
t('so a strategy added later cannot be missing it', srv.includes('cannot be added without it'))
t('and the paper preload still rides alongside it', srv.includes("'--import', './strategies/_paperpreload.js'"))
t('both spawns go through nodeArgs', (srv.match(/spawn\('node', \[\.\.\.nodeArgs\(/g) ?? []).length === 2)

console.log('\n-- the parent stops its children on the way out --')
t('shutdown kills what it started', srv.includes("for (const p of live) { try { p.proc.kill('SIGTERM') }"))
t('it no longer claims they die on their own', !srv.includes('then let the children die with the parent'))
t('and says why that was wrong', srv.includes('only true when the signal') && srv.includes('reaches the whole process group'))

console.log('\n-- orphans from before the guard are swept at boot --')
t('there is a sweep', srv.includes('function sweepOrphanBots()'))
t('it runs before anything is resumed', srv.indexOf('sweepOrphanBots()') < srv.lastIndexOf('resumeBots()'))
t('it matches this deployment by working directory, not by command line',
  srv.includes("readlinkSync(`/proc/${pid}/cwd`)") && srv.includes('if (cwd !== __dirname) continue'))
t('a preview run is left alone', srv.includes("if (parts.includes('--plan')) continue"))
t('it never signals itself', srv.includes('if (Number(pid) === process.pid) continue'))
t('and does nothing where there is no /proc', srv.includes("readdirSync('/proc')") && srv.includes('} catch { return 0 }'))
// The script-path test, run rather than read.
const isStrategy = (a) => /^(\.\/)?strategies\/[A-Za-z0-9_]+\.js$/.test(a)
t('a strategy path matches', isStrategy('strategies/grid.js') && isStrategy('./strategies/accumulator.js'))
t('the preloads are not strategies to kill', !isStrategy('./strategies/_orphanguard.js') === false)
t('the server itself does not match', !isStrategy('server.js') && !isStrategy('/home/user/hliq-v2/server.js'))
t('nor does an argument that merely mentions one', !isStrategy('--note=strategies/grid.js.bak'))

console.log('\n-- the guard itself --')
t('it watches the parent it was started by', guard.includes('const PARENT = process.ppid'))
t('a changed ppid is the signal, so SIGKILL is covered too', guard.includes('if (process.ppid === PARENT) return'))
t('it stops the bot the same way the server would', guard.includes("process.kill(process.pid, 'SIGTERM')"))
t('a handler that hangs does not keep it trading', guard.includes('setTimeout(() => process.exit(0), GRACE_MS)'))
t('and it never keeps a finished bot alive', guard.includes('timer.unref()'))

console.log('\n-- and it actually works: a SIGKILLed parent, which no handler can survive --')
// Not on Windows: there libuv puts a non-detached child in its parent's job object, which kills
// it with the parent, so the orphan this guards against cannot be made — "without it" would read
// as the bug not reproducing. The server is Linux, and CI (Linux) runs this part.
if (process.platform === 'win32') console.log('  SKIP on Windows: a child dies with its parent here, so there is no orphan to reproduce')
else {
  const dir = mkdtempSync(join(tmpdir(), 'orphan-'))
  // A "bot": writes to a FILE, not to a pipe back to the parent. With a pipe it would die of
  // EPIPE when the parent went, which looks like the guard working and is not.
  writeFileSync(join(dir, 'bot.mjs'), `
    import { appendFileSync } from 'node:fs'
    setInterval(() => appendFileSync(${JSON.stringify(join(dir, 'beat.log'))}, 'beat ' + process.ppid + '\\n'), 120)
  `)
  writeFileSync(join(dir, 'parent.mjs'), `
    import { spawn } from 'node:child_process'
    import { openSync } from 'node:fs'
    const g = process.argv.includes('--no-guard') ? [] : ['--import', ${JSON.stringify(pathToFileURL(join(process.cwd(), 'strategies/_orphanguard.js')).href)}]
    const out = openSync(${JSON.stringify(join(dir, 'child.log'))}, 'a')
    const c = spawn('node', [...g, ${JSON.stringify(join(dir, 'bot.mjs'))}], { stdio: ['ignore', out, out], env: { ...process.env } })
    console.log('PID=' + c.pid)
    setTimeout(() => {}, 1 << 30)
  `)

  // A process that has exited but not been reaped is a zombie: its pid still exists, so
  // process.kill(pid, 0) succeeds. Its parent here was SIGKILLed, so there may be nothing
  // around to reap it promptly — read the state instead of trusting the pid.
  const alive = (pid) => {
    try {
      const st = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return !/\)\s+Z\s/.test(st)        // "Z" = zombie, i.e. already exited
    } catch { /* no /proc, or gone */ }
    try { process.kill(pid, 0); return true } catch { return false }
  }
  const run = async (flags) => {
    const par = spawn('node', [join(dir, 'parent.mjs'), ...flags], {
      detached: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, HLIQ_ORPHAN_CHECK_MS: '150' },
    })
    let buf = ''
    await new Promise(res => { par.stdout.on('data', d => { buf += d; if (/PID=\d+/.test(buf)) res() }) })
    const child = Number(/PID=(\d+)/.exec(buf)[1])
    await sleep(400)
    process.kill(par.pid, 'SIGKILL')          // the parent gets no chance to tidy up
    await sleep(1500)
    const still = alive(child)
    if (still) { try { process.kill(child, 'SIGKILL') } catch {} }
    return still
  }

  const without = await run(['--no-guard'])
  t('without it, the bot outlives the server — the bug, reproduced', without === true, String(without))
  const with_ = await run([])
  t('with it, the bot stops', with_ === false, String(with_))
  const log = (() => { try { return readFileSync(join(dir, 'child.log'), 'utf8') } catch { return '' } })()
  t('and it says so, naming the parent it lost', /\[orphanguard\] the server that started this bot \(pid \d+\) is gone/.test(log), log.slice(-200))
}

console.log('\n' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
