/**
 * Croli native sidecar runtime: process lifecycle only.
 *
 * Scope of this module — deliberately limited:
 *
 *   - resolve a `croli-server` binary from a caller-supplied path (plugin
 *     resource root, never a hardcoded install directory);
 *   - spawn it under a minimal, explicitly constructed environment;
 *   - mint loopback tokens per start and keep them out of every log/report;
 *   - validate the port-file handoff and run a pluggable readiness check;
 *   - enforce a startup timeout, surface early exits, dedupe concurrent
 *     `start()` calls, and stop only the child this instance owns.
 *
 * What this module is NOT:
 *
 *   - it is not a provider, adapter, catalog, or auth implementation;
 *   - it does not know the Croli business API and makes no claims about it;
 *   - it never reads or writes a user `auth.json` and never contacts a remote
 *     service (the readiness probe only talks to the loopback listener this
 *     instance just started);
 *   - `ready` here means "the loopback listener answered an authenticated
 *     health probe", i.e. processReady. It does NOT mean a model gateway is
 *     initialized or that any provider credential is valid; every status
 *     object therefore carries `modelReady: false` as a literal, and the
 *     integration layer owns the real capability check.
 *
 * Launch contract provenance (read-only inspection of first-party source):
 * `app.asar!electron/dist/main/sidecar.js` spawns
 * `spawn(binaryPath, [], { env: {...} })` with CROLI_HOST=127.0.0.1,
 * CROLI_PORT, CROLI_PORT_FILE, CROLI_TOKEN, CROLI_ELECTRON_BROWSER_TOKEN,
 * CROLI_STATIC_DIR, CROLI_DATA_DIR, CROLI_LOG_DIR and the optional
 * CROLI_DESKTOP / CROLI_COMPUTER_USE / CROLI_ELECTRON_HOST_PID /
 * CROLI_ELECTRON_HOST_EXE markers; it also deletes CROLI_DISABLE_AUTH before
 * spawning. `app.asar!electron/dist/main/sidecar-readiness.js` waits for a
 * numeric port file and then POSTs `/api/health` with
 * `Authorization: Bearer <token>`, accepting any 2xx. Those two behaviours are
 * reproduced here as the default readiness check; anything else about the
 * gateway is unknown to this module.
 *
 * Importing this module has no side effects: no process is spawned, no file is
 * written, no timer is armed.
 *
 * @module dsh-croli-connect/native-runtime
 */

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/** States this instance can report. `ready` never means model-ready. */
export const RUNTIME_STATES = Object.freeze([
  'idle',
  'starting',
  'ready',
  'stopping',
  'stopped',
  'failed',
])

/** Default Windows binary layout inside a plugin's own resources. */
const DEFAULT_BINARY_CANDIDATES = Object.freeze([
  'resources/bin/x64/croli-server.exe',
  'resources/bin/croli-server.exe',
  'bin/x64/croli-server.exe',
  'bin/croli-server.exe',
  'resources/bin/x64/croli-server',
  'resources/bin/croli-server',
])

/**
 * Variables a spawned process needs to be usable at all. Everything else in
 * the host's environment — API keys, cloud tokens, proxy credentials, DSH
 * internals — is deliberately not forwarded. A caller that genuinely needs
 * more must pass it through `extraEnv`, which is visible at the call site.
 *
 * `PATH` is deliberately absent from both lists: it is rebuilt below from an
 * explicit Node runtime plus the OS bin directories. Inheriting the host `PATH`
 * would hand the sidecar every tool and package directory the DSH process has.
 */
const BASE_ENV_KEYS_WIN32 = Object.freeze(['SystemRoot', 'SystemDrive', 'windir', 'TEMP', 'TMP', 'PATHEXT'])
const BASE_ENV_KEYS_POSIX = Object.freeze(['HOME', 'TMPDIR', 'LANG', 'LC_ALL'])

/** The desktop shell deletes this before spawning; a plugin must never set it. */
const FORBIDDEN_ENV_KEYS = Object.freeze(['CROLI_DISABLE_AUTH'])

/**
 * Signal names a diagnostic may name explicitly. Anything else is reported as
 * `other`, so an unexpected value can never smuggle text into a status field.
 * @type {ReadonlySet<string>}
 */
export const KNOWN_SIGNALS = Object.freeze(new Set([
  'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS',
  'SIGFPE', 'SIGKILL', 'SIGUSR1', 'SIGSEGV', 'SIGUSR2', 'SIGPIPE', 'SIGALRM',
  'SIGTERM', 'SIGCHLD', 'SIGCONT', 'SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU',
]))

