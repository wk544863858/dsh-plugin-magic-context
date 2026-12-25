#!/usr/bin/env node
/**
 * Development hot-reload loop for a linked desktop install.
 *
 *   npm run dev
 *
 * `tsc --watch` incrementally rewrites the workspace's `lib/`, which is also
 * the realpath DSH imports when the desktop profile's dependency is a `link:`
 * to this checkout. DSH's built-in HMR already watches the profile patch even
 * with its module root disabled. After each successful compile this script
 * updates one ignored comment line in that patch, which makes HMR recompose
 * the profile and remount the adapter from the freshly built linked modules.
 * No tarball, pnpm reinstall, or host restart is needed per edit.
 *
 * This script edits ONLY its own `# magic-context dev-hmr build:` comment in
 * the desktop profile patch. It never touches other config, kills a process,
 * or publishes anything. `--no-signal` (or MAGIC_CONTEXT_DEV_HMR=0) gives a
 * build-only watcher for a non-linked install. See README "Develop with hot reload".
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const tsc = join(packageRoot, 'node_modules', 'typescript', 'bin', 'tsc')
const copyClient = join(packageRoot, 'scripts', 'copy-client.mjs')
const clientSource = join(packageRoot, 'src', 'client', 'index.js')
if (!existsSync(tsc)) {
  console.error('dev-hmr: TypeScript is not installed; run pnpm install first')
  process.exit(1)
}

const args = new Set(process.argv.slice(2))
const signalingEnabled = !args.has('--no-signal') && process.env.MAGIC_CONTEXT_DEV_HMR !== '0'
const profileDir = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'desktop')
const profilePatch = join(profileDir, 'cordis.patch.yml')
const installedPackage = join(profileDir, 'node_modules', 'dsh-plugin-magic-context')
const MARKER = '# magic-context dev-hmr build:'

const isLinked = () => {
  try {
    return realpathSync(installedPackage) === realpathSync(packageRoot)
  } catch {
    return false
  }
}

let linked = isLinked()
let sequence = 0
const lastSignal = { value: '' }
if (signalingEnabled && !linked) {
  console.warn(`dev-hmr: ${installedPackage} is not linked to this workspace; builds will run without HMR signals`)
}

/** Ask the already-running DSH HMR config watcher to recompose, without touching host processes. */
const signalHmr = reason => {
  if (!signalingEnabled) return false
  if (!linked && !(linked = isLinked())) {
    console.warn('dev-hmr: build succeeded, but the desktop install is not linked; no HMR signal sent')
    return false
  }
  try {
    const before = readFileSync(profilePatch, 'utf8')
    const eol = before.includes('\r\n') ? '\r\n' : '\n'
    const stamp = `${MARKER} ${Date.now().toString(36)}-${++sequence}${reason === '' ? '' : ` (${reason})`}`
    // HMR reads the patch text, not its mtime: a same-length timestamp could
    // theoretically collide, so the monotonic sequence guarantees new content.
    const markerPattern = /^# magic-context dev-hmr build:[^\r\n]*/m
    const after = markerPattern.test(before)
      ? before.replace(markerPattern, () => stamp)
      : `${before.replace(/(?:\r?\n)+$/, '')}${eol}${stamp}${eol}`
    if (after === before || after === lastSignal.value) return false
    writeFileSync(profilePatch, after, 'utf8')
    lastSignal.value = after
    console.log(`dev-hmr: build ok → requested DSH HMR recomposition (${stamp.slice(MARKER.length + 1)})`)
    return true
  } catch (error) {
    console.error(`dev-hmr: build ok, but could not signal DSH HMR: ${error.message}`)
    return false
  }
}

const copyBrowserHalf = () => {
  const result = spawnSync(process.execPath, [copyClient], { cwd: packageRoot, stdio: 'inherit' })
  if (result.status !== 0) console.error('dev-hmr: copy-client failed; keeping the previous lib/client.js')
  return result.status === 0
}

copyBrowserHalf()
let lastClientMtime = existsSync(clientSource) ? statSync(clientSource).mtimeMs : 0
if (lastClientMtime > 0) {
  watchFile(clientSource, { interval: 250 }, current => {
    if (current.mtimeMs === lastClientMtime) return
    lastClientMtime = current.mtimeMs
    if (copyBrowserHalf()) signalHmr('client')
  })
}

console.log(`dev-hmr: watching src/**/*.ts and src/client/index.js → lib/ (${signalingEnabled ? linked ? 'linked HMR signals on' : 'not linked yet' : 'build only'})`)
const compiler = spawn(
  process.execPath,
  [tsc, '-p', 'tsconfig.build.json', '--watch', '--preserveWatchOutput'],
  { cwd: packageRoot, stdio: ['inherit', 'pipe', 'pipe'] },
)

// Strip terminal color sequences so "Found 0 errors" is recognized on every
// terminal/pipe combination. Tee the compiler's own output for diagnostics.
const stripAnsi = value => value
  .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
  .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
const forward = edge => {
  let carry = ''
  return chunk => {
    const text = chunk.toString('utf8')
    edge.write(text)
    carry += stripAnsi(text)
    let newline
    while ((newline = carry.indexOf('\n')) >= 0) {
      const line = carry.slice(0, newline).trim()
      carry = carry.slice(newline + 1)
      // tsc prints this only after the whole incremental emit completed.
      if (/Found 0 errors\.(?: Watching for file changes\.)?$/.test(line)) signalHmr('typescript')
    }
  }
}
compiler.stdout.on('data', forward(process.stdout))
compiler.stderr.on('data', forward(process.stderr))

let stopping = false
const stop = signal => {
  if (stopping) return
  stopping = true
  if (lastClientMtime > 0) unwatchFile(clientSource)
  if (compiler.exitCode === null) compiler.kill(signal === 'SIGINT' ? 'SIGINT' : 'SIGTERM')
}
process.on('SIGINT', () => stop('SIGINT'))
process.on('SIGTERM', () => stop('SIGTERM'))

compiler.on('error', error => {
  console.error(`dev-hmr: failed to start tsc: ${error.message}`)
  process.exit(1)
})
compiler.on('exit', (code, signal) => {
  if (lastClientMtime > 0) unwatchFile(clientSource)
  if (signal !== null && !stopping) process.kill(process.pid, signal)
  else process.exit(code ?? 0)
})