/**
 * Reduce a Node exit report to two safe primitives.
 *
 * The exit code is a number or `null`; the signal becomes a known enum name or
 * `null`. Nothing else from the child's exit travels — no message, no path, no
 * stderr text, no `error` object.
 *
 * @param {number | null | undefined} code
 * @param {string | null | undefined} signal
 * @returns {{ exitCode: number | null, signalName: string | null }}
 */
export function describeExit(code, signal) {
  const exitCode = typeof code === 'number' && Number.isInteger(code) ? code : null
  const signalName = typeof signal === 'string' && KNOWN_SIGNALS.has(signal) ? signal : null
  return { exitCode, signalName }
}

export class CroliRuntimeError extends Error {
  /**
   * @param {string} message already-redacted message text
   * @param {string} code stable machine code
   * @param {{ cause?: unknown, exitCode?: number | null, signalName?: string | null, stderrLog?: string | null }} [options]
   */
  constructor(message, code, options = {}) {
    super(message, options)
    this.name = 'CroliRuntimeError'
    this.code = code
    // Diagnostic primitives only. `exitCode` is a plain integer, `signalName` is
    // a known enum member, and `stderrLog` is the private file the capture went
    // to — never its contents. A caller may surface these; it must not surface
    // `message` or `cause`.
    const { exitCode, signalName } = describeExit(options.exitCode, options.signalName)
    this.exitCode = exitCode
    this.signalName = signalName
    this.stderrLog = typeof options.stderrLog === 'string' ? options.stderrLog : null
  }
}

/**
 * Resolve the sidecar binary from an explicit path or from a plugin root.
 *
 * Nothing here may assume an OS-level install location: the binary has to come
 * from the plugin's own resources (or an explicit override the user chose), so
 * the plugin keeps working after the Croli desktop client is uninstalled.
 *
 * @param {{ binaryPath?: string, pluginRoot?: string, candidates?: string[] }} [options]
 * @returns {string} absolute path to an existing regular file
 */
export function resolveBinaryPath(options = {}) {
  const explicit = options.binaryPath
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    const absolute = resolve(explicit)
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      throw new CroliRuntimeError(
        `croli-server binary not found at the configured path: ${absolute}`,
        'binary_not_found',
      )
    }
    return absolute
  }

  const root = options.pluginRoot
  if (typeof root !== 'string' || root.trim() === '') {
    throw new CroliRuntimeError(
      'resolveBinaryPath needs either binaryPath or pluginRoot; refusing to guess an install location',
      'binary_not_configured',
    )
  }
  const absoluteRoot = resolve(root)
  const candidates = options.candidates ?? DEFAULT_BINARY_CANDIDATES
  const searched = []
  for (const relative of candidates) {
    const candidate = join(absoluteRoot, relative)
    searched.push(candidate)
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  throw new CroliRuntimeError(
    `croli-server binary not found under the plugin resources; searched: ${searched.join(', ')}`,
    'binary_not_found',
  )
}

/**
 * A random URL-safe token. 32 bytes matches the desktop shell's own token
 * length; tokens are minted per start and never persisted.
 */
export function mintToken() {
  return randomBytes(32).toString('base64url')
}

/** Short, non-reversible id so logs and tests can correlate a token without holding it. */
export function tokenIdOf(token) {
  if (typeof token !== 'string' || token === '') return null
  return createHash('sha256').update(token).digest('hex').slice(0, 8)
}

/** Replace every known secret occurrence with a placeholder. */
export function redactSecrets(text, secrets) {
  let output = String(text)
  for (const secret of secrets ?? []) {
    if (typeof secret === 'string' && secret.length >= 8) output = output.split(secret).join('<REDACTED>')
  }
  return output
}

/** A parsed port-file value must be an integer in 1..65535. */
export function parsePortFile(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  const port = Number(text)
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null
  return port
}

/** True when the given path names a Node executable, by file name only. */
function isNodeExecutable(candidate) {
  const name = basename(candidate).toLowerCase()
  return name === 'node' || name === 'node.exe'
}

/**
 * Decide which directory supplies the child's Node interpreter.
 *
 * Precedence: an explicit `nodePath`, else `process.execPath` when — and only
 * when — it really is a Node executable. A DSH plugin can be hosted by another
 * runtime (Electron, Bun, a packaged binary), so `process.execPath` is not
 * assumed to be Node: a non-Node host must configure `nodePath` rather than get
 * a silently broken launch. Nothing is ever downloaded or installed here.
 *
 * @param {string | undefined} nodePath
 * @param {string} [hostExecPath] overridable only so tests can model a non-Node host
 * @returns {string} absolute directory containing the Node executable
 */
export function resolveNodeDir(nodePath, hostExecPath = process.execPath) {
  if (typeof nodePath === 'string' && nodePath.trim() !== '') {
    const absolute = resolve(nodePath)
    // An explicitly configured runtime must be real; silently falling back to
    // the host would hide a misconfiguration until the sidecar misbehaves.
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      throw new CroliRuntimeError(
        `configured nodePath is not an existing file: ${absolute}`,
        'node_runtime_invalid',
      )
    }
    return dirname(absolute)
  }
  if (isNodeExecutable(hostExecPath) && existsSync(hostExecPath)) return dirname(resolve(hostExecPath))
  throw new CroliRuntimeError(
    'cannot determine a Node runtime for croli-server: this host process is not Node '
      + `(${hostExecPath}); set options.nodePath to a Node executable explicitly `
      + '(no runtime is installed automatically)',
    'node_runtime_unconfigured',
  )
}

/** OS directories that must be on PATH for a Windows child to work at all. */
function osBinDirs(platform, env) {
  if (platform !== 'win32') return []
  const root = env.SystemRoot ?? env.windir
  if (typeof root !== 'string' || root === '') return []
  return [join(root, 'System32'), root]
}

/** Case-insensitive on Windows, order-preserving, empties dropped. */
function dedupePath(entries, platform = process.platform) {
  const seen = new Set()
  const output = []
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry === '') continue
    const key = platform === 'win32' ? entry.toLowerCase() : entry
    if (seen.has(key)) continue
    seen.add(key)
    output.push(entry)
  }
  return output
}

/**
 * Build the child environment. Exported so tests and reviewers can assert the
 * exact plan; the result contains live secrets, so it is not part of `status()`.
 *
 * Windows isolation note: this function does not claim that `CROLI_DATA_DIR`
 * isolates global credentials. `APPDATA`, `LOCALAPPDATA`, `USERPROFILE` and the
 * like are not synthesized here — an integration layer that needs a redirected
 * Windows profile must pass them explicitly through `extraEnv`, where the
 * choice is visible and auditable.
 *
 * @param {{
 *   sourceEnv?: NodeJS.ProcessEnv,
 *   home: string, dataDir: string, logDir?: string, staticDir?: string,
 *   portFile: string, port?: number,
 *   token: string, browserToken: string,
 *   nodePath?: string, desktop?: boolean, computerUse?: boolean,
 *   linkHostLifecycle?: boolean,
 *   extraEnv?: Record<string, string | undefined>,
 * }} input
 * @returns {Record<string, string>}
 */
export function buildChildEnv(input) {
  const platform = process.platform
  const source = input.sourceEnv ?? process.env
  const env = {}

  const baseKeys = platform === 'win32' ? BASE_ENV_KEYS_WIN32 : BASE_ENV_KEYS_POSIX
  for (const key of baseKeys) {
    const value = source[key]
    if (typeof value === 'string' && value !== '') env[key] = value
  }

  // The sidecar locates a Node interpreter on PATH. The host PATH is never
  // inherited: PATH is rebuilt from a single explicit Node runtime directory
  // plus the OS bin directories, so the child cannot reach unrelated tooling
  // and package directories that happen to be on the DSH process PATH.
  const nodeDir = resolveNodeDir(input.nodePath)
  const pathEntries = [nodeDir, ...osBinDirs(platform, env)]
  env.PATH = dedupePath(pathEntries).join(platform === 'win32' ? ';' : ':')

  env.CROLI_HOST = '127.0.0.1'
  env.CROLI_PORT = String(input.port ?? 0)
  env.CROLI_PORT_FILE = input.portFile
  env.CROLI_TOKEN = input.token
  env.CROLI_ELECTRON_BROWSER_TOKEN = input.browserToken
  env.CROLI_HOME = input.home
  env.CROLI_DATA_DIR = input.dataDir
  if (input.logDir) env.CROLI_LOG_DIR = input.logDir
  if (input.staticDir) env.CROLI_STATIC_DIR = input.staticDir

  // CROLI_DESKTOP only marks the process as the desktop shell's sidecar so the
  // server installs missing ACP adapters; it is not a gateway switch. Both
  // markers stay off unless the caller asks for a desktop-shaped launch.
  if (input.desktop === true) env.CROLI_DESKTOP = '1'
  if (input.computerUse === true) env.CROLI_COMPUTER_USE = '1'
  if (input.linkHostLifecycle === true) {
    env.CROLI_ELECTRON_HOST_PID = String(process.pid)
    env.CROLI_ELECTRON_HOST_EXE = process.execPath
  }

  for (const [key, value] of Object.entries(input.extraEnv ?? {})) {
    if (FORBIDDEN_ENV_KEYS.includes(key)) {
      throw new CroliRuntimeError(
        `${key} must not be set by a plugin; the desktop shell removes it before spawning`,
        'forbidden_env',
      )
    }
    if (value === undefined) continue
    env[key] = value
  }

  return env
}

/** Default readiness probe: authenticated POST /api/health on the loopback port. */
async function defaultHealthProbe({ port, token, timeoutMs, signal }) {
  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolvePromise(value)
    }
    const attempt = request({
      host: '127.0.0.1',
      port,
      path: '/api/health',
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal,
      agent: false,
      timeout: timeoutMs,
    })
    attempt.once('response', (response) => {
      const status = response.statusCode ?? 0
      response.resume()
      response.destroy()
      finish({ ok: status >= 200 && status < 300, detail: `http ${status}` })
    })
    // The listener can accept connections before the app can answer them.
    attempt.once('error', (error) => finish({ ok: false, detail: error?.code ?? 'request_failed' }))
    attempt.once('timeout', () => {
      attempt.destroy()
      finish({ ok: false, detail: 'request_timeout' })
    })
    attempt.end()
  })
}

/**
 * Owns exactly one `croli-server` child process.
 *
 * Lifecycle guarantees, all covered by `scripts/native-runtime.test.mjs`:
 *
 *   - `start()` is idempotent while starting (one child) and while ready
 *     (returns the same runtime); every successful start increments
 *     `runtimeId` and mints a fresh token pair, which supersedes the previous
 *     one. A restart therefore never reuses a token or a port file;
 *   - a failed start terminates the child it started and removes its own port
 *     file, then reports `failed`; it never leaves a running process behind;
 *   - `stop()` only signals the child this instance holds, waits for it, and
 *     escalates to SIGKILL after `killGraceMs`. It never enumerates processes,
 *     so an independently started Croli instance cannot be hit by it;
 *   - port files live in a directory this instance created via `mkdtemp` and
 *     are removed on stop; a caller-supplied `portFileDir` is never deleted.
 *
 * Known boundary: this class controls the root process only. Croli may spawn
 * its own ACP/helper children, and on Windows there is no portable job-object
 * binding in `node:child_process`. No `taskkill /T` fallback is implemented on
 * purpose — killing by image name would hit unrelated Croli installs. Tree
 * cleanup needs a Windows job object (or a shutdown handshake over the business
 * API) and must be added deliberately, not guessed at.
 */
export class CroliNativeRuntime {
  #options
  #state = 'idle'
  #child = null
  #childStartedAt = null
  #runtimeId = 0
  #runtime = null
  #portFile = null
  #ownedPortDir = null
  #startPromise = null
  #startPromiseGeneration = -1
  #startGeneration = 0
  #warnings = []
  #lastError = null
  /**
   * Diagnostic primitives of the last failed start; reset at the start of every
   * attempt so a stale exit code is never attributed to a newer one.
   * @type {{ exitCode: number | null, signalName: string | null, stderrLog: string | null }}
   */
  #lastExit = { exitCode: null, signalName: null, stderrLog: null }

  /**
   * @param {{
   *   binaryPath?: string,
   *   pluginRoot?: string,
   *   dataDir: string,
   *   logDir?: string,
   *   staticDir?: string,
   *   nodePath?: string,
   *   portFileDir?: string,
   *   startupTimeoutMs?: number,
   *   killGraceMs?: number,
   *   desktop?: boolean,
   *   computerUse?: boolean,
   *   linkHostLifecycle?: boolean,
   *   extraEnv?: Record<string, string | undefined>,
   *   readinessCheck?: (context: {
   *     port: number, token: string, timeoutMs: number, signal: AbortSignal,
   *   }) => Promise<{ ok: boolean, detail?: string }>,
   *   stderrLogPath?: () => string,
   *   logger?: { debug?: Function, warn?: Function, error?: Function },
   * }} options
   */
  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new CroliRuntimeError('CroliNativeRuntime needs an options object', 'bad_options')
    }
    if (typeof options.dataDir !== 'string' || options.dataDir.trim() === '') {
      throw new CroliRuntimeError('dataDir is required: CROLI_DATA_DIR must be explicit', 'bad_options')
    }
    this.#options = {
      binaryPath: options.binaryPath,
      pluginRoot: options.pluginRoot,
      dataDir: resolve(options.dataDir),
      logDir: options.logDir ? resolve(options.logDir) : undefined,
      staticDir: options.staticDir ? resolve(options.staticDir) : undefined,
      nodePath: options.nodePath,
      portFileDir: options.portFileDir ? resolve(options.portFileDir) : undefined,
      startupTimeoutMs: options.startupTimeoutMs ?? 30_000,
      killGraceMs: options.killGraceMs ?? 5_000,
      desktop: options.desktop === true,
      computerUse: options.computerUse === true,
      linkHostLifecycle: options.linkHostLifecycle === true,
      extraEnv: options.extraEnv ?? {},
      readinessCheck: options.readinessCheck,
      // A function rather than a path, so a caller may derive it from a dataDir
      // it reconfigures between starts. Resolution happens per start.
      stderrLogPath: typeof options.stderrLogPath === 'function' ? options.stderrLogPath : undefined,
      logger: options.logger,
    }
  }

  /** Redacted snapshot. Safe to log; contains no token material. */
  status() {
    const pid = this.#child?.pid ?? null
    return {
      state: this.#state,
      ready: this.#state === 'ready',
      processReady: this.#state === 'ready',
      modelReady: false,
      runtimeId: this.#runtimeId || null,
      pid,
      port: this.#runtime?.port ?? null,
      serverUrl: this.#runtime?.serverUrl ?? null,
      tokenId: this.#runtime?.tokenId ?? null,
      binaryPath: this.#runtime?.binaryPath ?? null,
      dataDir: this.#options.dataDir,
      staticDir: this.#options.staticDir ?? null,
      warnings: [...this.#warnings],
      startedAt: this.#childStartedAt,
      uptimeMs: this.#childStartedAt === null ? null : Date.now() - this.#childStartedAt,
      lastError: this.#lastError,
      // Diagnostic primitives from the most recent failed start. Numeric exit
      // code, known signal enum, and the private capture path only — never the
      // captured text, a message, or a `cause`.
      exitCode: this.#lastExit.exitCode,
      signalName: this.#lastExit.signalName,
      stderrLog: this.#lastExit.stderrLog,
    }
  }

  /**
   * Secrets for the integration layer. Returns null unless the runtime is
   * ready. Do not log the result.
   */
  runtime() {
    if (this.#state !== 'ready' || this.#runtime === null) return null
    return {
      runtimeId: this.#runtime.runtimeId,
      pid: this.#runtime.pid,
      port: this.#runtime.port,
      serverUrl: this.#runtime.serverUrl,
      accessToken: this.#runtime.accessToken,
      browserBridgeToken: this.#runtime.browserBridgeToken,
    }
  }

  /** Resolved binary path; throws the same way `start()` would. */
  binaryPath() {
    return resolveBinaryPath({ binaryPath: this.#options.binaryPath, pluginRoot: this.#options.pluginRoot })
  }

  /**
   * Start the sidecar, or return the already-running one.
   *
   * `#startGeneration` is bumped whenever a newer generation is requested (a
   * `restart()` or a `stop()`). An in-flight `#doStart` compares it after every
   * await and, when superseded, tears down the child it spawned and rejects with
   * `start_superseded` — so a cancelled start never installs a stale runtime
   * over the new one, and never leaves its process behind.
   *
   * @returns {Promise<ReturnType<CroliNativeRuntime['runtime']>>}
   */
  async start() {
    if (this.#state === 'ready' && this.#runtime !== null) return this.runtime()
    // A still-pending start from a superseded generation must not be handed to
    // the caller: it is about to reject with `start_superseded`.
    if (this.#startPromise !== null && this.#startPromiseGeneration === this.#startGeneration) {
      return this.#startPromise
    }
    const generation = ++this.#startGeneration
    const promise = this.#doStart(generation)
    this.#startPromise = promise
    this.#startPromiseGeneration = generation
    // Detach without creating an unhandled rejection: the caller owns `promise`,
    // and the bookkeeping must not clobber a newer start that replaced this one.
    promise
      .finally(() => {
        if (this.#startPromise === promise) {
          this.#startPromise = null
          this.#startPromiseGeneration = -1
        }
      })
      .catch(() => {})
    return promise
  }

  async #doStart(generation) {
    this.#state = 'starting'
    this.#warnings = []
    this.#lastError = null
    this.#lastExit = { exitCode: null, signalName: null, stderrLog: null }
    this.#runtime = null
    const superseded = () => generation !== this.#startGeneration

    let binaryPath
    try {
      binaryPath = this.binaryPath()
    } catch (error) {
      this.#state = 'failed'
      this.#lastError = error.message
      throw error
    }

    // A static dir is only advertised when it really is a directory; pretending
    // would make the server serve a broken UI in a way that looks like a
    // gateway fault.
    if (this.#options.staticDir !== undefined) {
      let ok = false
      try {
        ok = statSync(this.#options.staticDir).isDirectory()
      } catch {
        ok = false
      }
      if (!ok) {
        this.#state = 'failed'
        const error = new CroliRuntimeError(
          `staticDir is not an existing directory: ${this.#options.staticDir}`,
          'static_dir_invalid',
        )
        this.#lastError = error.message
        throw error
      }
    } else {
      this.#warnings.push('static_dir_not_configured')
    }

    const runtimeId = this.#runtimeId + 1
    const token = mintToken()
    const browserToken = mintToken()
    const secrets = [token, browserToken]

    // Preparation is fallible too: mkdtemp can fail and buildChildEnv rejects a
    // forbidden override or an unresolvable Node runtime. Everything that can
    // throw before a child exists therefore shares one guarded block, so the
    // instance reports `failed` and never keeps a port directory it created.
    let portFile
    let ownedPortDir = null
    let env
    try {
      const portDir = this.#options.portFileDir ?? mkdtempSync(join(tmpdir(), 'croli-connect-'))
      if (this.#options.portFileDir === undefined) ownedPortDir = portDir
      this.#ownedPortDir = ownedPortDir
      portFile = join(portDir, `croli-port-${process.pid}-${randomBytes(6).toString('hex')}.port`)
      this.#portFile = portFile
      rmSync(portFile, { force: true })

      env = buildChildEnv({
        home: this.#options.dataDir,
        dataDir: this.#options.dataDir,
        logDir: this.#options.logDir,
        staticDir: this.#options.staticDir,
        portFile,
        port: 0,
        token,
        browserToken,
        nodePath: this.#options.nodePath,
        desktop: this.#options.desktop,
        computerUse: this.#options.computerUse,
        linkHostLifecycle: this.#options.linkHostLifecycle,
        extraEnv: this.#options.extraEnv,
      })
    } catch (error) {
      this.#lastError = redactSecrets(error?.message ?? String(error), secrets)
      // Only this attempt's own artifacts: a newer generation may already own
      // the instance fields, and deleting those would break it.
      this.#cleanupOwnedPortArtifacts(portFile, ownedPortDir)
      this.#child = null
      this.#runtime = null
      this.#state = 'failed'
      throw error
    }

    // stderr capture: a plain file descriptor, never a pipe. This host denies
    // captured stdio pipes, and a file handle gives the child a real sink it can
    // write to even while it is dying. The file is appended to only inside the
    // caller's private log directory.
    //
    // The parent's copy of the fd is closed as soon as spawn returns: the child
    // holds its own duplicate, so keeping ours open would merely leak a handle
    // (and keep the file locked on Windows) for no diagnostic benefit.
    const stderrLog = typeof this.#options.stderrLogPath === 'function'
      ? this.#options.stderrLogPath()
      : null
    let stderrFd = null
    if (typeof stderrLog === 'string') {
      try {
        stderrFd = openSync(stderrLog, 'a', 0o600)
      } catch {
        // An unwritable log directory must not become a startup failure; the
        // capture is a diagnostic, not a requirement.
        this.#warnings.push('stderr_log_unavailable')
        stderrFd = null
      }
    }

    // Node duplicates the fd into the child, so `ignore` for stdin/stdout and our
    // own descriptor for stderr leaves no stdio pipe anywhere.
    let child
    try {
      child = spawn(binaryPath, [], {
        env,
        stdio: ['ignore', 'ignore', stderrFd === null ? 'ignore' : stderrFd],
        windowsHide: true,
      })
    } catch (error) {
      if (stderrFd !== null) closeSync(stderrFd)
      this.#cleanupOwnedPortArtifacts(portFile, ownedPortDir)
      this.#state = 'failed'
      const wrapped = new CroliRuntimeError(
        redactSecrets(`failed to spawn croli-server: ${error?.message ?? String(error)}`, secrets),
        'spawn_failed',
        { cause: error, stderrLog: typeof stderrLog === 'string' ? stderrLog : null },
      )
      this.#lastError = wrapped.message
      throw wrapped
    }

    // The child owns its duplicate now.
    if (stderrFd !== null) {
      closeSync(stderrFd)
      stderrFd = null
    }

    this.#child = child
    this.#childStartedAt = Date.now()

    let exitInfo = null
    const onExit = (code, signal) => {
      exitInfo = { code, signal }
    }
    child.once('exit', onExit)
    child.once('error', onExit)

    try {
      const port = await this.#waitForReady({ child, portFile, token, secrets, superseded })
      // A restart() or stop() landed while this start was waiting: the child it
      // owns is no longer wanted, so it is torn down before reporting failure
      // rather than installed as the current generation.
      if (superseded()) throw this.#supersededError()
      if (exitInfo !== null) {
        const { exitCode, signalName } = describeExit(exitInfo.code, exitInfo.signal)
        throw new CroliRuntimeError(
          `croli-server exited during startup (code=${exitCode}, signal=${signalName})`,
          'exited_early',
          { exitCode, signalName, stderrLog },
        )
      }
      this.#runtimeId = runtimeId
      this.#runtime = {
        runtimeId,
        pid: child.pid ?? null,
        port,
        serverUrl: `http://127.0.0.1:${port}`,
        accessToken: token,
        browserBridgeToken: browserToken,
        tokenId: tokenIdOf(token),
        binaryPath,
      }
      this.#state = 'ready'
      this.#options.logger?.debug?.(`dsh-croli-connect: sidecar ready pid=${child.pid} port=${port} tokenId=${tokenIdOf(token)}`)
      return this.runtime()
    } catch (error) {
      const redacted = redactSecrets(error?.message ?? String(error), secrets)
      const existing = error instanceof CroliRuntimeError && error.message === redacted
      // Attach the exit report to whatever failure path this attempt took, so a
      // timeout or a health failure still reports how (or whether) the child
      // died. Nothing here re-enables the raw message.
      const { exitCode, signalName } = describeExit(exitInfo?.code, exitInfo?.signal)
      const wrapped = existing
        ? error
        : new CroliRuntimeError(redacted, error?.code ?? 'start_failed', {
          cause: error,
          exitCode,
          signalName,
          stderrLog,
        })
      if (wrapped.exitCode === null) wrapped.exitCode = exitCode
      if (wrapped.signalName === null) wrapped.signalName = signalName
      if (wrapped.stderrLog === null) wrapped.stderrLog = stderrLog
      // Record the primitives so `status()` can report them after the fact.
      this.#lastExit = { exitCode, signalName, stderrLog }
      // A failed start must not leave the child or the handoff file behind.
      await this.#terminate(child)
      if (this.#child === child) this.#child = null
      // Scoped to this attempt: when superseded, the newer generation already
      // owns the instance port fields and must keep its handoff file.
      this.#cleanupOwnedPortArtifacts(portFile, ownedPortDir)
      // A superseded start must not overwrite the state of the generation that
      // replaced it; only a genuine failure marks the instance `failed`.
      if (!superseded()) {
        this.#lastError = wrapped.message
        this.#state = 'failed'
        this.#options.logger?.error?.(`dsh-croli-connect: sidecar start failed: ${wrapped.message}`)
      }
      throw wrapped
    } finally {
      child.removeListener('exit', onExit)
      child.removeListener('error', onExit)
    }
  }

  /** Raised when a newer start/stop generation took over an in-flight start. */
  #supersededError() {
    return new CroliRuntimeError(
      'this start() was superseded by a newer start()/stop()/restart(); its child was terminated',
      'start_superseded',
    )
  }

  async #waitForReady({ child, portFile, token, secrets, superseded }) {
    const deadline = Date.now() + this.#options.startupTimeoutMs
    const controller = new AbortController()
    const { signal } = controller
    let phase = 'port'
    let lastDetail = 'port file not read'

    const remaining = () => Math.max(0, deadline - Date.now())
    const timeoutError = () => new CroliRuntimeError(
      phase === 'port'
        ? `timed out waiting for the croli-server port file after ${this.#options.startupTimeoutMs}ms (${lastDetail})`
        : `timed out waiting for the croli-server health probe after ${this.#options.startupTimeoutMs}ms (${lastDetail})`,
      phase === 'port' ? 'port_timeout' : 'health_timeout',
    )

    try {
      // Phase 1: the port file only proves something is listening.
      while (true) {
        if (superseded()) throw this.#supersededError()
        if (remaining() === 0) throw timeoutError()
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new CroliRuntimeError(
            `croli-server exited before becoming ready (code=${child.exitCode}, signal=${child.signalCode})`,
            'exited_early',
          )
        }
        try {
          const raw = readFileSync(portFile, 'utf8')
          const port = parsePortFile(raw)
          if (port !== null) {
            // Phase 2: an authenticated health answer is the readiness bar.
            phase = 'health'
            const probe = this.#options.readinessCheck ?? defaultHealthProbe
            const portReadyAt = Date.now()
            while (true) {
              if (superseded()) throw this.#supersededError()
              if (remaining() === 0) throw timeoutError()
              if (child.exitCode !== null || child.signalCode !== null) {
                throw new CroliRuntimeError(
                  `croli-server exited before answering the health probe (code=${child.exitCode}, signal=${child.signalCode})`,
                  'exited_early',
                )
              }
              const result = await probe({
                port,
                token,
                timeoutMs: Math.max(1, Math.min(5_000, remaining())),
                signal,
              }).catch((error) => ({ ok: false, detail: redactSecrets(error?.message ?? 'probe_failed', secrets) }))
              if (result?.ok === true) {
                this.#options.logger?.debug?.(
                  `dsh-croli-connect: health probe ok after ${Date.now() - portReadyAt}ms`,
                )
                return port
              }
              lastDetail = result?.detail ?? 'health probe failed'
              await delay(Math.min(Math.max(1, remaining()), 100), undefined, { signal }).catch(() => {})
            }
          }
          lastDetail = `invalid port file content: ${redactSecrets(raw.slice(0, 32), secrets)}`
        } catch (error) {
          if (error instanceof CroliRuntimeError) throw error
          lastDetail = redactSecrets(error?.message ?? String(error), secrets)
        }
        await delay(Math.min(Math.max(1, remaining()), 50), undefined, { signal }).catch(() => {})
      }
    } finally {
      controller.abort()
    }
  }

  /**
   * Terminate only the child passed in. Graceful signal first, SIGKILL after
   * `killGraceMs`; resolves even if the process never reports exit so a caller
   * is never wedged by a wedged child.
   */
  async #terminate(child) {
    if (child === null || child === undefined) return
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise((settle) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(graceTimer)
        clearTimeout(giveUpTimer)
        child.removeListener('exit', finish)
        child.removeListener('error', finish)
        settle()
      }
      child.once('exit', finish)
      child.once('error', finish)
      const graceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            /* already gone */
          }
        }
      }, this.#options.killGraceMs)
      const giveUpTimer = setTimeout(finish, this.#options.killGraceMs * 2)
      graceTimer.unref?.()
      giveUpTimer.unref?.()
      try {
        child.kill('SIGTERM')
      } catch {
        finish()
      }
    })
  }

  /**
   * Remove our own port file, and our own mkdtemp directory if we made one.
   *
   * A superseded start must clean up only the artifacts it created: a newer
   * generation may already own `#portFile`/`#ownedPortDir`, and deleting those
   * would pull the handoff file out from under it. Both may be passed in
   * explicitly, and the instance fields are cleared only when they still point
   * at the artifacts being removed.
   */
  #cleanupOwnedPortArtifacts(portFile = this.#portFile, ownedDir = this.#ownedPortDir) {
    if (portFile !== null && portFile !== undefined) {
      try {
        rmSync(portFile, { force: true })
      } catch {
        /* the child may still be tearing down; a retry would add nothing */
      }
      if (this.#portFile === portFile) this.#portFile = null
    }
    if (ownedDir !== null && ownedDir !== undefined) {
      // Refuse to recurse into anything but a directory we created in tmpdir.
      const absolute = resolve(ownedDir)
      const tmpRoot = resolve(tmpdir())
      if (isAbsolute(absolute) && absolute.startsWith(tmpRoot) && absolute !== tmpRoot) {
        try {
          rmSync(absolute, { recursive: true, force: true })
        } catch {
          /* best effort in-process cleanup */
        }
      }
      if (this.#ownedPortDir === ownedDir) this.#ownedPortDir = null
    }
  }

  /**
   * Stop the sidecar this instance owns. Stopping an idle or already-stopped
   * instance is a no-op, not an error.
   *
   * Cancelling an in-flight start first: the generation is bumped so a start
   * still waiting for readiness observes `superseded`, terminates its own child,
   * and rejects with `start_superseded` instead of racing this stop.
   */
  async stop() {
    // Cancel any in-flight start first. This only bumps the generation: the
    // start observes it at its next checkpoint and tears down the child it
    // spawned. Waiting for that start here would deadlock on a readiness probe
    // that never settles, so the child is terminated directly below instead.
    this.#startGeneration += 1

    const child = this.#child
    if (child === null) {
      this.#cleanupOwnedPortArtifacts()
      if (this.#state !== 'failed') this.#state = this.#state === 'idle' ? 'idle' : 'stopped'
      this.#runtime = null
      return
    }
    this.#state = 'stopping'
    this.#runtime = null
    await this.#terminate(child)
    if (this.#child === child) this.#child = null
    this.#cleanupOwnedPortArtifacts()
    this.#childStartedAt = null
    this.#state = 'stopped'
    this.#options.logger?.debug?.(`dsh-croli-connect: sidecar stopped pid=${child.pid}`)
  }

  /** Alias for plugin teardown hooks. */
  async dispose() {
    await this.stop()
  }

  /**
   * Stop, then start again with a brand new token pair, port file, and
   * `runtimeId`. Nothing from the previous generation is reused, so a caller
   * holding the old `runtime()` cannot talk to the new process.
   *
   * Safe to call while a `start()` is still waiting for readiness: that start is
   * cancelled and rejects with `start_superseded`, and this call resolves with
   * the new generation once it is ready.
   */
  async restart() {
    await this.stop()
    return this.start()
  }
}
