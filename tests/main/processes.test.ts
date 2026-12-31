import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import path from 'path'

import { commandLineToArgv } from './commandLineToArgv'

type StoreData = Record<string, unknown>
type MockWebContents = {
  isDestroyed: () => boolean
  send: ReturnType<typeof vi.fn>
  once: ReturnType<typeof vi.fn>
}

const storeData: StoreData = {}
const existingPaths = new Set<string>()
const processNames = new Set<string>()
const processExistsNames = new Set<string>()
const accessDeniedPids = new Set<string>()
const accessDeniedImageNames = new Set<string>()
const inaccessibleExecutablePathProcesses = new Set<string>()
const nullExecutablePathPids = new Set<string>()
// #659: PIDs whose process actually honours a graceful (non-`/F`) close
// request. Everything else ignores it and is still there for the force kill,
// which is the realistic default (console apps, apps with no message loop).
const gracefulClosePids = new Set<string>()
const staleTaskkillPids = new Set<string>()
// "Process exited cleanly BEFORE the kill ran" — when a name is in this set,
// the path-scoped WMI lookup removes it from `processNames` so the post-kill
// tasklist recheck reports the image as absent. Models the genuine pre-kill
// exit case for elevated/inaccessible processes (#352, #378, #350).
const processNamesGoneAfterWmiLookup = new Set<string>()
// "WMI PIDs are gone AFTER the kill, but the image MAY still be in tasklist"
// — when a name is in this set, the SECOND+ path-scoped WMI lookup for that
// name returns 0 PIDs while leaving `processNames` intact. Used to isolate
// the `staleTask !== true` predicate at kill.ts:362 (#345): the third
// predicate `processNamesAfterKill.has(processName)` must stay true so the
// staleTask branch is the only thing keeping isElevatedInconclusive false.
const processNamesGoneAfterKill = new Set<string>()
// Executable paths whose WMI/PowerShell lookup fails outright. Distinct from
// "found nothing": the lookup errored, so it learned nothing either way.
const wmiLookupErrorPaths = new Set<string>()
// Executable paths that report no PIDs on the FIRST (pre-kill) lookup but do on
// the post-kill recheck: the process started or respawned in between.
const pathsAppearingAfterKill = new Set<string>()
// Per-PATH lookup counter. wmiLookupCounts is keyed by process name, which two
// same-named paths share, so it cannot express "first lookup for this path".
const wmiPathLookupCounts = new Map<string, number>()
// Paths whose lookup succeeds pre-kill and then FAILS on the post-kill recheck.
const wmiPostKillLookupErrorPaths = new Set<string>()
// Image names that stay in the tasklist even after a SUCCESSFUL /IM kill: the
// kill took down the instances it could, and a protected one survived.
const imageNamesSurvivingImageKill = new Set<string>()
// "taskkill /PID reports access-denied, but the image is gone from tasklist
// afterwards" — used to model #390 where the launched exe's actual running
// process has a different name, so the wrapper's PID kill fails but the app
// effectively exits anyway (and the verification must treat that as success).
const pidsAccessDeniedButImageGone = new Set<string>()
// Mutable flag that flips the mocked readRunningProcessNames into the "tasklist
// command failed" branch (succeeded: false, empty Set). Used to verify that
// kill verification doesn't treat an empty Set as evidence-of-exit when the
// read itself was invalid (see #399).
let tasklistReadShouldFail = false
// Flips the mocked store read into a throwing mode — see storeModuleMock.
let storeReadShouldThrow = false
// When set, the NEXT readRunningProcessNames call resolves only after this
// promise does — models a slow tasklist scan so a test can prove ordering
// against it (#670). Consumed once, then cleared.
let tasklistReadBlocker: Promise<void> | null = null
// When set, the NEXT WMI path lookup resolves only after `promise` does. Models
// a slow Get-CimInstance so a test can land an event inside the graceful
// phase's await window (#659, #823). Consumed once, then cleared.
let wmiLookupBlocker: Promise<void> | null = null
// When set, the `atCall`-th isConsoleExecutable call (1-based) resolves only
// after `promise` does — models a slow PE-subsystem probe so the abort-point
// sweep can land a kill inside spawnDetachedApp's pre-spawn window for a
// specific app in the sequence (#670). Consumed once, then cleared.
let consoleProbeBlocker: { atCall: number; promise: Promise<void> } | null = null
let consoleProbeCallCount = 0
// Arms a transient tasklist failure on the POST-kill recheck only, without
// breaking the pre-kill scan that decides which processes to attempt to kill.
//
// This used to be positional ("succeed for the first N reads, then fail"),
// which silently mis-targeted itself: the kill path and its neighbours have
// five readRunningProcessNames call sites, production dedupes via cache and
// in-flight sharing while this mock counts every raw call, so one extra read
// landing before the pre-kill scan shifted the numbering by one and made the
// PRE-kill scan fail instead. killLaunchedApps then took its "nothing to
// close" early return and the test failed on an unrelated assertion (#751).
//
// Keying off the taskkill that the test is actually about makes the injection
// hit the post-kill recheck by construction, whatever the call ordering is.
//
// Deliberately STICKY rather than one-shot, and this matters: a one-shot flag
// is consumed by whichever read arrives first, so a stray read landing between
// the taskkill and finalizeKillAttempts' verification read would let the
// verification succeed. The test would then pass whether or not production
// still gates on `tasklistReadSucceeded`, i.e. it would silently stop covering
// #399 — the same "unawaited work reorders the reads" class this change exists
// to be immune to. Staying armed models the honest scenario anyway: tasklist is
// broken from the kill onward, however many reads that turns out to be.
const failTasklistAfterAccessDeniedPids = new Set<string>()
let tasklistReadFailArmed = false
const wmiLookupCounts = new Map<string, number>()
const execFileCalls: { command: string; args: string[]; options: Record<string, unknown> }[] = []
const spawnCalls: { appPath: string; args: string[]; options: Record<string, unknown> }[] = []
const spawnErrors = new Map<string, NodeJS.ErrnoException>()
// Runs at the moment `spawn()` is called for a given path, so a test can change
// the world MID-sequence (turning a profile's tracking off while the launch
// loop is still running, say) rather than only before or after it.
const spawnHooks = new Map<string, () => void>()
// Makes `spawn()` THROW synchronously rather than emit an 'error' event.
// `spawnDetachedApp` handles the two separately: the event lands in
// `child.once('error')`, the throw in the surrounding try/catch, and each has
// its own `isElevatedLaunchError` branch calling `launchElevated`. Only the
// event path had a fixture, so the whole catch branch was uncovered - dropping
// an argument from its call left all 166 tests green (#591).
const spawnThrows = new Map<string, NodeJS.ErrnoException>()
// #675: when true, the elevated (-EncodedCommand) PowerShell call never invokes
// its callback, modelling a UAC consent prompt the user never answers.
let elevatedLaunchHangs = false
// #675: the held callback of a hung elevated launch, so a test can fire it LATE
// (after the grace timer already resolved) and assert the late settle is inert.
let heldElevatedCallback: ((error: NodeJS.ErrnoException | null) => void) | null = null
// Every held callback of the current test, in creation order. `heldElevatedCallback`
// is only the latest, which is not enough when one sequence has TWO live handoffs
// for the same exe (two slots can share a path, #357).
const heldElevatedCallbacks: ((error: NodeJS.ErrnoException | null) => void)[] = []
// #779: every elevated PowerShell host SimLauncher killed, in order. Proves a
// Close Apps actually reached a handoff whose grace window had already expired.
const elevatedHostKills: number[] = []
let elevatedHostKillFails = false
const invalidateProcessNameCacheMock = vi.fn()
// Paths the mocked PE-subsystem sniffer reports as console-subsystem exes —
// those must spawn WITHOUT detached so they get a console (#486).
const consoleExePaths = new Set<string>()
// Spies on the fs calls errorLog.ts's writeAppErrorLog makes (#638). statSync
// always reports "no existing file" — rotation itself is covered by
// errorLog.test.ts, so these tests only need to see the append call land.
const appErrorLogFsMock = {
  statSync: vi.fn(() => {
    throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })
  }),
  renameSync: vi.fn(),
  appendFileSync: vi.fn()
}

type ProcessRegistryEntry = {
  pid: string
  processName: string
  executablePath: string
  /**
   * Windows session, 1 (interactive) unless a test says otherwise. Only the
   * name-scoped enumeration reads it: session 0 is what makes an unreadable
   * path decidable (#674).
   */
  sessionId: number
}

/**
 * Processes whose path WMI will not disclose — a non-elevated SimLauncher
 * looking at something running at higher integrity (#390). Registered
 * separately because the path-keyed registry above cannot express "running,
 * location unknown", and that shape is the one the #674 discriminator must
 * NOT resolve.
 */
const hiddenProcesses: { processName: string; pid: string; sessionId: number }[] = []

function registerHiddenProcess(processName: string, pid: string, sessionId = 1) {
  hiddenProcesses.push({ processName: processName.toLowerCase(), pid, sessionId })
}

// Path-keyed registry that mirrors what WMI/Get-CimInstance would return for a
// given SIMLAUNCHER_TARGET_PROCESS_PATH. The key is the normalized absolute
// path so the mock can answer queries the same way production code does.
const processRegistry = new Map<string, ProcessRegistryEntry>()

function normalizeRegistryKey(filePath: string) {
  return path.resolve(filePath).toLowerCase()
}

function registerProcess(executablePath: string, processName: string, pid: string, sessionId = 1) {
  processRegistry.set(normalizeRegistryKey(executablePath), {
    pid,
    processName: processName.toLowerCase(),
    executablePath,
    sessionId
  })
}

/**
 * Stable synthetic PID for a name a test modelled only as "running", with no
 * location (a bare `processNames.add(name)`).
 *
 * Shared by the tasklist and enumeration mocks so both describe the same
 * process. Distinct PER NAME rather than one constant, because the production
 * path cache is keyed by PID: two unmodelled names sharing a pid would let one
 * name's resolution answer for the other, which is a bug the harness would be
 * inventing rather than exposing.
 */
const syntheticPids = new Map<string, number>()

function syntheticPidFor(name: string): number {
  const existing = syntheticPids.get(name)
  if (existing !== undefined) {
    return existing
  }
  const pid = 9000 + syntheticPids.size
  syntheticPids.set(name, pid)
  return pid
}

/**
 * The tasklist snapshot as rows, from the three sources that describe what is
 * running: the path registry, the unreadable-path processes, and a bare
 * `processNames.add(name)` for a test that modelled only the name.
 *
 * One builder because this suite mocks BOTH the `tasklist` module and
 * `execFile`, and the name-scoped enumeration answers from the same sources. If
 * any of them disagreed about a pid, the production cache (keyed by pid) would
 * be reconciling against a machine that cannot exist.
 *
 * The last source is the load-bearing default, exactly as it is for the
 * enumeration: an unmodelled location yields a real pid in an interactive
 * session whose PATH is never resolvable, i.e. `unknown`. That is the same
 * conservative answer those tests pinned before #674, so they keep their
 * meaning; reading it as "at the configured path" would make every collision
 * assertion pass with the fix removed.
 */
function buildTasklistProcesses(): { name: string; processId: number; sessionId: number }[] {
  const rows: { name: string; processId: number; sessionId: number }[] = []
  const modelled = new Set<string>()

  processRegistry.forEach((entry) => {
    if (!processNames.has(entry.processName)) return
    modelled.add(entry.processName)
    rows.push({
      name: entry.processName,
      processId: Number(entry.pid),
      sessionId: entry.sessionId
    })
  })
  hiddenProcesses.forEach((entry) => {
    if (!processNames.has(entry.processName)) return
    modelled.add(entry.processName)
    rows.push({
      name: entry.processName,
      processId: Number(entry.pid),
      sessionId: entry.sessionId
    })
  })
  processNames.forEach((name) => {
    if (modelled.has(name)) return
    rows.push({ name, processId: syntheticPidFor(name), sessionId: 1 })
  })

  return rows
}

function findRegistryEntryByPid(pid: string): ProcessRegistryEntry | undefined {
  for (const entry of processRegistry.values()) {
    if (entry.pid === pid) {
      return entry
    }
  }
  return undefined
}

function markExistingPath(filePath: string) {
  existingPaths.add(filePath)
  existingPaths.add(path.resolve(filePath))
}

function makeAccessDeniedError() {
  const error = new Error('Access is denied.') as NodeJS.ErrnoException

  error.code = 'EACCES'
  return error
}

/**
 * Turns the paths a test wants stopped into the `{key, path}` entries
 * `killProfileApps` now takes (#842).
 *
 * The key is looked up in the SAME `appPaths` fixture the harness serves to the
 * code under test, rather than invented per call site. That matters: the kill's
 * handoff cancellation matches by slot, so a made-up key would make every
 * slot-scoping assertion pass without proving anything. A path with no
 * configured slot (an unknown exe, the game itself) keeps the empty key, which
 * is what production would carry for something that is not a utility slot.
 */
function killEntries(...appPaths: string[]): { key: string; path: string }[] {
  const configured = Object.entries(storeData.appPaths ?? {})
  return appPaths.map((appPath) => {
    const match = configured.find(
      ([, configuredPath]) => configuredPath.toLowerCase() === appPath.toLowerCase()
    )
    return { key: match?.[0] ?? '', path: appPath }
  })
}

async function loadProcessModules() {
  vi.resetModules()

  vi.doMock('electron-store', () => ({
    default: class MockStore {
      store = storeData

      get(key: string) {
        return storeData[key]
      }

      set(key: string, value: unknown) {
        storeData[key] = value
      }

      clear() {
        Object.keys(storeData).forEach((key) => delete storeData[key])
      }
    }
  }))

  vi.doMock('fs', () => ({
    default: {
      existsSync: (filePath: string) => existingPaths.has(filePath),
      statSync: appErrorLogFsMock.statSync,
      renameSync: appErrorLogFsMock.renameSync,
      appendFileSync: appErrorLogFsMock.appendFileSync
    }
  }))

  // The process list below is served through a mocked `tasklist`, so the native
  // snapshot (#975), which would answer first on Windows with the real machine,
  // has to stay out of the way.
  vi.doMock('../../src/main/processes/processSnapshot', () => ({
    readProcessSnapshot: () => null
  }))

  vi.doMock('child_process', () => ({
    execFile: vi.fn((command, args, options, callback) => {
      execFileCalls.push({ command, args, options })
      if (command === 'tasklist') {
        // Five real columns, because the poll now reads PID and Session# from
        // this same snapshot (#674). Built from the SAME three sources the
        // name-scoped enumeration below answers from, so the two never describe
        // different machines: a pid the tasklist reports has to be a pid the
        // enumeration can resolve, or the pid-keyed path cache is modelling
        // something impossible and the zero-spawn guarantee cannot be tested.
        callback(
          null,
          buildTasklistProcesses()
            .map(
              (entry) =>
                `"${entry.name}","${entry.processId}","Console","${entry.sessionId}","1,024 K"`
            )
            .join('\n'),
          ''
        )
        return
      }
      if (command === 'powershell.exe') {
        if (!args.includes('-Command')) {
          // #675: model an unanswered UAC prompt — the elevated launch host
          // stays pending (callback never fires), so launchElevated must fall
          // back to its bounded grace timer to keep the chain moving.
          if (elevatedLaunchHangs && args.includes('-EncodedCommand')) {
            let settled = false
            const held = (error) => {
              if (settled) {
                return
              }
              settled = true
              callback(error, '', '')
            }
            heldElevatedCallback = held
            heldElevatedCallbacks.push(held)
            // Unlike the other branches this call has NOT invoked its callback,
            // so launchElevated's abort handler can still reach the child. Model
            // the real shape: killing the PowerShell host makes execFile's
            // callback fire with an error.
            //
            // Fire it ASYNCHRONOUSLY. kill() only signals the host; the callback
            // lands on process exit, which is never synchronous in production.
            // This mock used to call held() inline, which made the launch loop
            // observe the cancellation the instant it resumed and hid a real
            // ordering bug (#779 Codex P2) behind a passing test.
            //
            // Each kill records WHICH host it reached, by creation order, so a
            // test can say which prompt died and which survived (#873). It
            // returns true like a real ChildProcess.kill() that reached a live
            // process; `elevatedHostKillFails` models one that had already gone.
            const hostIndex = heldElevatedCallbacks.length - 1
            return {
              kill: () => {
                if (elevatedHostKillFails) {
                  return false
                }
                elevatedHostKills.push(hostIndex)
                setTimeout(() => held(makeAccessDeniedError()), 0)
                return true
              }
            }
          }
          callback(null, '', '')
          return
        }

        const script = args[args.indexOf('-Command') + 1]
        // findProcessIdsByExecutablePath now passes the name via env var (#531);
        // fall back to the legacy in-script form for any other powershell call.
        const processName = (
          (options.env?.SIMLAUNCHER_TARGET_PROCESS_NAME as string | undefined) ??
          script.match(/\$name = '([^']+)'/)?.[1]
        )?.toLowerCase()

        // The name-scoped enumeration behind the #674 discriminator. It asks
        // about several names at once and gets no target path, so it has to be
        // answered before the path-scoped branch below.
        //
        // Three sources, and the third is the load-bearing default. The path
        // registry is authoritative when a test said WHERE a process runs.
        // `hiddenProcesses` models the #390 shape, running with an unreadable
        // path. And a bare `processNames.add(name)` — which most tests use,
        // meaning only "something with this name is running" — yields an
        // instance with a NULL path in an interactive session, i.e. `unknown`.
        //
        // That default is deliberate: an unmodelled location must not be
        // silently read as "at the configured path", or every collision
        // assertion in this file would pass without the discriminator existing.
        // It also keeps those tests honest about what they pin, since `unknown`
        // resolves to the same conservative answer they asserted before #674.
        const namesEnv = options.env?.SIMLAUNCHER_TARGET_PROCESS_NAMES
        if (typeof namesEnv === 'string' && namesEnv.length > 0) {
          const wanted = new Set((JSON.parse(namesEnv) as string[]).map((n) => n.toLowerCase()))
          const instances: {
            name: string
            processId: number
            executablePath: string | null
            sessionId: number
          }[] = []
          const modelled = new Set<string>()

          processRegistry.forEach((entry) => {
            if (!wanted.has(entry.processName)) return
            modelled.add(entry.processName)
            instances.push({
              name: entry.processName,
              processId: Number(entry.pid) || 0,
              executablePath: entry.executablePath,
              sessionId: entry.sessionId
            })
          })

          hiddenProcesses.forEach((entry) => {
            if (!wanted.has(entry.processName)) return
            modelled.add(entry.processName)
            instances.push({
              name: entry.processName,
              processId: Number(entry.pid) || 0,
              executablePath: null,
              sessionId: entry.sessionId
            })
          })

          wanted.forEach((name) => {
            if (modelled.has(name) || !processNames.has(name)) return
            instances.push({
              name,
              processId: syntheticPidFor(name),
              executablePath: null,
              sessionId: 1
            })
          })

          callback(null, JSON.stringify(instances), '')
          return
        }

        const targetPathEnv = options.env?.SIMLAUNCHER_TARGET_PROCESS_PATH
        if (typeof targetPathEnv !== 'string' || targetPathEnv.length === 0) {
          const exists = processName ? processExistsNames.has(processName) : false
          callback(null, exists ? JSON.stringify(1234) : '', '')
          return
        }

        // Replicate the WMI lookup: only return PIDs for the registered entry
        // whose executable path matches SIMLAUNCHER_TARGET_PROCESS_PATH AND
        // whose process name matches the queried $name. This is what makes
        // findProcessIdsByExecutablePath path-scoped in production.
        if (
          wmiPostKillLookupErrorPaths.has(normalizeRegistryKey(targetPathEnv)) &&
          (wmiPathLookupCounts.get(normalizeRegistryKey(targetPathEnv)) ?? 0) >= 1
        ) {
          wmiPathLookupCounts.set(
            normalizeRegistryKey(targetPathEnv),
            (wmiPathLookupCounts.get(normalizeRegistryKey(targetPathEnv)) ?? 0) + 1
          )
          callback(
            new Error('The RPC server is unavailable.'),
            '',
            'The RPC server is unavailable.'
          )
          return
        }

        if (wmiLookupErrorPaths.has(normalizeRegistryKey(targetPathEnv))) {
          callback(
            new Error('The RPC server is unavailable.'),
            '',
            'The RPC server is unavailable.'
          )
          return
        }

        const entry = processRegistry.get(normalizeRegistryKey(targetPathEnv))
        const lookupCount = processName ? (wmiLookupCounts.get(processName) ?? 0) + 1 : 0
        if (processName) {
          wmiLookupCounts.set(processName, lookupCount)
        }
        // `processNamesGoneAfterKill` suppresses PIDs on the POST-kill lookup
        // (second invocation onward) only, leaving `processNames` intact so
        // the post-kill tasklist recheck still reports the image as present.
        const suppressPidsForPostKill =
          !!processName && lookupCount > 1 && processNamesGoneAfterKill.has(processName)
        const targetPathKey = normalizeRegistryKey(targetPathEnv)
        const pathLookupCount = (wmiPathLookupCounts.get(targetPathKey) ?? 0) + 1
        wmiPathLookupCounts.set(targetPathKey, pathLookupCount)
        const suppressPidsForPreKill =
          pathLookupCount <= 1 && pathsAppearingAfterKill.has(targetPathKey)
        const pids: string[] = []
        if (
          entry &&
          (!processName || entry.processName === processName) &&
          processNames.has(entry.processName) &&
          !inaccessibleExecutablePathProcesses.has(entry.processName) &&
          !suppressPidsForPostKill &&
          !suppressPidsForPreKill
        ) {
          pids.push(entry.pid)
        }
        // Drop processNames entries that opted into "image is gone" after a
        // WMI lookup. This lets tests model the case where the WMI lookup
        // returned 0 PIDs because the elevated process genuinely exited
        // BEFORE the kill ran, so the subsequent tasklist recheck must
        // report the image as absent.
        if (processName && processNamesGoneAfterWmiLookup.has(processName)) {
          processNames.delete(processName)
        }
        const emitLookup = () =>
          callback(null, pids.length ? JSON.stringify(pids.map(Number)) : '', '')
        // One-shot, same shape as tasklistReadBlocker: only the lookup it was
        // armed for is delayed, so every other call keeps its exact timing.
        if (wmiLookupBlocker) {
          const blocker = wmiLookupBlocker
          wmiLookupBlocker = null
          void blocker.then(emitLookup)
          return
        }
        emitLookup()
        return
      }
      // A `/PID` taskkill WITHOUT `/F` is the graceful request (#659): it posts
      // WM_CLOSE rather than terminating, so it only removes a process that
      // chose to honour it. Modelling this separately is what makes "the app
      // ignored us and had to be force-killed" expressible at all.
      if (command === 'taskkill' && args.includes('/PID') && !args.includes('/F')) {
        const pid = args[args.indexOf('/PID') + 1]
        if (gracefulClosePids.has(pid)) {
          const entry = findRegistryEntryByPid(pid)
          if (entry) {
            processNames.delete(entry.processName)
          }
          nullExecutablePathPids.delete(pid)
        }
        callback(null, '', '')
        return
      }
      if (command === 'taskkill' && args.includes('/PID')) {
        const pid = args[args.indexOf('/PID') + 1]
        if (staleTaskkillPids.has(pid)) {
          callback(
            new Error('There is no running instance of the task.'),
            '',
            `ERROR: The process with PID ${pid} (child process of PID 50324) could not be terminated.\nReason: There is no running instance of the task.`
          )
          return
        }
        if (accessDeniedPids.has(pid)) {
          // Arm the tasklist failure from the kill itself, so it lands on the
          // post-kill recheck no matter how many reads preceded this (#751).
          if (failTasklistAfterAccessDeniedPids.has(pid)) {
            tasklistReadFailArmed = true
          }
          if (pidsAccessDeniedButImageGone.has(pid)) {
            const entry = findRegistryEntryByPid(pid)
            if (entry) {
              processNames.delete(entry.processName)
            }
          }
          callback(new Error('Access is denied.'), '', 'Access is denied.')
          return
        }
        const entry = findRegistryEntryByPid(pid)
        if (entry) {
          processNames.delete(entry.processName)
        }
        nullExecutablePathPids.delete(pid)
      }
      if (command === 'taskkill' && args.includes('/IM')) {
        const imageName = args[args.indexOf('/IM') + 1].toLowerCase()
        if (accessDeniedImageNames.has(imageName)) {
          callback(new Error('Access is denied.'), '', 'Access is denied.')
          return
        }
        if (!imageNamesSurvivingImageKill.has(imageName)) {
          processNames.delete(imageName)
        }
      }
      callback(null, '', '')
    }),
    spawn: vi.fn((appPath: string, args: string[] = [], options: Record<string, unknown> = {}) => {
      spawnCalls.push({ appPath, args, options })
      spawnHooks.get(appPath)?.()
      if (spawnThrows.has(appPath)) {
        throw spawnThrows.get(appPath)!
      }
      const handlers = new Map<string, (...args: unknown[]) => void>()
      const child = {
        pid: 1234,
        // A live ChildProcess reports null on both until it exits. Present so a
        // test can model "the app exited during the grace window" (#659), and
        // so the exit check reads real values rather than undefined.
        exitCode: null as number | null,
        signalCode: null as string | null,
        once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
          handlers.set(event, handler)
          if (event === 'error' && spawnErrors.has(appPath)) {
            queueMicrotask(() => handler(spawnErrors.get(appPath)!))
          }
          if (event === 'spawn' && !spawnErrors.has(appPath)) {
            queueMicrotask(handler)
          }
          return child
        }),
        unref: vi.fn(),
        kill: vi.fn()
      }

      processNames.add(appPath.split(/[\\/]/).pop()!.toLowerCase())
      return child
    })
  }))

  const subsystemMock = {
    isConsoleExecutable: vi.fn((exePath: string) => {
      consoleProbeCallCount += 1
      const result = consoleExePaths.has(exePath)
      // One-shot blocker, same shape as tasklistReadBlocker above: only the
      // call it was armed for is delayed; every other call keeps its exact
      // microtask timing (other tests depend on it).
      if (consoleProbeBlocker && consoleProbeCallCount === consoleProbeBlocker.atCall) {
        const blocker = consoleProbeBlocker.promise
        consoleProbeBlocker = null
        return blocker.then(() => result)
      }
      return Promise.resolve(result)
    })
  }
  vi.doMock('./subsystem', () => subsystemMock)
  vi.doMock('/src/main/processes/subsystem.ts', () => subsystemMock)
  vi.doMock('../../src/main/processes/subsystem', () => subsystemMock)
  vi.doMock('../../src/main/processes/subsystem.ts', () => subsystemMock)
  vi.doMock('../../src/main/processes/subsystem.js', () => subsystemMock)

  const tasklistMock = {
    invalidateProcessNameCache: invalidateProcessNameCacheMock,
    readRunningProcessNames: vi.fn(() => {
      // Sticky once armed (see the declaration): not consumed here, so a stray
      // read cannot steal the failure from the verification read.
      const shouldFailNow = tasklistReadShouldFail || tasklistReadFailArmed
      // Production's readRunningProcessNames swallows tasklist execution
      // errors and resolves with an empty Set + succeeded: false. Modelling
      // the empty-Set here is what lets the regression test distinguish
      // "image is gone" from "we don't know" (see #399).
      const result = shouldFailNow
        ? { processNames: new Set<string>(), processes: [], succeeded: false }
        : {
            processNames: new Set(processNames),
            processes: buildTasklistProcesses(),
            succeeded: true
          }
      // A one-shot blocker models a slow tasklist scan (#670). Consumed here
      // so only the call it was armed for is delayed; the unarmed path keeps
      // its exact microtask timing (other tests depend on it).
      if (tasklistReadBlocker) {
        const blocker = tasklistReadBlocker
        tasklistReadBlocker = null
        return blocker.then(() => result)
      }
      return Promise.resolve(result)
    })
  }
  vi.doMock('./tasklist', () => tasklistMock)
  vi.doMock('/src/main/processes/tasklist.ts', () => tasklistMock)
  vi.doMock('../../src/main/processes/tasklist', () => tasklistMock)
  vi.doMock('../../src/main/processes/tasklist.ts', () => tasklistMock)
  vi.doMock('../../src/main/processes/tasklist.js', () => tasklistMock)

  const storeModuleMock = {
    getStoredStringRecord: (key: string) => {
      // Models a corrupted/unreadable store so a test can prove a throw during
      // launch prep releases the launch guard instead of wedging it (#670).
      if (storeReadShouldThrow) {
        throw new Error('store corrupted')
      }
      const value = storeData[key]

      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {}
      }

      return Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        )
      )
    },
    // #659: the graceful-close toggle is read straight from the store by
    // killLaunchedApps. Mirrors the real signature (opt-in, so anything that is
    // not an explicit true is false) rather than hardcoding false, so a test can
    // switch it on by writing `storeData.gracefulCloseEnabled = true`.
    getStoredBoolean: (key: string, fallback = false) => {
      const value = storeData[key]
      return typeof value === 'boolean' ? value : fallback
    },
    store: {
      store: storeData,
      get: (key: string) => storeData[key],
      set: (key: string, value: unknown) => {
        storeData[key] = value
      },
      clear: () => {
        Object.keys(storeData).forEach((key) => delete storeData[key])
      }
    }
  }
  vi.doMock('../store', () => storeModuleMock)
  vi.doMock('/src/main/store.ts', () => storeModuleMock)
  vi.doMock('../../src/main/store', () => storeModuleMock)
  vi.doMock('../../src/main/store.ts', () => storeModuleMock)
  vi.doMock('../../src/main/store.js', () => storeModuleMock)

  const profilesMock = {
    // Re-implemented because this suite mocks the module that owns it, which
    // makes it a COPY: the tests below prove `kill.ts` is wired to an identity
    // function, not that the identity rule is right. The rule itself is pinned
    // against the real module in profiles.test.ts.
    getProfileLaunchEntryId: (entry: { key: string; path: string }) =>
      `${entry.key} ${entry.path.toLowerCase().replace(/\\/g, '/')}`,
    // The undefined branch mirrors the real function, which returns undefined
    // for a game with no stored profile. The mock used to omit it and threw
    // instead, which stayed invisible until a caller looked up a handoff's game
    // key rather than iterating stored profiles (#842). A mock that is stricter
    // than the module it stands in for turns "no profile configured" into a
    // crash that production would never have.
    getActiveStoredProfile: vi.fn(
      (p: { activeProfileId: string; profiles: { id: string }[] } | undefined) =>
        p?.profiles.find((i) => i.id === p.activeProfileId)
    ),
    // Resolves through the same storeData the rest of this harness writes, so a
    // test can turn tracking off for one game by editing its profile fixture
    // (#591). Flat profiles and profile sets both appear in this file.
    getActiveProfileForGame: vi.fn((gameKey: string) => {
      const profiles = storeData.profiles
      if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) return undefined
      const entry = (profiles as Record<string, unknown>)[gameKey]
      if (!entry || typeof entry !== 'object') return undefined
      const set = entry as { activeProfileId?: string; profiles?: { id: string }[] }
      return Array.isArray(set.profiles)
        ? set.profiles.find((profile) => profile.id === set.activeProfileId) || set.profiles[0]
        : entry
    }),
    // The real predicate, not a stub: these tests decide tracking through their
    // profile fixtures, so stubbing it would answer the question for them.
    isProcessTrackingEnabled: (profile: { trackingEnabled?: boolean } | undefined) =>
      profile?.trackingEnabled !== false,
    // Resolves a NAMED profile, which is what a profile switch launches: the
    // store still calls the outgoing one active at that moment.
    resolveNamedProfile: vi.fn((entry: unknown, profileId: string) => {
      const set = entry as { profiles?: { id: string }[] } | undefined
      return Array.isArray(set?.profiles)
        ? set.profiles.find((profile) => profile.id === profileId) || set.profiles[0]
        : entry
    }),
    getStoredProfiles: vi.fn(() => {
      const value = storeData.profiles

      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {}
      }

      return value as Record<string, unknown>
    }),
    isUtilityEnabled: vi.fn((profile: Record<string, unknown> | undefined, utilityKey: string) =>
      Array.isArray(profile?.utilities)
        ? profile.utilities.some(
            (utility) =>
              !!utility &&
              typeof utility === 'object' &&
              'id' in utility &&
              'enabled' in utility &&
              utility.id === utilityKey &&
              utility.enabled === true
          )
        : profile?.[utilityKey] === true
    ),
    getProfileTrackablePaths: vi.fn(
      (
        gameKey: string,
        profile: { trackedProcessPaths?: string[] } | undefined,
        appPaths: Record<string, string> | undefined,
        gamePaths: Record<string, string> | undefined
      ) => [
        ...(gamePaths?.[gameKey] ? [gamePaths[gameKey]] : []),
        // Every configured app path for a profile that says nothing about its
        // utilities, which is how most fixtures here are written. A profile
        // with a `utilities` list gets only the ones it enables, as in
        // production: the tests that need a companion owned by ONE profile use
        // that, since "Secondary executables to watch" no longer makes an
        // entry a Close Apps target (#932).
        ...Object.entries(appPaths || {})
          .filter(
            ([utilityKey]) =>
              !Array.isArray((profile as { utilities?: unknown } | undefined)?.utilities) ||
              profilesMock.isUtilityEnabled(profile, utilityKey)
          )
          .map(([, appPath]) => appPath),
        ...(profile?.trackedProcessPaths || [])
      ]
    )
  }
  vi.doMock('../profiles', () => profilesMock)
  vi.doMock('/src/main/profiles.ts', () => profilesMock)
  vi.doMock('../../src/main/profiles', () => profilesMock)
  vi.doMock('../../src/main/profiles.ts', () => profilesMock)
  vi.doMock('../../src/main/profiles.js', () => profilesMock)

  const spawnModule = await import('../../src/main/processes/spawn')
  const killModule = await import('../../src/main/processes/kill')
  const stateModule = await import('../../src/main/processes/state')
  const runningModule = await import('../../src/main/processes/running')

  return {
    launchProfileApps: spawnModule.launchProfileApps,
    getLaunchSettleRemainingMs: spawnModule.getLaunchSettleRemainingMs,
    spawnDetachedApp: spawnModule.spawnDetachedApp,
    killLaunchedApps: killModule.killLaunchedApps,
    getProfileCompanionTargets: killModule.getProfileCompanionTargets,
    killProfileApps: killModule.killProfileApps,
    finalizeKillAttempts: killModule.finalizeKillAttempts,
    pruneUnclosedProcesses: killModule.pruneUnclosedProcesses,
    dismissAppIcon: stateModule.dismissAppIcon,
    registerActiveLaunch: stateModule.registerActiveLaunch,
    unregisterActiveLaunch: stateModule.unregisterActiveLaunch,
    abortActiveLaunches: stateModule.abortActiveLaunches,
    processNameMismatchWarnings: stateModule.processNameMismatchWarnings,
    cancelPendingElevatedHandoffs: stateModule.cancelPendingElevatedHandoffs,
    cancelDepartingHandoffs: stateModule.cancelDepartingHandoffs,
    hasPendingElevatedHandoffForPath: stateModule.hasPendingElevatedHandoffForPath,
    suppressedProcessNameMismatchWarnings: stateModule.suppressedProcessNameMismatchWarnings,
    runningProcesses: stateModule.runningProcesses,
    adoptedCompanionOwners: stateModule.adoptedCompanionOwners,
    unclosedProcesses: stateModule.unclosedProcesses,
    getRunningApps: (await import('../../src/main/processes/running')).getRunningApps,
    collectRunningAppsSnapshot: (await import('../../src/main/processes/running'))
      .collectRunningAppsSnapshot,
    // Wrapped so the afterEach below can unsubscribe, which is what stops this
    // instance's running-apps poll. See `runningAppsUnsubscribes` (#1159).
    subscribeRunningApps: (webContents: WebContents) => {
      runningAppsUnsubscribes.push(() => runningModule.unsubscribeRunningApps(webContents))
      return runningModule.subscribeRunningApps(webContents)
    },
    publishRunningApps: (await import('../../src/main/processes/running')).publishRunningApps
  }
}

function loadProcessModulesWithStore(data: StoreData) {
  Object.assign(storeData, data)
  return loadProcessModules()
}

function createMockWebContents(): MockWebContents {
  return {
    isDestroyed: () => false,
    send: vi.fn(),
    once: vi.fn()
  }
}

function asWebContents(webContents: MockWebContents) {
  return webContents as unknown as WebContents
}

// Flushes the microtask queue via a macrotask boundary (setImmediate always
// runs after every microtask already queued). Used to let launchProfileApps'
// loop advance past a spawned app and reach its (real, unmocked) inter-app
// `wait()` call — at which point its setTimeout/abort-listener is already
// registered — without needing fake timers (#670).
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

const sender = {
  isDestroyed: () => false,
  send: vi.fn()
} as unknown as WebContents & { send: ReturnType<typeof vi.fn> }

/**
 * One unsubscribe per `subscribeRunningApps` call of the current test.
 *
 * Subscribing starts the running-apps poll, a real `setTimeout` that
 * reschedules itself (2 s, or 12 s when idle) for as long as a subscriber is
 * left. Every test loads fresh module instances (`vi.resetModules`), so nothing
 * ever stopped the poll of an earlier test's instance: it kept ticking for the
 * rest of the file, reading the fixtures of whatever test was running at the
 * time (they are module-level and shared), and the enumeration it started
 * landed in that test's `execFileCalls`.
 *
 * That is the leak behind #1159, where "a close with nothing surviving runs no
 * enumeration" saw one `powershell.exe` call. Measured on windows-latest before
 * this hook: 173 of 174 runs of this file had calls from an earlier test's
 * instance, 24 of them a `powershell.exe` enumeration in another test, and
 * every one came from one of the eight tests that subscribe. Filtering
 * `execFileCalls` in the asserting test would only have hidden it.
 */
const runningAppsUnsubscribes: (() => void)[] = []

afterEach(() => {
  runningAppsUnsubscribes.splice(0).forEach((unsubscribe) => unsubscribe())
})

beforeEach(async () => {
  const {
    adoptedCompanionOwners,
    processNameMismatchWarnings,
    runningProcesses,
    suppressedProcessNameMismatchWarnings,
    unclosedProcesses
  } = await loadProcessModules()

  existingPaths.clear()
  processNames.clear()
  processExistsNames.clear()
  accessDeniedPids.clear()
  accessDeniedImageNames.clear()
  inaccessibleExecutablePathProcesses.clear()
  nullExecutablePathPids.clear()
  gracefulClosePids.clear()
  staleTaskkillPids.clear()
  processNamesGoneAfterWmiLookup.clear()
  processNamesGoneAfterKill.clear()
  wmiLookupErrorPaths.clear()
  pathsAppearingAfterKill.clear()
  wmiPathLookupCounts.clear()
  wmiPostKillLookupErrorPaths.clear()
  imageNamesSurvivingImageKill.clear()
  pidsAccessDeniedButImageGone.clear()
  tasklistReadShouldFail = false
  storeReadShouldThrow = false
  tasklistReadBlocker = null
  wmiLookupBlocker = null
  consoleProbeBlocker = null
  consoleProbeCallCount = 0
  failTasklistAfterAccessDeniedPids.clear()
  tasklistReadFailArmed = false
  wmiLookupCounts.clear()
  processRegistry.clear()
  hiddenProcesses.length = 0
  syntheticPids.clear()
  execFileCalls.length = 0
  spawnCalls.length = 0
  spawnErrors.clear()
  spawnThrows.clear()
  spawnHooks.clear()
  elevatedLaunchHangs = false
  heldElevatedCallback = null
  heldElevatedCallbacks.length = 0
  elevatedHostKills.length = 0
  elevatedHostKillFails = false
  consoleExePaths.clear()
  appErrorLogFsMock.statSync.mockClear()
  appErrorLogFsMock.renameSync.mockClear()
  appErrorLogFsMock.appendFileSync.mockClear()
  appErrorLogFsMock.appendFileSync.mockImplementation(() => undefined)
  sender.send.mockClear()
  invalidateProcessNameCacheMock.mockClear()
  processNameMismatchWarnings.clear()
  runningProcesses.clear()
  adoptedCompanionOwners.clear()
  suppressedProcessNameMismatchWarnings.clear()
  unclosedProcesses.clear()
  Object.keys(storeData).forEach((key) => delete storeData[key])
  storeData.launchDelayMs = 0
})

// #674, the half the user actually looks at. These run the REAL tasklist
// parser, the real pid cache and the real decision rule against a modelled
// machine, so they pin the poll end to end rather than the wiring.
test('the strip does not draw an icon for a configured app a stranger was masking (#674)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' },
    gamePaths: { ac: 'C:/Games/acs.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('C:/Games/acs.exe')
  // The game IS running, so this profile is adopted and its companions are
  // eligible to surface. That is what makes the next line the thing under test
  // rather than an empty list.
  registerProcess('C:/Games/acs.exe', 'acs.exe', '1000')
  processNames.add('acs.exe')
  // The collider: same image name as the configured companion, somewhere else.
  registerProcess('C:/Other/SimHub.exe', 'simhub.exe', '2000')
  processNames.add('simhub.exe')

  const apps = await getRunningApps()

  expect(apps.map((app) => app.path)).toContain('C:/Games/acs.exe')
  expect(apps.map((app) => app.path)).not.toContain('C:/Tools/SimHub.exe')
})

// The other direction, and the one that must not regress: a companion genuinely
// running at its configured path is still surfaced.
test('a companion running at its configured path is still surfaced (#674)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' },
    gamePaths: { ac: 'C:/Games/acs.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('C:/Games/acs.exe')
  registerProcess('C:/Games/acs.exe', 'acs.exe', '1000')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '2000')
  processNames.add('acs.exe')
  processNames.add('simhub.exe')

  const apps = await getRunningApps()

  expect(apps.map((app) => app.path)).toContain('C:/Tools/SimHub.exe')
})

// Adoption is the widest blast radius the collision had: one stranger sharing
// the GAME exe's name and a game the user never started looks like a live
// session, dragging that profile's whole companion list onto the strip.
test('a stranger sharing the game exe name does not adopt the profile (#674)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' },
    gamePaths: { ac: 'C:/Games/acs.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('C:/Games/acs.exe')
  registerProcess('C:/SomewhereElse/acs.exe', 'acs.exe', '1000')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '2000')
  processNames.add('acs.exe')
  processNames.add('simhub.exe')

  await expect(getRunningApps()).resolves.toEqual([])
})

// #390 MUST NOT REGRESS on the poll either. An elevated process hides its path,
// which is indistinguishable from the collision when only the path is asked
// about — so the answer is `unknown` and the icon stays.
test('a companion whose path is unreadable is still surfaced (#390)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' },
    gamePaths: { ac: 'C:/Games/acs.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('C:/Games/acs.exe')
  registerProcess('C:/Games/acs.exe', 'acs.exe', '1000')
  registerHiddenProcess('simhub.exe', '2000')
  processNames.add('acs.exe')
  processNames.add('simhub.exe')

  const apps = await getRunningApps()

  expect(apps.map((app) => app.path)).toContain('C:/Tools/SimHub.exe')
})

// The leftover that could not be cleared, and the reason it also cost battery.
// Pruning used to be by image NAME, so a leftover created against a stranger
// was permanent: dismissing did nothing, closing the app did nothing, and
// `computeRunningAppsScanDelayMs` holds the poll at 2s for as long as any
// unclosed record exists — including in the tray, for the rest of the session.
test('a leftover recorded against a stranger is pruned by the next scan (#674)', async () => {
  const { getRunningApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  unclosedProcesses.set('ac:c:\\tools\\simhub.exe', {
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    error: 'Windows denied SimLauncher permission to close this app.',
    reason: 'access_denied',
    elevated: true
  })
  // The image name is in the tasklist and always will be, but at another path.
  registerProcess('C:/Other/SimHub.exe', 'simhub.exe', '2000')
  processNames.add('simhub.exe')

  const apps = await getRunningApps()

  expect(unclosedProcesses.size).toBe(0)
  expect(apps).toEqual([])
})

// A name-scoped companion has no configured path, so its unclosed record stores
// the IMAGE NAME where a path would go. Resolving that as a path is destructive
// rather than merely wrong: `normalizePathForComparison` resolves a bare name
// against the CURRENT WORKING DIRECTORY, so it compares against a path under
// SimLauncher's own install, never matches, and prunes a record whose app is
// still running (Codex P2 on #846). Garage61's telemetry agent is the shipped
// case: it is closed by `/IM` precisely because it has no path.
test('a bare-name leftover is judged by name, not resolved as a path (#846)', async () => {
  const { getRunningApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    },
    appPaths: {}
  })

  unclosedProcesses.set('ac:garage61 telemetry agent.exe', {
    path: 'Garage61 telemetry agent.exe',
    name: 'Garage61 telemetry agent.exe',
    gameKey: 'ac',
    error: 'Windows denied SimLauncher permission to close this app.',
    reason: 'access_denied',
    elevated: true
  })
  // The agent IS running, at a path that has nothing to do with the CWD.
  registerProcess(
    'C:/Program Files/Garage61/Garage61 telemetry agent.exe',
    'garage61 telemetry agent.exe',
    '3000'
  )
  processNames.add('garage61 telemetry agent.exe')

  const apps = await getRunningApps()

  expect(unclosedProcesses.size).toBe(1)
  expect(apps.map((app) => app.path)).toContain('Garage61 telemetry agent.exe')
})

// ...and it still goes away once the image really is gone, so the name-scoped
// branch is not simply a record that can never be cleared.
test('a bare-name leftover is pruned once its image leaves the tasklist (#846)', async () => {
  const { getRunningApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    },
    appPaths: {}
  })

  unclosedProcesses.set('ac:garage61 telemetry agent.exe', {
    path: 'Garage61 telemetry agent.exe',
    name: 'Garage61 telemetry agent.exe',
    gameKey: 'ac',
    error: 'Windows denied SimLauncher permission to close this app.',
    reason: 'access_denied',
    elevated: true
  })

  await expect(getRunningApps()).resolves.toEqual([])
  expect(unclosedProcesses.size).toBe(0)
})

// The same record when the app really is still there: pruning must not become
// eager just because it learned to read paths.
test('a leftover whose app is genuinely running is kept (#674)', async () => {
  const { getRunningApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  unclosedProcesses.set('ac:c:\\tools\\simhub.exe', {
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    error: 'Windows denied SimLauncher permission to close this app.',
    reason: 'access_denied',
    elevated: true
  })
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '2000')
  processNames.add('simhub.exe')

  const apps = await getRunningApps()

  expect(unclosedProcesses.size).toBe(1)
  expect(apps.map((app) => app.path)).toContain('C:/Tools/SimHub.exe')
})

test('getRunningApps surfaces a warning when a launched wrapper exits before its configured process is found', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Program Files/Cheat Engine/Cheat Engine.exe')
  const { launchProfileApps, getRunningApps } = await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', [
    'C:/Program Files/Cheat Engine/Cheat Engine.exe'
  ])
  childHandlers.get('spawn')?.()
  await launchPromise

  processNames.delete('cheat engine.exe')
  processNames.add('cheatengine-x86_64-sse4-avx2.exe')
  childHandlers.get('exit')?.()

  await expect(getRunningApps()).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Program Files/Cheat Engine/Cheat Engine.exe',
        name: 'Cheat Engine.exe',
        gameKey: 'ac',
        warning: expect.stringContaining('SimLauncher can no longer detect when you close it')
      })
    ])
  )
})

test('getRunningApps adopts tracked child processes while a wrapper warning is active', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Program Files/Cheat Engine/Cheat Engine.exe')
  const { launchProfileApps, getRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          {
            id: 'default',
            name: 'Default',
            trackedProcessPaths: ['C:/Program Files/Cheat Engine/cheatengine-x86_64-sse4-avx2.exe']
          }
        ]
      }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' },
    appPaths: { customapp1: 'C:/Program Files/Cheat Engine/Cheat Engine.exe' }
  })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', [
    'C:/Program Files/Cheat Engine/Cheat Engine.exe'
  ])
  childHandlers.get('spawn')?.()
  await launchPromise

  processNames.delete('cheat engine.exe')
  processNames.add('cheatengine-x86_64-sse4-avx2.exe')
  childHandlers.get('exit')?.()

  await expect(getRunningApps()).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Program Files/Cheat Engine/cheatengine-x86_64-sse4-avx2.exe',
        name: 'cheatengine-x86_64-sse4-avx2.exe',
        gameKey: 'ac',
        tracked: true
      })
    ])
  )
})

test('getRunningApps keeps wrapper warnings until the configured process is resolved', async () => {
  const dateNow = vi.spyOn(Date, 'now')
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  dateNow.mockReturnValue(1000)
  markExistingPath('C:/Program Files/Cheat Engine/Cheat Engine.exe')
  const { launchProfileApps, getRunningApps } = await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', [
    'C:/Program Files/Cheat Engine/Cheat Engine.exe'
  ])
  childHandlers.get('spawn')?.()
  await launchPromise

  processNames.delete('cheat engine.exe')
  processNames.add('cheatengine-x86_64-sse4-avx2.exe')
  childHandlers.get('exit')?.()

  expect(sender.send).toHaveBeenCalledWith(
    'process-name-mismatch-warning',
    expect.objectContaining({
      app: 'C:/Program Files/Cheat Engine/Cheat Engine.exe',
      warning: expect.stringContaining('SimLauncher can no longer detect when you close it')
    })
  )
  dateNow.mockReturnValue(30000)
  await expect(getRunningApps()).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Program Files/Cheat Engine/Cheat Engine.exe',
        warning: expect.stringContaining('SimLauncher can no longer detect when you close it')
      })
    ])
  )

  processNames.add('cheat engine.exe')
  await expect(getRunningApps()).resolves.not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Program Files/Cheat Engine/Cheat Engine.exe',
        warning: expect.any(String)
      })
    ])
  )
  expect(
    sender.send.mock.calls.filter(([channel]) => channel === 'process-name-mismatch-warning')
  ).toHaveLength(1)
  dateNow.mockRestore()
})

test('process mismatch warnings persist until manually dismissed (#360)', async () => {
  const dateNow = vi.spyOn(Date, 'now')
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  dateNow.mockReturnValue(1000)
  markExistingPath('C:/Program Files/Cheat Engine/Cheat Engine.exe')
  const { dismissAppIcon, launchProfileApps, getRunningApps, processNameMismatchWarnings } =
    await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', [
    'C:/Program Files/Cheat Engine/Cheat Engine.exe'
  ])
  childHandlers.get('spawn')?.()
  await launchPromise

  processNames.delete('cheat engine.exe')
  childHandlers.get('exit')?.()

  expect(processNameMismatchWarnings.size).toBe(1)
  const entry = processNameMismatchWarnings.values().next().value!
  expect(entry.expiresAt).toBeUndefined()

  dateNow.mockReturnValue(61000)
  processNames.add('cheatengine-x86_64-sse4-avx2.exe')
  await expect(getRunningApps()).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Program Files/Cheat Engine/Cheat Engine.exe',
        warning: expect.any(String)
      })
    ])
  )
  expect(processNameMismatchWarnings.size).toBe(1)

  dismissAppIcon('C:/Program Files/Cheat Engine/Cheat Engine.exe', 'ac')
  processNames.delete('cheat engine.exe')
  await expect(getRunningApps()).resolves.not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Program Files/Cheat Engine/Cheat Engine.exe',
        warning: expect.any(String)
      })
    ])
  )
  expect(processNameMismatchWarnings.size).toBe(0)

  dateNow.mockRestore()
})

// Regression for PR B of #362: the wrapper-mismatch warning is written using
// the launched (mixed-case, forward-slash) path, and dismissAppIcon is later
// called with a differently-cased / different-separator string from the
// renderer. Both sites must canonicalise via normalizePathForComparison so the
// delete finds the entry — pre-migration this silently failed because writes
// used `appPath.toLowerCase()` while reads built a key the same way only when
// the casing happened to line up.
test('dismissAppIcon clears a wrapper warning regardless of casing or separators (#362)', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  // Launched path uses forward slashes + mixed case.
  markExistingPath('C:/Program Files/Cheat Engine/Cheat Engine.exe')
  const { dismissAppIcon, launchProfileApps, processNameMismatchWarnings } =
    await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', [
    'C:/Program Files/Cheat Engine/Cheat Engine.exe'
  ])
  childHandlers.get('spawn')?.()
  await launchPromise

  processNames.delete('cheat engine.exe')
  childHandlers.get('exit')?.()
  expect(processNameMismatchWarnings.size).toBe(1)

  // Dismiss with backslash separators and a different casing — the renderer
  // can hand us any form of the same path.
  dismissAppIcon('c:\\Program Files\\CHEAT ENGINE\\Cheat Engine.exe', 'ac')
  expect(processNameMismatchWarnings.size).toBe(0)
})

test('wrapper exit warning tells the user tracking is lost and how to fix it (#402)', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Tools/Perplexity.exe')
  const { launchProfileApps, processNameMismatchWarnings } = await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/Perplexity.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise

  // Simulate the wrapper exiting immediately after spawning a differently-named
  // child process. The launched image disappears from tasklist while another
  // PID continues running under a different name.
  processNames.delete('perplexity.exe')
  processNames.add('perplexity-helper.exe')
  childHandlers.get('exit')?.()

  const mismatchCall = sender.send.mock.calls.find(
    ([channel]) => channel === 'process-name-mismatch-warning'
  )
  expect(mismatchCall).toBeDefined()
  const payload = mismatchCall?.[1] as { app: string; warning: string }
  expect(payload.app).toBe('C:/Tools/Perplexity.exe')
  // Wording must (a) name the exited wrapper, (b) state SimLauncher loses
  // tracking, (c) point the user at Task Manager + the profile editor control to fix.
  expect(payload.warning).toContain('Perplexity.exe')
  expect(payload.warning).toMatch(/no longer detect when you close it/i)
  expect(payload.warning).toMatch(/task manager/i)
  expect(payload.warning).toMatch(/Secondary executables to watch/i)

  // Persistent strip warning carries the same actionable copy so the user
  // doesn't only see it during the 5s toast window.
  const stripWarning = processNameMismatchWarnings.values().next().value
  expect(stripWarning?.warning).toBe(payload.warning)
})

test('killLaunchedApps does not create a wrapper warning for user-initiated closes', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Tools/Perplexity.exe')
  processNames.add('perplexity.exe')
  const { getRunningApps, killLaunchedApps, launchProfileApps } = await loadProcessModulesWithStore(
    {
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { customapp1: 'C:/Tools/Perplexity.exe' }
    }
  )
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/Perplexity.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise

  const killPromise = killLaunchedApps('ac')
  processNames.delete('perplexity.exe')
  childHandlers.get('exit')?.()

  await expect(killPromise).resolves.toMatchObject({ success: true, failedCount: 0 })
  expect(sender.send).not.toHaveBeenCalledWith(
    'process-name-mismatch-warning',
    expect.objectContaining({ app: 'C:/Tools/Perplexity.exe' })
  )
  await expect(getRunningApps()).resolves.not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Tools/Perplexity.exe',
        warning: expect.any(String)
      })
    ])
  )
})

test('getRunningApps does not notify when a game executable exits within the post-launch window (#330)', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Games/BeamNG.drive.exe')
  const { launchProfileApps, processNameMismatchWarnings } = await loadProcessModulesWithStore({
    gamePaths: { beamng: 'c:/games/beamng.drive.exe' }
  })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'beamng', ['C:/Games/BeamNG.drive.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise

  processNames.delete('beamng.drive.exe')
  childHandlers.get('exit')?.()

  // Silent mismatch entry IS created (preserves launchedGameKeys for tracked adoption)
  expect(processNameMismatchWarnings.size).toBe(1)
  const entry = processNameMismatchWarnings.values().next().value!
  // Game entries persist indefinitely — no TTL, cleaned up when tracked child exits
  expect(entry.expiresAt).toBeUndefined()
  // But no user-facing notification is sent for game executables
  expect(sender.send).not.toHaveBeenCalledWith(
    'process-name-mismatch-warning',
    expect.objectContaining({ app: 'C:/Games/BeamNG.drive.exe' })
  )
})

test('getRunningApps does not warn when a launched process exits after the post-launch window', async () => {
  const dateNow = vi.spyOn(Date, 'now')
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  dateNow.mockReturnValue(1000)
  markExistingPath('C:/Program Files/CrewChief/CrewChief.exe')
  const { launchProfileApps, getRunningApps } = await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', [
    'C:/Program Files/CrewChief/CrewChief.exe'
  ])
  childHandlers.get('spawn')?.()
  await launchPromise

  dateNow.mockReturnValue(11001)
  processNames.delete('crewchief.exe')
  childHandlers.get('exit')?.()

  await expect(getRunningApps()).resolves.not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Program Files/CrewChief/CrewChief.exe',
        warning: expect.any(String)
      })
    ])
  )
  dateNow.mockRestore()
})

test('launchProfileApps rejects empty launches when every configured executable is invalid or missing', async () => {
  const { launchProfileApps } = await loadProcessModules()

  await expect(
    launchProfileApps(sender, 'ac', ['C:/Tools/not-an-exe.txt', 'C:/Tools/Missing.exe'])
  ).resolves.toMatchObject({
    success: false,
    error: 'No valid executable paths configured.',
    skipped: [
      { key: 'C:/Tools/not-an-exe.txt', path: 'C:/Tools/not-an-exe.txt', reason: 'invalid' },
      { key: 'C:/Tools/Missing.exe', path: 'C:/Tools/Missing.exe', reason: 'missing' }
    ]
  })
})

// #639: a moved/deleted game exe used to be filtered out silently, and the
// launch still reported plain success as long as one other app started. The
// caller must be able to tell "some apps launched, one was skipped" apart
// from a full success via the new `skipped` field.
test('launchProfileApps reports skipped entries when some profile apps launch and others have a missing or invalid path (#639)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModules()

  await expect(
    launchProfileApps(sender, 'ac', [
      'C:/Tools/SimHub.exe',
      'C:/Games/AC/acs.exe',
      'C:/Tools/not-an-exe.txt'
    ])
  ).resolves.toMatchObject({
    success: true,
    launchedCount: 1,
    skipped: [
      { key: 'C:/Games/AC/acs.exe', path: 'C:/Games/AC/acs.exe', reason: 'missing' },
      { key: 'C:/Tools/not-an-exe.txt', path: 'C:/Tools/not-an-exe.txt', reason: 'invalid' }
    ]
  })
})

// The on-disk log line must match the attributed reason: a well-formed .exe
// that no longer exists is "missing", not "invalid" (#639).
test('a well-formed but missing exe is logged as missing, not invalid', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModules()

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe', 'C:/Games/AC/acs.exe'])

  const loggedLines = appErrorLogFsMock.appendFileSync.mock.calls.map((call) => String(call[1]))
  expect(
    loggedLines.some((line) => line.includes('Skipping missing executable: C:/Games/AC/acs.exe'))
  ).toBe(true)
  expect(loggedLines.some((line) => line.includes('Skipping invalid path'))).toBe(false)
})

test('launchProfileApps skips profile apps that are already running', async () => {
  const { launchProfileApps } = await loadProcessModules()

  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 0,
    skippedCount: 1,
    message: 'All profile applications are already running.'
  })
})

// #674, the launch half. `tasklist` reports image NAMES with no path, so a
// same-named process from anywhere on the system used to make this filter drop
// a configured app that was not running at all. The user's companion silently
// never started, was counted as "already running", and was later blamed on
// elevation when Close Apps could not find it.
//
// The collider does not have to be related to anything the user configured: in
// the field repro it was ambient `cmd.exe` instances belonging to a build tool.
test('a same-named process at another path no longer blocks the launch (#674)', async () => {
  const { launchProfileApps } = await loadProcessModules()

  markExistingPath('C:/Tools/Overlay.exe')
  // The collider: same image name, entirely different path, readable.
  registerProcess('C:/UserApps/Overlay.exe', 'overlay.exe', '4321')
  processNames.add('overlay.exe')

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Overlay.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 1,
    skippedCount: 0
  })
  expect(spawnCalls.map((call) => call.appPath)).toContain('C:/Tools/Overlay.exe')
})

// The other direction, and the one that must not regress: a process genuinely
// running AT the configured path is still skipped. Getting this wrong would
// start a second copy of every companion on every launch.
test('a process at the configured path is still skipped (#674)', async () => {
  const { launchProfileApps } = await loadProcessModules()

  markExistingPath('C:/Tools/Overlay.exe')
  registerProcess('C:/Tools/Overlay.exe', 'overlay.exe', '4321')
  processNames.add('overlay.exe')

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Overlay.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 0,
    skippedCount: 1
  })
})

// #390 MUST NOT REGRESS. A process running at higher integrity than a
// non-elevated SimLauncher hides its path, which is byte-identical to the
// collision signal from a path-scoped query. That is the whole reason the fix
// had to widen the query instead of inverting a predicate: here the answer is
// genuinely unknown, so the app keeps its pre-#674 behaviour and skips.
test('an elevated same-named process with no readable path is still skipped (#390)', async () => {
  const { launchProfileApps } = await loadProcessModules()

  markExistingPath('C:/Tools/Overlay.exe')
  registerHiddenProcess('overlay.exe', '4321')
  processNames.add('overlay.exe')

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Overlay.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 0,
    skippedCount: 1
  })
})

// The free half of the discriminator. Session 0 is the non-interactive services
// session, so it cannot be hosting the companion the user launched, and that is
// what makes an unreadable path decidable there. On a real machine this covers
// 170 of the 187 processes whose path WMI will not disclose, at the cost of an
// integer that is already in the tasklist output.
test('a same-named service in session 0 does not block the launch (#674)', async () => {
  const { launchProfileApps } = await loadProcessModules()

  markExistingPath('C:/Tools/Overlay.exe')
  registerHiddenProcess('overlay.exe', '4321', 0)
  processNames.add('overlay.exe')

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Overlay.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 1,
    skippedCount: 0
  })
})

// The cost guarantee, and the reason this fix does not fight the footprint
// milestone. Verification is only reached for a path whose image name is
// actually in the tasklist, so an ordinary launch with nothing colliding pays
// for no enumeration at all. Without this the fix would add a PowerShell spawn
// to every launch, which is the cost profile it was scoped to avoid.
test('a launch with no name collision runs no enumeration at all (#674)', async () => {
  const { launchProfileApps } = await loadProcessModules()

  markExistingPath('C:/Tools/Overlay.exe')

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Overlay.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })

  const enumerations = execFileCalls.filter(
    (call) =>
      call.command === 'powershell.exe' &&
      typeof (call.options.env as Record<string, string> | undefined)
        ?.SIMLAUNCHER_TARGET_PROCESS_NAMES === 'string'
  )
  expect(enumerations).toHaveLength(0)
})

// ...and when it does collide, it is ONE spawn for the whole batch rather than
// one per app. The cost is proportional to collisions, not to profile size.
test('several colliding apps are verified in a single enumeration (#674)', async () => {
  const { launchProfileApps } = await loadProcessModules()

  markExistingPath('C:/Tools/Overlay.exe')
  markExistingPath('C:/Tools/Launcher.exe')
  registerProcess('C:/UserApps/Overlay.exe', 'overlay.exe', '1')
  registerProcess('C:/UserApps/Launcher.exe', 'launcher.exe', '2')
  processNames.add('overlay.exe')
  processNames.add('launcher.exe')

  await expect(
    launchProfileApps(sender, 'ac', ['C:/Tools/Overlay.exe', 'C:/Tools/Launcher.exe'])
  ).resolves.toMatchObject({ success: true, launchedCount: 2, skippedCount: 0 })

  const enumerations = execFileCalls.filter(
    (call) =>
      call.command === 'powershell.exe' &&
      typeof (call.options.env as Record<string, string> | undefined)
        ?.SIMLAUNCHER_TARGET_PROCESS_NAMES === 'string'
  )
  expect(enumerations).toHaveLength(1)
})

// #739: the renderer concatenates the skip warning onto `message`, so a summary
// claiming "All" while `skipped` is non-empty produces a toast that contradicts
// itself in consecutive sentences. Note the two senses of "skipped" in the
// payload: `skippedCount` is "already running", `skipped` is "missing/invalid".
test('nothing left to spawn does not claim ALL apps are running when one was skipped as missing', async () => {
  const { launchProfileApps } = await loadProcessModules()

  // SimHub exists and is already up; the game exe does not resolve at all.
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')

  const result = await launchProfileApps(sender, 'ac', [
    'C:/Tools/SimHub.exe',
    'C:/Games/AC/acs.exe'
  ])

  expect(result).toMatchObject({
    success: true,
    message: 'The remaining profile applications are already running.',
    launchedCount: 0,
    skippedCount: 1
  })
  // Assert the harness really reached this branch rather than bailing out at
  // the empty-validApps guard above it, which would also produce a plausible
  // message with no spawn.
  expect(result.skipped).toHaveLength(1)
  expect(result.skipped?.[0]).toMatchObject({ path: 'C:/Games/AC/acs.exe', reason: 'missing' })
  expect(spawnCalls).toHaveLength(0)
})

test('a launch that skipped a missing app does not report ALL applications launched', async () => {
  const { launchProfileApps } = await loadProcessModules()

  // SimHub exists and is NOT running, so it launches; the game exe is missing.
  markExistingPath('C:/Tools/SimHub.exe')

  const result = await launchProfileApps(sender, 'ac', [
    'C:/Tools/SimHub.exe',
    'C:/Games/AC/acs.exe'
  ])

  expect(result).toMatchObject({
    success: true,
    message: 'Started 1 app.',
    launchedCount: 1,
    skippedCount: 0
  })
  expect(result.skipped).toHaveLength(1)
  // Without this the test passes even if nothing spawned at all.
  expect(spawnCalls).toHaveLength(1)
  expect(spawnCalls[0]).toMatchObject({ appPath: 'C:/Tools/SimHub.exe' })
})

test('an already-running app is still counted when another app was skipped as missing', async () => {
  const { launchProfileApps } = await loadProcessModules()

  // One running, one launchable, one missing: `skippedCount` and `skipped` are
  // BOTH non-empty. Pins the arm order — testing `skipped.length` before
  // `skippedCount` drops the already-running count from the summary.
  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('C:/Tools/CrewChief.exe')
  processNames.add('simhub.exe')

  const result = await launchProfileApps(sender, 'ac', [
    'C:/Tools/SimHub.exe',
    'C:/Tools/CrewChief.exe',
    'C:/Games/AC/acs.exe'
  ])

  expect(result).toMatchObject({
    success: true,
    message: 'Started 1 app; skipped 1 already running.',
    launchedCount: 1,
    skippedCount: 1
  })
  expect(result.skipped).toHaveLength(1)
  expect(spawnCalls).toHaveLength(1)
  expect(spawnCalls[0]).toMatchObject({ appPath: 'C:/Tools/CrewChief.exe' })
})

// Both review bots on PR #795 found the same hole in the ternary this replaced:
// with launchedCount at 0 it either emitted "Started 0 apps" or fell through to
// "All profile applications launched." while entries had been skipped as
// missing, which is the #739 contradiction the PR set out to remove.
const loadSummaryBuilder = async () =>
  (await import('../../src/main/processes/launchSummary')).buildLaunchSummaryMessage

test('summary: nothing started and something missing does not claim everything launched', async () => {
  expect((await loadSummaryBuilder())(0, 0, 1)).toBe('No apps were started.')
})

test('summary: nothing started never emits a zero count', async () => {
  const build = await loadSummaryBuilder()
  expect(build(0, 2, 0)).toBe('No apps were started; 2 were already running.')
  expect(build(0, 1, 1)).toBe('No apps were started; 1 was already running.')
})

test('summary: an already-running count survives a missing entry in the same launch', async () => {
  expect((await loadSummaryBuilder())(1, 1, 1)).toBe('Started 1 app; skipped 1 already running.')
})

test('summary: a missing entry alone drops the ALL claim but keeps the count', async () => {
  expect((await loadSummaryBuilder())(2, 0, 1)).toBe('Started 2 apps.')
})

test('summary: a clean launch is unchanged', async () => {
  expect((await loadSummaryBuilder())(3, 0, 0)).toBe('All profile applications launched.')
})

// #897. The already-running count had no identity, so a launch pressed while
// the game was up said "Started 3 apps; skipped 1 already running" and read as
// a fourth app nobody configured. The game is named as the game, and the number
// that remains is the companions.
test('summary: the game is named as the game, never counted among the apps (#897)', async () => {
  const build = await loadSummaryBuilder()
  const game = { skippedGameName: 'Assetto Corsa' }
  expect(build(3, 1, 0, game)).toBe('Started 3 apps; Assetto Corsa was already running.')
  expect(build(3, 3, 0, game)).toBe(
    'Started 3 apps; Assetto Corsa and 2 apps were already running.'
  )
  expect(build(1, 2, 1, game)).toBe('Started 1 app; Assetto Corsa and 1 app were already running.')
  expect(build(0, 1, 0, game)).toBe('No apps were started; Assetto Corsa was already running.')
  expect(build(0, 3, 1, game)).toBe(
    'No apps were started; Assetto Corsa and 2 apps were already running.'
  )
})

// The other half of #897: a consent prompt nobody answered inside the grace
// window was counted as started. `launchedCount` keeps counting it, because the
// cooldown it drives has to cover a late approval, but the sentence gives it its
// own clause instead of folding it into "Started N apps".
test('summary: an unanswered consent prompt gets its own clause instead of counting as started (#897)', async () => {
  const build = await loadSummaryBuilder()
  expect(build(4, 1, 0, { awaitingElevationCount: 1 })).toBe(
    'Started 3 apps; 1 is waiting for administrator permission; skipped 1 already running.'
  )
  expect(build(3, 0, 0, { awaitingElevationCount: 2 })).toBe(
    'Started 1 app; 2 are waiting for administrator permission.'
  )
  expect(build(1, 0, 0, { awaitingElevationCount: 1 })).toBe(
    'No apps were started; 1 is waiting for administrator permission.'
  )
  expect(build(2, 1, 0, { skippedGameName: 'Assetto Corsa', awaitingElevationCount: 1 })).toBe(
    'Started 1 app; 1 is waiting for administrator permission; Assetto Corsa was already running.'
  )
})

// #873: an entry left out because an earlier launch's prompt for the same slot
// is still unanswered reads the same to the user, so it joins the same clause.
// But this sequence handed nothing to that prompt, so it is not in
// `launchedCount` and must not be subtracted from the apps that did start.
test('summary: a slot still waiting on an earlier prompt joins the waiting clause (#873)', async () => {
  const { buildLaunchSummaryMessage: build, buildNothingToLaunchMessage } =
    await import('../../src/main/processes/launchSummary')
  expect(build(2, 0, 0, { alreadyAwaitingCount: 1 })).toBe(
    'Started 2 apps; 1 is waiting for administrator permission.'
  )
  expect(build(3, 0, 0, { awaitingElevationCount: 1, alreadyAwaitingCount: 1 })).toBe(
    'Started 2 apps; 2 are waiting for administrator permission.'
  )
  expect(buildNothingToLaunchMessage(1, 0, undefined, 1)).toBe(
    'No apps were started; 1 is waiting for administrator permission; 1 was already running.'
  )
  expect(buildNothingToLaunchMessage(1, 0, 'Assetto Corsa', 1)).toBe(
    'No apps were started; 1 is waiting for administrator permission; Assetto Corsa was already running.'
  )
  // Nothing waiting: the existing wording, untouched.
  expect(buildNothingToLaunchMessage(2, 0)).toBe('All profile applications are already running.')
})

// #1168: a stopped launch words each fate on its own terms, in both numbers.
// Nothing that started nothing is mentioned at all (Codex P2 on #779).
test('summary: a stopped launch says waiting, started and may-have-started apart (#1168)', async () => {
  const { buildStoppedLaunchMessage: build } =
    await import('../../src/main/processes/launchSummary')
  expect(build([])).toBe('Launch cancelled: closed apps instead.')
  expect(build(['cancelled', 'failed'])).toBe('Launch cancelled: closed apps instead.')
  expect(build(['waiting', 'waiting'])).toBe(
    'Launch cancelled: closed apps instead. 2 apps are still waiting for administrator permission and will start if you answer Yes to the Windows prompts.'
  )
  expect(build(['unknown', 'waiting', 'survived'])).toBe(
    'Launch cancelled: closed apps instead.' +
      ' One app started with administrator permission and cannot be closed from here.' +
      ' One app is still waiting for administrator permission and will start if you answer Yes to the Windows prompt.' +
      ' One app may have started with administrator permission and could not be closed from here.'
  )
  expect(build(['survived', 'survived', 'unknown', 'unknown'])).toBe(
    'Launch cancelled: closed apps instead.' +
      ' 2 apps started with administrator permission and cannot be closed from here.' +
      ' 2 apps may have started with administrator permission and could not be closed from here.'
  )
})

// #952, the branch #897 left alone: a launch that STARTS the game counted it as
// one of the apps. The 1.2.1 smoke run read "Started 3 apps; 1 is waiting for
// administrator permission" for a game and two companions. The game is named as
// the game here too, and never as "and 0 apps" when it started on its own.
test('summary: a game that started is named as the game, never counted among the apps (#952)', async () => {
  const build = await loadSummaryBuilder()
  const game = { startedGameName: 'RaceRoom' }
  expect(build(4, 0, 0, { ...game, awaitingElevationCount: 1 })).toBe(
    'Started RaceRoom and 2 apps; 1 is waiting for administrator permission.'
  )
  expect(build(2, 1, 0, game)).toBe('Started RaceRoom and 1 app; skipped 1 already running.')
  expect(build(1, 1, 0, game)).toBe('Started RaceRoom; skipped 1 already running.')
  expect(build(2, 0, 1, game)).toBe('Started RaceRoom and 1 app.')
  expect(build(1, 0, 1, game)).toBe('Started RaceRoom.')
  expect(build(2, 0, 0, { ...game, awaitingElevationCount: 1 })).toBe(
    'Started RaceRoom; 1 is waiting for administrator permission.'
  )
  // A clean launch still makes the ALL claim, with or without the game in it.
  expect(build(3, 0, 0, game)).toBe('All profile applications launched.')
  expect(build(1, 0, 0, game)).toBe('All profile applications launched.')
})

// #952 end to end. The missing entry keeps the sentence from collapsing into
// "All profile applications launched.", which is what makes the count visible:
// before the fix this read "Started 2 apps." for a game and one companion.
test('a launch that starts the game names it instead of counting it (#952)', async () => {
  markExistingPath('C:/Games/AssettoCorsa.exe')
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  const result = await launchProfileApps(sender, 'ac', [
    { key: 'ac', path: 'C:/Games/AssettoCorsa.exe' },
    { key: 'simhub', path: 'C:/Tools/SimHub.exe' },
    'C:/Tools/Missing.exe'
  ])

  expect(result).toMatchObject({
    success: true,
    message: 'Started Assetto Corsa and 1 app.',
    // The count the cooldown reads still includes the game (#897 kept it too).
    launchedCount: 2,
    skippedCount: 0
  })
  expect(result.skipped).toHaveLength(1)
  expect(spawnCalls.map((call) => call.appPath)).toEqual([
    'C:/Games/AssettoCorsa.exe',
    'C:/Tools/SimHub.exe'
  ])
})

// The end-to-end shape of the first #897 occurrence: Launch on a profile whose
// game is already up, which is the ordinary way to start companions alongside a
// sim you already have open. The game entry comes from the store like the IPC
// handler's does, so the skip has an identity to name.
test('a launch with the game already running names the game instead of counting it (#897)', async () => {
  markExistingPath('C:/Games/AssettoCorsa.exe')
  markExistingPath('C:/Tools/SimHub.exe')
  registerProcess('C:/Games/AssettoCorsa.exe', 'assettocorsa.exe', '4242')
  processNames.add('assettocorsa.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  const result = await launchProfileApps(sender, 'ac', [
    { key: 'ac', path: 'C:/Games/AssettoCorsa.exe' },
    { key: 'simhub', path: 'C:/Tools/SimHub.exe' }
  ])

  expect(result).toMatchObject({
    success: true,
    message: 'Started 1 app; Assetto Corsa was already running.',
    launchedCount: 1,
    skippedCount: 1
  })
  expect(spawnCalls.map((call) => call.appPath)).toEqual(['C:/Tools/SimHub.exe'])
})

test('nothing to launch with the game among the running entries names it (#897)', async () => {
  markExistingPath('C:/Games/AssettoCorsa.exe')
  markExistingPath('C:/Tools/SimHub.exe')
  registerProcess('C:/Games/AssettoCorsa.exe', 'assettocorsa.exe', '4242')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4243')
  processNames.add('assettocorsa.exe')
  processNames.add('simhub.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  // Plain paths, the legacy input shape: the game is still recognised by its
  // configured path, so a caller that never learned about entries gets the
  // same sentence.
  await expect(
    launchProfileApps(sender, 'ac', ['C:/Games/AssettoCorsa.exe'])
  ).resolves.toMatchObject({
    success: true,
    message: 'Assetto Corsa is already running.',
    launchedCount: 0,
    skippedCount: 1
  })

  await expect(
    launchProfileApps(sender, 'ac', ['C:/Games/AssettoCorsa.exe', 'C:/Tools/SimHub.exe'])
  ).resolves.toMatchObject({
    success: true,
    message: 'Assetto Corsa and 1 app are already running.',
    launchedCount: 0,
    skippedCount: 2
  })
  expect(spawnCalls).toHaveLength(0)
})

// The second #897 occurrence, from the 1.2.0 smoke run: "osk.exe requested
// administrator permission ... Started 4 apps; skipped 1 already running." The
// prose hedged and the number counted the unanswered prompt as started.
test('an unanswered consent prompt is not counted as started in the summary (#897)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const resultPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    const result = await resultPromise

    expect(result.success).toBe(true)
    // The one entry that started is the game, so it is named rather than
    // counted. This used to read "Started 1 app", which pinned the other half
    // of the same defect: the game counted as an app (#952).
    expect(result.message).toBe('Started Assetto Corsa; 1 is waiting for administrator permission.')
    // The hedge beside it is unchanged, and so is the count the cooldown reads:
    // a late approval can still start the app, so the block has to cover it.
    expect(result.warning).toContain('requested administrator permission')
    expect(result.launchedCount).toBe(2)
    expect(result.elevatedCount).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// #879: the profile switch names each app in its toast, so a launch reports
// what became of each entry, by slot, with the sentence a failure carries.
test('launchProfileApps reports what became of each entry, by slot (#879)', async () => {
  markExistingPath('C:/Tools/Broken.exe')
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    appPaths: { customapp1: 'C:/Tools/Broken.exe', simhub: 'C:/Tools/SimHub.exe' }
  })
  vi.mocked(await import('child_process')).spawn.mockImplementationOnce(() => {
    throw new Error('spawn exploded')
  })

  const result = await launchProfileApps(sender, 'ac', [
    { key: 'customapp1', path: 'C:/Tools/Broken.exe' },
    { key: 'simhub', path: 'C:/Tools/SimHub.exe' }
  ])

  expect(result.success).toBe(false)
  expect(result.outcomes).toEqual([
    {
      key: 'customapp1',
      path: 'C:/Tools/Broken.exe',
      status: 'failed',
      error: 'Windows could not start it. The log has details: Settings, About, Open logs folder.'
    },
    { key: 'simhub', path: 'C:/Tools/SimHub.exe', status: 'started' }
  ])
})

// An app behind an unanswered prompt has not started, and nothing may say it
// did (#779), so its outcome says it is waiting.
test('an entry still behind its consent prompt is reported as waiting, not started (#879)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/SimHub.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    const { launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', simhub: 'C:/Tools/SimHub.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const resultPromise = launchProfileApps(sender, 'ac', [
      { key: 'admin', path: 'C:/Tools/Admin Tool.exe' },
      { key: 'simhub', path: 'C:/Tools/SimHub.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    const result = await resultPromise

    expect(result.outcomes).toEqual([
      { key: 'admin', path: 'C:/Tools/Admin Tool.exe', status: 'awaiting' },
      { key: 'simhub', path: 'C:/Tools/SimHub.exe', status: 'started' }
    ])
  } finally {
    vi.useRealTimers()
  }
})

test('launchProfileApps parses custom app arguments with quoted paths and escaped quotes', async () => {
  markExistingPath('C:/Tools/Custom Tool.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    appPaths: { customapp1: 'C:/Tools/Custom Tool.exe' },
    appArgs: {
      customapp1: String.raw`--config "C:/Users/Driver/Sim Configs/main profile.json" --label "Crew \"Chief\""`
    }
  })

  await expect(
    launchProfileApps(sender, 'ac', ['C:/Tools/Custom Tool.exe'])
  ).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })

  expect(spawnCalls[0]).toMatchObject({
    appPath: 'C:/Tools/Custom Tool.exe',
    args: ['--config', 'C:/Users/Driver/Sim Configs/main profile.json', '--label', 'Crew "Chief"']
  })
  expect(invalidateProcessNameCacheMock).toHaveBeenCalled()
})

test('launchProfileApps treats PowerShell-sensitive custom argument characters as literal spawn args', async () => {
  markExistingPath('C:/Tools/Custom Tool.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    appPaths: { customapp1: 'C:/Tools/Custom Tool.exe' },
    appArgs: {
      customapp1:
        '--name "literal & value" --pattern "$(Get-Process); | %{rm} `whoami`" --flag "^caret"'
    }
  })

  await expect(
    launchProfileApps(sender, 'ac', ['C:/Tools/Custom Tool.exe'])
  ).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })

  expect(spawnCalls[0]).toMatchObject({
    appPath: 'C:/Tools/Custom Tool.exe',
    args: [
      '--name',
      'literal & value',
      '--pattern',
      '$(Get-Process); | %{rm} `whoami`',
      '--flag',
      '^caret'
    ]
  })
})

test('launchProfileApps uses encoded PowerShell command for elevated launches with literal custom args', async () => {
  markExistingPath('C:/Tools/Admin Tool.exe')
  spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
  const { launchProfileApps } = await loadProcessModulesWithStore({
    appPaths: { customapp1: 'C:/Tools/Admin Tool.exe' },
    appArgs: {
      customapp1: `--path "C:/Users/Driver/Sim Configs" --literal "$(Start-Process calc); 'single' & value"`
    }
  })

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Admin Tool.exe'])).resolves.toMatchObject(
    {
      success: true,
      launchedCount: 1,
      elevatedCount: 1
    }
  )

  const elevatedCall = execFileCalls.find((call) => call.command === 'powershell.exe')
  expect(elevatedCall).toMatchObject({
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', expect.any(String)],
    options: { windowsHide: true }
  })
  expect(elevatedCall?.args.join(' ')).not.toContain('Start-Process -FilePath')

  const decodedCommand = Buffer.from(elevatedCall!.args[3], 'base64').toString('utf16le')
  expect(decodedCommand).toContain("$payload = ConvertFrom-Json @'")
  expect(decodedCommand).toContain(
    'Start-Process -FilePath $payload.filePath -ArgumentList $payload.argumentLine -WorkingDirectory $payload.workingDirectory -Verb RunAs'
  )
  // #1098: one quoted string, not the array, which Start-Process would join
  // with bare spaces and so split `Sim Configs` into two arguments.
  const payload = JSON.parse(decodedCommand.split("@'\n")[1].split("\n'@")[0])
  expect(payload).toEqual({
    filePath: 'C:/Tools/Admin Tool.exe',
    argumentLine: `--path "C:/Users/Driver/Sim Configs" --literal "$(Start-Process calc); 'single' & value"`,
    workingDirectory: 'C:/Tools'
  })
  expect(commandLineToArgv(payload.argumentLine)).toEqual([
    '--path',
    'C:/Users/Driver/Sim Configs',
    '--literal',
    "$(Start-Process calc); 'single' & value"
  ])
})

test('launchProfileApps omits PowerShell ArgumentList for elevated launches without custom args', async () => {
  const { launchProfileApps } = await loadProcessModules()

  markExistingPath('C:/Tools/Admin Tool.exe')
  spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Admin Tool.exe'])).resolves.toMatchObject(
    {
      success: true,
      launchedCount: 1,
      elevatedCount: 1
    }
  )

  const elevatedCall = execFileCalls.find((call) => call.command === 'powershell.exe')
  expect(elevatedCall).toMatchObject({
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', expect.any(String)],
    options: { windowsHide: true }
  })

  const decodedCommand = Buffer.from(elevatedCall!.args[3], 'base64').toString('utf16le')
  expect(decodedCommand).toContain(
    'Start-Process -FilePath $payload.filePath -WorkingDirectory $payload.workingDirectory -Verb RunAs'
  )
  expect(decodedCommand).not.toContain('-ArgumentList')
  expect(JSON.parse(decodedCommand.split("@'\n")[1].split("\n'@")[0])).toEqual({
    filePath: 'C:/Tools/Admin Tool.exe',
    argumentLine: '',
    workingDirectory: 'C:/Tools'
  })
})

test('launchProfileApps resolves args per utility key when two slots share the same exe (#357)', async () => {
  // Two custom-app slots configured with the same .exe but different args:
  // each slot must launch with the args assigned to its own key, not whichever
  // key the path-based reverse lookup happened to find first.
  markExistingPath('C:/Tools/Shared Utility.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    appPaths: {
      customapp1: 'C:/Tools/Shared Utility.exe',
      customapp2: 'C:/Tools/Shared Utility.exe'
    },
    appArgs: {
      customapp1: '--mode debug',
      customapp2: '--mode silent'
    }
  })

  await expect(
    launchProfileApps(sender, 'ac', [
      { key: 'customapp1', path: 'C:/Tools/Shared Utility.exe' },
      { key: 'customapp2', path: 'C:/Tools/Shared Utility.exe' }
    ])
  ).resolves.toMatchObject({
    success: true,
    launchedCount: 2
  })

  expect(spawnCalls).toHaveLength(2)
  expect(spawnCalls[0]).toMatchObject({
    appPath: 'C:/Tools/Shared Utility.exe',
    args: ['--mode', 'debug']
  })
  expect(spawnCalls[1]).toMatchObject({
    appPath: 'C:/Tools/Shared Utility.exe',
    args: ['--mode', 'silent']
  })
})

// #861, the requester's case: Le Mans Ultimate with `+XR`. The game's
// arguments ride on its entry and reach the game only. A utility slot that
// points at the same exe (#357) keeps its own appArgs and gets none of them.
test('the game arguments reach the game, and a slot sharing its exe keeps its own (#861)', async () => {
  markExistingPath('C:/Games/LMU.exe')
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    gamePaths: { lmu: 'C:/Games/LMU.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe', customapp1: 'C:/Games/LMU.exe' },
    appArgs: { simhub: '--minimized', customapp1: '--benchmark' }
  })

  await expect(
    launchProfileApps(sender, 'lmu', [
      { key: 'lmu', path: 'C:/Games/LMU.exe', args: '+XR' },
      { key: 'simhub', path: 'C:/Tools/SimHub.exe' },
      { key: 'customapp1', path: 'C:/Games/LMU.exe' }
    ])
  ).resolves.toMatchObject({ success: true, launchedCount: 3 })

  expect(spawnCalls.map(({ appPath, args }) => ({ appPath, args }))).toEqual([
    { appPath: 'C:/Games/LMU.exe', args: ['+XR'] },
    { appPath: 'C:/Tools/SimHub.exe', args: ['--minimized'] },
    { appPath: 'C:/Games/LMU.exe', args: ['--benchmark'] }
  ])
})

test('blank game arguments add no empty argv entry (#861)', async () => {
  markExistingPath('C:/Games/LMU.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    gamePaths: { lmu: 'C:/Games/LMU.exe' }
  })

  await launchProfileApps(sender, 'lmu', [{ key: 'lmu', path: 'C:/Games/LMU.exe', args: '   ' }])

  expect(spawnCalls[0]).toMatchObject({ appPath: 'C:/Games/LMU.exe', args: [] })
})

// The elevated fallback must pass the same argv the normal spawn would have:
// the arguments are resolved once, before the spawn that fails with EACCES.
test('an elevated game launch passes the game arguments, quoted for Windows (#861)', async () => {
  markExistingPath('C:/Games/LMU.exe')
  spawnErrors.set('C:/Games/LMU.exe', makeAccessDeniedError())
  const { launchProfileApps } = await loadProcessModulesWithStore({
    gamePaths: { lmu: 'C:/Games/LMU.exe' }
  })

  await launchProfileApps(sender, 'lmu', [
    { key: 'lmu', path: 'C:/Games/LMU.exe', args: '+XR --config "C:/My Setups/vr.json"' }
  ])

  const elevatedCall = execFileCalls.find((call) => call.command === 'powershell.exe')
  const decodedCommand = Buffer.from(elevatedCall!.args[3], 'base64').toString('utf16le')
  const payload = JSON.parse(decodedCommand.split("@'\n")[1].split("\n'@")[0])
  expect(commandLineToArgv(payload.argumentLine)).toEqual([
    '+XR',
    '--config',
    'C:/My Setups/vr.json'
  ])
})

// Console-subsystem exes spawned with detached get DETACHED_PROCESS on
// Windows — no console is created and e.g. powershell.exe exits 0 without
// executing anything. They must spawn non-detached so a console is allocated;
// children outlive the parent on Windows either way (#486).
test('launchProfileApps spawns console-subsystem apps without detached (#486)', async () => {
  markExistingPath('C:/Tools/TelemetryCli.exe')
  consoleExePaths.add('C:/Tools/TelemetryCli.exe')
  const { launchProfileApps } = await loadProcessModules()

  await expect(
    launchProfileApps(sender, 'ac', ['C:/Tools/TelemetryCli.exe'])
  ).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })

  expect(spawnCalls[0]).toMatchObject({
    appPath: 'C:/Tools/TelemetryCli.exe',
    options: { detached: false, stdio: 'ignore' }
  })
})

test('launchProfileApps keeps GUI-subsystem apps detached (#486)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModules()

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })

  expect(spawnCalls[0]).toMatchObject({
    appPath: 'C:/Tools/SimHub.exe',
    options: { detached: true, stdio: 'ignore' }
  })
})

// Apps like iOverlay resolve asset paths relative to their CWD; inheriting
// SimLauncher's CWD makes every WIC sprite load fail (hr=0x80070003) and the
// failed render loop leaks memory until OOM. The launcher must always start
// an app in its own folder, the same way Explorer/Steam/DisplayMagician do.
test('launchProfileApps starts each app with its own folder as the working directory (#483)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModules()

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })

  expect(spawnCalls[0]).toMatchObject({
    appPath: 'C:/Tools/SimHub.exe',
    options: { cwd: 'C:/Tools', detached: true, stdio: 'ignore' }
  })
})

test('elevated launches pass the app folder as -WorkingDirectory (#483)', async () => {
  markExistingPath('C:/Tools/Admin Tool.exe')
  spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
  const { launchProfileApps } = await loadProcessModules()

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Admin Tool.exe'])).resolves.toMatchObject(
    {
      success: true,
      launchedCount: 1,
      elevatedCount: 1
    }
  )

  const elevatedCall = execFileCalls.find((call) => call.command === 'powershell.exe')
  const decodedCommand = Buffer.from(elevatedCall!.args[3], 'base64').toString('utf16le')
  expect(decodedCommand).toContain('-WorkingDirectory $payload.workingDirectory')
  expect(JSON.parse(decodedCommand.split("@'\n")[1].split("\n'@")[0])).toMatchObject({
    filePath: 'C:/Tools/Admin Tool.exe',
    workingDirectory: 'C:/Tools'
  })
})

test('launchProfileApps continues the chain when an elevated UAC prompt goes unanswered (#675)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    // The admin companion needs elevation and its UAC prompt is never answered.
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    // launchDelayMs defaults to 0 in beforeEach, so the elevated handoff grace
    // window is the only timer in play.
    const { launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    // Admin tool is ordered before the game. Before #675 the awaited elevation
    // parked the whole sequence (and the single-flight guard) until the ~120s
    // UAC timeout, so the game (ordered last) never launched.
    const resultPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])

    // Fast-forward past the grace window: the stalled handoff resolves
    // optimistically and the loop moves on to the game.
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)

    const result = await resultPromise
    expect(result.success).toBe(true)
    expect(result.elevatedCount).toBe(1)
    expect(result.launchedCount).toBe(2)
    // The game (ordered after the stalled elevated companion) still spawned.
    expect(spawnCalls.some((call) => call.appPath === 'C:/Games/Race.exe')).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

test('a late UAC denial after the grace timer settles inertly, it does not throw or re-report (#675)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const resultPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    const result = await resultPromise

    // The PowerShell host is deliberately left alive past the grace window, so
    // its callback can still fire afterwards — here with the shape of a user
    // who finally DENIED the prompt. resolve() is idempotent, so this must be a
    // no-op: no throw, no second settle, no mutation of the returned summary.
    expect(heldElevatedCallback).not.toBeNull()
    expect(() => heldElevatedCallback?.(makeAccessDeniedError())).not.toThrow()
    await vi.advanceTimersByTimeAsync(0)

    // KNOWN GAP, tracked in #778: the denial lands here AFTER launchProfileApps
    // has already returned, so `lateElevatedOutcomes` cannot correct a summary
    // that is already out. (When the denial arrives while the loop is still
    // running it IS corrected — see the abort test below.) Pinned deliberately
    // so the fix for #778 has to update it on purpose rather than silently
    // changing what users are told.
    expect(result.success).toBe(true)
    expect(result.launchedCount).toBe(2)
    expect(result.elevatedCount).toBe(1)
    // The success branch carries no failedCount at all, so a late denial that
    // misses the window has nowhere to surface even in principle.
    expect(result.failedCount).toBeUndefined()

    // It is discarded from the USER-FACING report only. The callback still runs
    // its whole error branch before the no-op resolve, so the denial is on disk
    // in main-error.log and diagnosable (#638). Pinned so a fix for #778 cannot
    // regress the diagnostics while improving the reporting.
    const launchLogLines = appErrorLogFsMock.appendFileSync.mock.calls.map((call) =>
      String(call[1])
    )
    expect(
      launchLogLines.some(
        (line) => line.includes('Admin Tool.exe') && line.includes('as administrator')
      )
    ).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

// Codex P2 on PR #779. The #675 grace timer reports `elevated` optimistically,
// so a Close Apps landing AFTER it fires used to be told "one app started with
// administrator permission and cannot be closed from here" — about a handoff
// SimLauncher had just successfully killed. It named a survivor that did not
// exist and implied the close had failed.
test('a handoff cancelled after the grace timer is not reported as a surviving elevated app (#675)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App2.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    // A real inter-app delay keeps the loop alive after the grace timer, which
    // is the window Codex identified.
    storeData.launchDelayMs = 5000

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/App2.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Tools/App2.exe'
    ])

    // Grace window expires with the prompt unanswered: the loop moves on and is
    // now sitting in the inter-app delay.
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)

    // Close Apps lands. Its abort kills the still-pending PowerShell host (the
    // mocked child models that by firing the callback with an error), which
    // reports the cancellation — too late for the promise, but in time for the
    // summary.
    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    await killPromise

    const result = await launchPromise

    expect(result.cancelled).toBe(true)
    // Nothing elevated survived, so nothing may be named as unclosable.
    expect(result.elevatedCount).toBe(0)
    expect(result.message).not.toContain('administrator permission')
    // And a handoff that started nothing is not a launched app.
    expect(result.launchedCount).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

// CodeRabbit Major on PR #779. Clearing lateElevatedOutcomes per run is not
// enough on its own: a host left alive by an EARLIER timed-out handoff keeps
// waiting on its prompt and can fire its callback during a LATER sequence, i.e.
// after that clear. Keyed by appPath alone, a denial of the old prompt would
// classify the new handoff for the same exe as gone.
test("a superseded run's late handoff cannot colour the next sequence (#675)", async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App2.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    // Keep run 2's loop alive after its own grace timer, so the stale callback
    // has a summary left to corrupt. With a 0 delay the loop would already have
    // finished and the test would pass for the wrong reason.
    storeData.launchDelayMs = 5000

    const { launchProfileApps, runningProcesses } = await loadProcessModulesWithStore({
      appPaths: {
        admin: 'C:/Tools/Admin Tool.exe',
        customapp2: 'C:/Tools/App2.exe',
        customapp3: 'C:/Tools/Admin Tool.exe'
      }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    // Run 1: prompt goes unanswered, the grace timer fires, the sequence ends
    // with the PowerShell host still alive.
    const firstPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Tools/App2.exe'
    ])
    // Grace window, then run 1's own inter-app delay, so the sequence finishes.
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS + 5000)
    await firstPromise
    const firstRunCallback = heldElevatedCallback
    expect(firstRunCallback).not.toBeNull()

    // Clear the post-launch cooldown so run 2 is admitted, and forget what run
    // 1 spawned so run 2 does not skip everything as already running.
    await vi.advanceTimersByTimeAsync(11000)
    processNames.clear()
    runningProcesses.clear()

    // Run 2: the SAME exe, again unanswered, again resolved optimistically.
    // Through another slot (#357): the same slot would now wait on run 1's
    // prompt rather than raise a second one (#873).
    const secondPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp3', path: 'C:/Tools/Admin Tool.exe' },
      { key: 'customapp2', path: 'C:/Tools/App2.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)

    // Run 1's abandoned prompt is finally DENIED, mid-run-2. It must not be
    // attributed to run 2's still-pending handoff for the same exe.
    firstRunCallback?.(makeAccessDeniedError())
    await vi.advanceTimersByTimeAsync(0)

    // Now let run 2's inter-app delay elapse so its summary is computed AFTER
    // the stale write would have landed.
    await vi.advanceTimersByTimeAsync(5000)
    const result = await secondPromise

    // Run 2's handoff is still unknown, not gone: it stays counted.
    expect(result.success).toBe(true)
    expect(result.elevatedCount).toBe(1)
    expect(result.launchedCount).toBe(2)
  } finally {
    vi.useRealTimers()
  }
})

// CodeRabbit Major on PR #779, the within-run half. Two profile slots may point
// at the SAME exe (per-slot args, #357), so one sequence can hold two live
// elevated handoffs for one path. Keyed by appPath, the second callback would
// overwrite the first and its outcome would be applied to BOTH results.
test('two handoffs for the same exe in one run do not share a late outcome (#675)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App3.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    storeData.launchDelayMs = 5000

    const { launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: {
        customapp1: 'C:/Tools/Admin Tool.exe',
        customapp2: 'C:/Tools/Admin Tool.exe',
        customapp3: 'C:/Tools/App3.exe'
      }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    // A third, ordinary app last, purely so the loop is still running when the
    // late denial lands. Without it the summary is already computed and the test
    // would pass no matter how the map is keyed.
    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' },
      { key: 'customapp2', path: 'C:/Tools/Admin Tool.exe' },
      { key: 'customapp3', path: 'C:/Tools/App3.exe' }
    ])

    // Slot 1's prompt goes unanswered, its grace timer fires, the loop waits out
    // the inter-app delay and slot 2 starts its own handoff.
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS + 5000)
    // Slot 2's grace timer. The loop is now in the delay before slot 3.
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    expect(heldElevatedCallbacks).toHaveLength(2)

    // ONLY slot 1 is denied. Slot 2's prompt is still on screen.
    heldElevatedCallbacks[0](makeAccessDeniedError())
    await vi.advanceTimersByTimeAsync(0)

    // Let slot 3 spawn so the sequence ends and the summary is computed.
    await vi.advanceTimersByTimeAsync(5000)
    const result = await launchPromise

    // Slot 1 is gone, slot 2 is still unknown and must stay counted. Keyed by
    // appPath both would resolve to gone and these would be 0 and 1.
    expect(result.elevatedCount).toBe(1)
    expect(result.launchedCount).toBe(2)
  } finally {
    vi.useRealTimers()
  }
})

// Codex P1 on PR #779. Once the grace window expires the sequence moves on and
// its AbortController is unregistered when it ends, but the PowerShell host is
// deliberately left alive. Without a registry the kill path can no longer reach
// it, so approving the still-visible prompt would start the app AFTER the user
// asked to close everything.
test('Close Apps after the sequence ended still kills a pending elevated handoff (#675)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // Sequence over, controller gone, prompt still on screen and nothing has
    // been killed yet.
    expect(elevatedHostKills).toHaveLength(0)

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    await killPromise

    // The kill reached the orphaned host, so a late approval cannot start it.
    expect(elevatedHostKills).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

// --- #809: a cancelled handoff strands its consent prompt on screen ---
//
// Killing the PowerShell host stops the app from starting but does NOT remove
// the Windows consent prompt (verified on a real machine: it stayed up, and
// answering Yes started nothing). Both cancellation paths have to say so, or the
// only readings left to the user are "elevation is broken" or "SimLauncher
// failed to start it", neither of which is true.

// The main process reports a COUNT. The sentence itself is composed in the
// renderer and asserted in tests/renderer/gameRowStrandedConsentPrompt.test.tsx,
// which is where it can be proven to actually reach the user.

test('a Close Apps that cancels a pending handoff mid-sequence explains the stranded prompt (#809)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App2.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    storeData.launchDelayMs = 5000

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/App2.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Tools/App2.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    const killResult = await killPromise

    const result = await launchPromise

    expect(result.cancelled).toBe(true)
    // Said exactly ONCE. Mid-sequence the user gets both messages, and an
    // earlier version of this fix counted the same handoff at both callers, so
    // the sentence appeared twice for a single prompt.
    expect(killResult.strandedConsentPrompts).toBe(1)
    // Reported once: the launch summary must not carry it as well.
    expect(result.strandedConsentPrompts).toBeUndefined()
    // The #779 guarantee must survive: we killed it, so it must not be
    // described as something that started or that we failed to close.
    expect(result.message).not.toContain('administrator permission')
  } finally {
    vi.useRealTimers()
  }
})

// The window this fix originally missed. Before the grace timer fires the
// handoff is not in the pending registry yet (it is only registered when the
// timer expires), so counting cancellations at the kill entry points saw
// nothing here — even though the abort had killed the host and the prompt was
// left on screen exactly as in the documented case. A user who clicks Close
// Apps promptly, within 10s, lands here rather than in the case the issue
// describes.
test('a Close Apps BEFORE the grace window expires still explains the stranded prompt (#809)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App2.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    storeData.launchDelayMs = 5000

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/App2.exe' }
    })

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Tools/App2.exe'
    ])
    // Well inside the grace window: the prompt is up, the sequence is parked on
    // it, and nothing has been registered as pending yet.
    await vi.advanceTimersByTimeAsync(10)

    const killResult = await killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    await launchPromise

    // The host really was killed, which is what strands the prompt.
    expect(elevatedHostKills).toHaveLength(1)
    expect(killResult.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

test('a Close Apps that cancels a pending handoff after the sequence ended explains it too (#809)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // The sequence is over, so its summary is already delivered. The kill result
    // is the only message left that can explain the prompt.
    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    const result = await killPromise

    expect(elevatedHostKills).toHaveLength(1)
    expect(result.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

test('two cancelled handoffs are described in the plural (#809)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/Admin Two.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    spawnErrors.set('C:/Tools/Admin Two.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/Admin Two.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Tools/Admin Two.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS * 2)
    await launchPromise

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    const result = await killPromise

    expect(elevatedHostKills).toHaveLength(2)
    expect(result.strandedConsentPrompts).toBe(2)
  } finally {
    vi.useRealTimers()
  }
})

test('a later Close Apps does not repeat the prompt warning for an old cancellation (#809)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    const firstKill = await killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    expect(firstKill.strandedConsentPrompts).toBe(1)

    // Same session, nothing pending any more. The count is consumed by the
    // message that reported it, so a later kill must not resurrect it and warn
    // about a dialog that is not there.
    const secondKill = await killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    expect(secondKill.strandedConsentPrompts).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

test('an ordinary Close Apps with no pending handoff says nothing about a prompt (#809)', async () => {
  markExistingPath('C:/Tools/App2.exe')
  processNames.add('app2.exe')
  registerProcess('C:/Tools/App2.exe', 'app2.exe', '4321')

  const { killLaunchedApps } = await loadProcessModulesWithStore({
    appPaths: { customapp2: 'C:/Tools/App2.exe' }
  })

  const result = await killLaunchedApps('ac')

  // The unchanged case must read exactly as it did before this issue.
  expect(result.strandedConsentPrompts).toBeUndefined()
})

// The game watcher follows Close Apps through this signal: a wait Launch armed
// ends, and a race does not start again what was just closed (#987).
test('Close Apps tells the game watcher, by game, and the tray for every game (#987)', async () => {
  const { killLaunchedApps } = await loadProcessModules()
  const signal = await import('../../src/main/processes/closeAppsSignal')
  const heard: (string | undefined)[] = []
  const stopListening = signal.onCloseAppsRequested((gameKey) => heard.push(gameKey))
  try {
    await killLaunchedApps('ac')
    await killLaunchedApps()

    expect(heard).toEqual(['ac', undefined])
    expect(signal.getCloseAppsEpoch('ac')).toBe(2)
    expect(signal.getCloseAppsEpoch('acc')).toBe(1)
  } finally {
    stopListening()
  }
})

// ---------------------------------------------------------------------------
// #659 graceful close. Every test here drives killLaunchedApps, the path both
// explicit Close Apps affordances (tray item and row button) go through.
// ---------------------------------------------------------------------------

// A polite request is a `/PID` taskkill WITHOUT `/F`: that posts WM_CLOSE
// instead of terminating. The force kill keeps its `/F`, so the two are told
// apart by the flag alone.
function gracefulRequests() {
  return execFileCalls.filter(
    (call) => call.command === 'taskkill' && call.args.includes('/PID') && !call.args.includes('/F')
  )
}

function forceKills() {
  return execFileCalls.filter(
    (call) => call.command === 'taskkill' && call.args.includes('/PID') && call.args.includes('/F')
  )
}

test('graceful close is off by default, so the close path is unchanged (#659)', async () => {
  markExistingPath('C:/Tools/App2.exe')
  processNames.add('app2.exe')
  registerProcess('C:/Tools/App2.exe', 'app2.exe', '4321')

  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', customapp2: true }]
      }
    },
    appPaths: { customapp2: 'C:/Tools/App2.exe' }
  })

  const result = await killLaunchedApps('ac')

  // Not merely "no delay": nothing is even asked. The default close stays the
  // single force kill it has always been.
  expect(gracefulRequests()).toHaveLength(0)
  expect(forceKills()).toHaveLength(1)
  expect(result.closedCount).toBe(1)
})

test('with the toggle on, a target is asked to close before anything is forced (#659)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/App2.exe')
    processNames.add('app2.exe')
    registerProcess('C:/Tools/App2.exe', 'app2.exe', '4321')

    const { killLaunchedApps } = await loadProcessModulesWithStore({
      gracefulCloseEnabled: true,
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', customapp2: true }]
        }
      },
      appPaths: { customapp2: 'C:/Tools/App2.exe' }
    })
    const { GRACEFUL_CLOSE_WINDOW_MS } = await import('../../src/main/processes/win32KillUtils')

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(GRACEFUL_CLOSE_WINDOW_MS)
    await killPromise

    // Asked by PID, not by image name: an `/IM` request would reach every
    // same-named process, including one the user started themselves.
    expect(gracefulRequests()).toEqual([
      expect.objectContaining({ command: 'taskkill', args: ['/PID', '4321', '/T'] })
    ])
    // And the ordering is the entire feature.
    const askedAt = execFileCalls.indexOf(gracefulRequests()[0])
    const forcedAt = execFileCalls.indexOf(forceKills()[0])
    expect(askedAt).toBeLessThan(forcedAt)
  } finally {
    vi.useRealTimers()
  }
})

test('an app that honours the request is reported closed, not failed (#659)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/App2.exe')
    processNames.add('app2.exe')
    registerProcess('C:/Tools/App2.exe', 'app2.exe', '4321')
    // This one saves its state and exits on its own.
    gracefulClosePids.add('4321')

    const { killLaunchedApps } = await loadProcessModulesWithStore({
      gracefulCloseEnabled: true,
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', customapp2: true }]
        }
      },
      appPaths: { customapp2: 'C:/Tools/App2.exe' }
    })
    const { GRACEFUL_CLOSE_WINDOW_MS } = await import('../../src/main/processes/win32KillUtils')

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(GRACEFUL_CLOSE_WINDOW_MS)
    const result = await killPromise

    // It left during the grace window, so the force kill finds nothing. That
    // has to read as "closed", never as a failure the user must act on.
    expect(result.success).toBe(true)
    expect(result.closedCount).toBe(1)
    expect(result.failures).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

test('an app that ignores the request is still force-killed (#659)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/App2.exe')
    processNames.add('app2.exe')
    registerProcess('C:/Tools/App2.exe', 'app2.exe', '4321')
    // Deliberately not in gracefulClosePids: a console app, or one that simply
    // ignores WM_CLOSE.

    const { killLaunchedApps } = await loadProcessModulesWithStore({
      gracefulCloseEnabled: true,
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', customapp2: true }]
        }
      },
      appPaths: { customapp2: 'C:/Tools/App2.exe' }
    })
    const { GRACEFUL_CLOSE_WINDOW_MS } = await import('../../src/main/processes/win32KillUtils')

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(GRACEFUL_CLOSE_WINDOW_MS)
    const result = await killPromise

    expect(forceKills()).toEqual([expect.objectContaining({ args: ['/PID', '4321', '/T', '/F'] })])
    expect(result.closedCount).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

test('the grace window is one shared wait, not one per app (#659)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/App2.exe')
    markExistingPath('C:/Tools/App3.exe')
    processNames.add('app2.exe')
    processNames.add('app3.exe')
    registerProcess('C:/Tools/App2.exe', 'app2.exe', '4321')
    registerProcess('C:/Tools/App3.exe', 'app3.exe', '5555')

    const { killLaunchedApps } = await loadProcessModulesWithStore({
      gracefulCloseEnabled: true,
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', customapp2: true, customapp3: true }]
        }
      },
      appPaths: { customapp2: 'C:/Tools/App2.exe', customapp3: 'C:/Tools/App3.exe' }
    })
    const { GRACEFUL_CLOSE_WINDOW_MS } = await import('../../src/main/processes/win32KillUtils')

    let settled = false
    const killPromise = killLaunchedApps('ac').then((value) => {
      settled = true
      return value
    })

    // Two apps, both ignoring the request. Advancing ONE window must be
    // enough: a per-app wait would need two, and the issue requires the total
    // to stay bounded however many apps ignore it.
    await vi.advanceTimersByTimeAsync(GRACEFUL_CLOSE_WINDOW_MS)
    await killPromise

    expect(settled).toBe(true)
    expect(gracefulRequests()).toHaveLength(2)
  } finally {
    vi.useRealTimers()
  }
})

test('nothing running means no grace window at all (#659)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/App2.exe')

    const { killLaunchedApps } = await loadProcessModulesWithStore({
      gracefulCloseEnabled: true,
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', customapp2: true }]
        }
      },
      appPaths: { customapp2: 'C:/Tools/App2.exe' }
    })

    let settled = false
    const killPromise = killLaunchedApps('ac').then((value) => {
      settled = true
      return value
    })

    // The assertion that matters is the clock NOT moving. Advancing by zero
    // only drains microtasks, so settling here proves the close returned
    // without entering the window at all. An earlier version used real timers
    // and would have passed just as happily while waiting the full three
    // seconds, pinning nothing (CodeRabbit on #823).
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(true)

    const result = await killPromise
    expect(gracefulRequests()).toHaveLength(0)
    expect(result.closedCount).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

// Codex P1 on #823. The graceful phase awaits a WMI lookup per path target,
// each bounded by WMI_LOOKUP_TIMEOUT_MS, so it can sit there for seconds. A
// tracked child that exits during that wait releases its PID, and Windows may
// hand the number to something else before the polite request goes out. Holding
// the ChildProcess handle instead of the raw number is what makes the exit
// visible; capturing `child.pid` up front cannot notice.
test('a child that exits while the lookup is in flight is dropped from the request (#659)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Perplexity.exe')
    markExistingPath('C:/Tools/App2.exe')
    processNames.add('perplexity.exe')
    processNames.add('app2.exe')
    registerProcess('C:/Tools/App2.exe', 'app2.exe', '5555')

    const { killLaunchedApps, runningProcesses } = await loadProcessModulesWithStore({
      gracefulCloseEnabled: true,
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', customapp2: true }]
        }
      },
      appPaths: { customapp2: 'C:/Tools/App2.exe' }
    })

    // A tracked child, alive at the moment the close starts.
    const trackedChild = { pid: 1234, exitCode: null as number | null, signalCode: null }
    runningProcesses.set(String.raw`c:\tools\perplexity.exe`, {
      process: trackedChild as never,
      path: 'C:/Tools/Perplexity.exe',
      name: 'Perplexity.exe',
      gameKey: 'ac',
      isGame: false
    })

    const { GRACEFUL_CLOSE_WINDOW_MS } = await import('../../src/main/processes/win32KillUtils')

    // Park the App2 path lookup, so the graceful phase is stuck awaiting it.
    let releaseLookup: () => void = () => {}
    wmiLookupBlocker = new Promise<void>((resolve) => {
      releaseLookup = resolve
    })

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)

    // The tracked child dies on its own while the lookup is still parked, which
    // releases PID 1234 for Windows to hand to somebody else.
    trackedChild.exitCode = 0
    releaseLookup()

    await vi.advanceTimersByTimeAsync(GRACEFUL_CLOSE_WINDOW_MS)
    await killPromise

    const askedPids = gracefulRequests().map((call) => call.args[call.args.indexOf('/PID') + 1])
    // The companion that is still running is asked; the released number is not.
    expect(askedPids).toContain('5555')
    expect(askedPids).not.toContain('1234')
  } finally {
    vi.useRealTimers()
  }
})

// The same Codex P1, for the half a handle cannot cover. A discovered PID is
// just a number, so the defence is not to hold it: collecting every lookup
// before asking anyone left the first answer sitting unused for as long as the
// slowest lookup took, up to WMI_LOOKUP_TIMEOUT_MS, and that companion could
// exit and hand its number to a stranger inside that gap.
test('a discovered PID is asked as soon as its own lookup answers (#659)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/App2.exe')
    markExistingPath('C:/Tools/App3.exe')
    processNames.add('app2.exe')
    processNames.add('app3.exe')
    registerProcess('C:/Tools/App2.exe', 'app2.exe', '4321')
    registerProcess('C:/Tools/App3.exe', 'app3.exe', '5555')

    const { killLaunchedApps } = await loadProcessModulesWithStore({
      gracefulCloseEnabled: true,
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', customapp2: true, customapp3: true }]
        }
      },
      appPaths: { customapp2: 'C:/Tools/App2.exe', customapp3: 'C:/Tools/App3.exe' }
    })
    const { GRACEFUL_CLOSE_WINDOW_MS } = await import('../../src/main/processes/win32KillUtils')

    // One-shot, so it parks whichever lookup goes out first and leaves the
    // other one answering at its normal speed.
    let releaseLookup: () => void = () => {}
    wmiLookupBlocker = new Promise<void>((resolve) => {
      releaseLookup = resolve
    })

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)

    // Exactly one: the target that already answered has been asked, while the
    // parked lookup has not delayed it. Batching every result first would make
    // this zero.
    expect(gracefulRequests()).toHaveLength(1)

    releaseLookup()
    await vi.advanceTimersByTimeAsync(GRACEFUL_CLOSE_WINDOW_MS)
    await killPromise

    const askedPids = gracefulRequests()
      .map((call) => call.args[call.args.indexOf('/PID') + 1])
      .sort()
    expect(askedPids).toEqual(['4321', '5555'])
  } finally {
    vi.useRealTimers()
  }
})

// The grace window is a window in which a well-behaved app is expected to exit,
// which is exactly when a PID stops being a safe thing to signal: Node releases
// the handle on exit and Windows may hand that number to something else, and
// `/T` would take that stranger's whole tree. Tested directly against
// win32KillUtils, which is the seam #773 extracted for precisely this.
test('a child that already exited is never signalled again (#659)', async () => {
  await loadProcessModules()
  const { killProcessTree } = await import('../../src/main/processes/win32KillUtils')

  const exitedChild = {
    pid: 4321,
    exitCode: 0,
    signalCode: null,
    kill: vi.fn()
  } as unknown as Parameters<typeof killProcessTree>[0]

  const result = await killProcessTree(exitedChild, 'C:/Tools/App2.exe', 'ac')

  // No taskkill at all, not even a failed one: the PID is never put on the wire.
  expect(execFileCalls.filter((call) => call.command === 'taskkill')).toHaveLength(0)
  // Reported exactly as taskkill would have reported finding nothing, so the
  // accounting downstream needs no special case.
  expect(result).toMatchObject({ success: true, notFound: true, processName: 'app2.exe' })
  expect(result.targetConfirmed).toBeUndefined()
})

test('a bare-name target is never asked politely, to keep the phase path-scoped (#659)', async () => {
  vi.useFakeTimers()
  try {
    // The garage61 companion agent is a hardcoded bare process name with no
    // configured path, so it can only be reached by `/IM`. Asking by name
    // would broaden the request to every same-named process, breaking the
    // guarantee the force-kill path already refuses to break.
    processNames.add('garage61 telemetry agent.exe')
    markExistingPath('C:/Tools/Garage61.exe')

    const { killLaunchedApps } = await loadProcessModulesWithStore({
      gracefulCloseEnabled: true,
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', garage61: true }]
        }
      },
      appPaths: { garage61: 'C:/Tools/Garage61.exe' }
    })
    const { GRACEFUL_CLOSE_WINDOW_MS } = await import('../../src/main/processes/win32KillUtils')

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(GRACEFUL_CLOSE_WINDOW_MS)
    await killPromise

    expect(gracefulRequests()).toHaveLength(0)
  } finally {
    vi.useRealTimers()
  }
})

// The scope decision, pinned. A profile switch already contains close-then-
// relaunch pairs (a slot-key move of the same exe, see ipc/launch.ts), so a
// grace window there is latency spent on an app that is about to be started
// again moments later. If someone later routes the switch through the graceful
// phase, this is the test that should stop them and send them to #659 first.
test('a profile switch never runs the graceful phase, toggle or not (#659)', async () => {
  markExistingPath('C:/Tools/App2.exe')
  processNames.add('app2.exe')
  registerProcess('C:/Tools/App2.exe', 'app2.exe', '4321')

  const { killProfileApps } = await loadProcessModulesWithStore({
    gracefulCloseEnabled: true,
    appPaths: { customapp2: 'C:/Tools/App2.exe' }
  })

  const result = await killProfileApps('ac', killEntries('C:/Tools/App2.exe'))

  expect(gracefulRequests()).toHaveLength(0)
  expect(result.closedCount).toBe(1)
})

// The other kill entry point, and the one a profile switch actually goes
// through. It carries the same drain + attach prologue as killLaunchedApps, so
// without this every #809 test would prove the feature on the path the user
// reaches by clicking Close Apps and none of it on the path they reach by
// switching profile.
test('a profile switch that cancels a pending handoff explains the stranded prompt (#809)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App2.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/App2.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/Admin Tool.exe'])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // The elevated app is among the paths this kill is stopping, which is what
    // brings its handoff into scope (#782). It is not running, and that is the
    // point: a pending handoff never is.
    const result = await killProfileApps(
      'ac',
      killEntries('C:/Tools/Admin Tool.exe', 'C:/Tools/App2.exe')
    )
    await vi.advanceTimersByTimeAsync(0)

    expect(elevatedHostKills).toHaveLength(1)
    expect(result.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// The kill-side mirror of the over-cancel #782 removes from the save side. Two
// slots on one exe (#357): the switch stops the LEAVING slot, whose instance is
// running, while the RETAINED slot has an unanswered prompt. Matching the
// handoff registry by path cannot tell them apart, so it kills the prompt for
// the app that is staying, and approving it then starts nothing (Codex P2 on
// #842). Both directions are asserted here because a predicate that cancels
// nothing at all would satisfy the first half on its own.
test('a kill stops a shared exe without cancelling the retained slot prompt (#842)', async () => {
  vi.useFakeTimers()
  try {
    const shared = 'C:/Tools/Shared Utility.exe'
    markExistingPath(shared)
    spawnErrors.set(shared, makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: shared, customapp2: shared }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    // The prompt belongs to customapp1, the slot the incoming profile keeps.
    const launchPromise = launchProfileApps(sender, 'ac', [{ key: 'customapp1', path: shared }])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // Stopping customapp2, the slot that is leaving. Same executable.
    const leaving = await killProfileApps('ac', [{ key: 'customapp2', path: shared }])
    await vi.advanceTimersByTimeAsync(0)

    expect(elevatedHostKills).toHaveLength(0)
    expect(leaving.strandedConsentPrompts).toBeUndefined()

    // ...and the prompt is still cancellable by the slot that actually owns it,
    // so the predicate discriminates rather than simply never matching.
    const retained = await killProfileApps('ac', [{ key: 'customapp1', path: shared }])
    await vi.advanceTimersByTimeAsync(0)

    expect(elevatedHostKills).toHaveLength(1)
    expect(retained.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// Pins that the registration itself records the slot. Everything else about slot
// scoping is asserted against synthetic registry entries, so dropping `appKey`
// at the one place it is written left all of it green (CodeRabbit on #782).
test('a pending handoff records which slot it belongs to (#782)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, cancelPendingElevatedHandoffs } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'C:/Tools/Admin Tool.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/Admin Tool.exe'])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // A predicate that only the right slot satisfies. If the key were not
    // recorded this matches nothing and no host is killed.
    cancelPendingElevatedHandoffs('ac', (handoff) => handoff.appKey === 'customapp1')
    await vi.advanceTimersByTimeAsync(0)

    expect(elevatedHostKills).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

// The other half of #782, and the half nothing had ever asserted. The scope used
// to be the whole game, so ANY switch that stopped ANYTHING took every pending
// handoff with it, including one for an app the incoming profile also enables.
// The user loses a permission prompt they were about to approve, and it is
// counted against them as a stranded prompt on top.
test('a kill does not cancel a handoff for an app it is not stopping (#782)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App2.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/App2.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/Admin Tool.exe'])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // Same game, and deliberately NOT the elevated app's path.
    const result = await killProfileApps('ac', killEntries('C:/Tools/App2.exe'))
    await vi.advanceTimersByTimeAsync(0)

    expect(elevatedHostKills).toHaveLength(0)
    // Nothing was stranded, because nothing was killed. Reporting a prompt here
    // would tell the user to dismiss a dialog that is still doing its job.
    expect(result.strandedConsentPrompts).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

test('an ordinary profile switch with no pending handoff says nothing about a prompt (#809)', async () => {
  markExistingPath('C:/Tools/App2.exe')
  processNames.add('app2.exe')
  registerProcess('C:/Tools/App2.exe', 'app2.exe', '4321')

  const { killProfileApps } = await loadProcessModulesWithStore({
    appPaths: { customapp2: 'C:/Tools/App2.exe' }
  })

  const result = await killProfileApps('ac', killEntries('C:/Tools/App2.exe'))

  expect(result.strandedConsentPrompts).toBeUndefined()
})

// Codex P2 on PR #779. A denial arriving while the loop is still running was
// only subtracted from the counts, so the sequence still returned success:true
// with "All profile applications launched." and no failedCount.
test('a UAC denial after the grace window is reported as a failure (#675)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App3.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    // Keeps the loop alive after the grace timer, so the denial lands before the
    // summary is computed.
    storeData.launchDelayMs = 5000

    const { launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', customapp3: 'C:/Tools/App3.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'admin', path: 'C:/Tools/Admin Tool.exe' },
      { key: 'customapp3', path: 'C:/Tools/App3.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)

    // The user finally answers "No", while the loop is in its inter-app delay.
    heldElevatedCallbacks[0](makeAccessDeniedError())
    await vi.advanceTimersByTimeAsync(5000)

    const result = await launchPromise

    expect(result.success).toBe(false)
    expect(result.failedCount).toBe(1)
    expect(result.error).toContain('Admin Tool.exe')
    // It is not standing as an elevated app either.
    expect(result.elevatedCount).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

// #877: the maintainer's comment on this issue measured a real execFile
// failure whose `error.message` embedded the whole command line (the base64
// -EncodedCommand blob, which decodes to the user's own appArgs) plus
// PowerShell's CLIXML stderr serialisation, none of that may ever reach the
// user-facing sentence, regardless of what the underlying error says. The
// elevated path also never claims a declined UAC prompt (#953: error.code is
// 1 for every elevated failure, so there is nothing to distinguish it by).
test('an elevated launch failure never leaks the EncodedCommand payload, CLIXML, or appArgs (#877)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App3.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    // A second, ordinary app plus a non-zero inter-app delay, same as the
    // "#675" denial test above: with only one app and no delay the sequence
    // finishes (summary computed with the handoff still 'unknown') the
    // instant the grace timer fires, before the late callback below has a
    // chance to land.
    storeData.launchDelayMs = 5000

    const { launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', customapp3: 'C:/Tools/App3.exe' },
      appArgs: { admin: '--api-key=SUPER_SECRET_TOKEN_12345' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'admin', path: 'C:/Tools/Admin Tool.exe' },
      { key: 'customapp3', path: 'C:/Tools/App3.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)

    const elevatedCall = execFileCalls.find((call) => call.command === 'powershell.exe')
    const encodedCommand = elevatedCall!.args[3] as string
    const leakyError = Object.assign(
      new Error(
        `Command failed: powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encodedCommand}\n` +
          '#< CLIXML\n' +
          '<Objs xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">' +
          'System.InvalidOperationException</S></Objs>'
      ),
      { code: 1 }
    )
    heldElevatedCallbacks[0](leakyError)
    // Let the inter-app delay elapse so customapp3 launches and the sequence
    // ends, same as the "#675" denial test above.
    await vi.advanceTimersByTimeAsync(5000)

    const result = await launchPromise

    expect(result.success).toBe(false)
    // Still names the app (from the aggregate "Failed to launch X:" prefix) and
    // stays a short, generic sentence with a pointer to the log instead of the
    // raw detail.
    expect(result.error).toBe(
      'Failed to launch Admin Tool.exe: it needs administrator permission, and Windows did not start it. The log has details: Settings, About, Open logs folder.'
    )
    expect(result.error).not.toContain('EncodedCommand')
    expect(result.error).not.toContain(encodedCommand)
    expect(result.error).not.toContain('SUPER_SECRET_TOKEN_12345')
    expect(result.error).not.toContain('CLIXML')
    expect(result.error).not.toContain('InvalidOperationException')
    // No long base64-ish run either, in case a future message shape embeds the
    // payload without the literal word "EncodedCommand" next to it.
    expect(result.error).not.toMatch(/[A-Za-z0-9+/]{40,}={0,2}/)
  } finally {
    vi.useRealTimers()
  }
})

// #877: the direct exit at spawn.ts (the handoff's own callback resolving
// BEFORE the grace timer fires, no `recordLateElevatedOutcome` involved) is a
// different code path from the timed-out one above, and the commonest real
// trigger: the maintainer declined the osk.exe UAC prompt well inside the 10s
// window on the 2026-09-08 #877 comment. Fires the leaky error before
// ELEVATED_HANDOFF_MAX_WAIT_MS elapses, so the grace timer never fires and
// `timedOut` stays false, exercising the direct `resolve({ status: 'failed',
// ... })` branch instead of the late-outcome one.
test('an elevated failure inside the grace window never leaks the payload either (#877)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      appArgs: { admin: '--api-key=SUPER_SECRET_TOKEN_12345' }
    })

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'admin', path: 'C:/Tools/Admin Tool.exe' }
    ])
    // Well inside ELEVATED_HANDOFF_MAX_WAIT_MS (10000 ms): the grace timer
    // never fires, so this exercises the direct resolve(), not
    // recordLateElevatedOutcome.
    await vi.advanceTimersByTimeAsync(100)

    const elevatedCall = execFileCalls.find((call) => call.command === 'powershell.exe')
    const encodedCommand = elevatedCall!.args[3] as string
    const leakyError = Object.assign(
      new Error(
        `Command failed: powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encodedCommand}\n` +
          '#< CLIXML'
      ),
      { code: 1 }
    )
    heldElevatedCallbacks[0](leakyError)
    await vi.advanceTimersByTimeAsync(0)

    const result = await launchPromise

    expect(result.success).toBe(false)
    expect(result.error).toBe(
      'Failed to launch Admin Tool.exe: it needs administrator permission, and Windows did not start it. The log has details: Settings, About, Open logs folder.'
    )
    expect(result.error).not.toContain('EncodedCommand')
    expect(result.error).not.toContain(encodedCommand)
    expect(result.error).not.toContain('SUPER_SECRET_TOKEN_12345')
    expect(result.error).not.toContain('CLIXML')

    // The raw detail (exe path and error code) still reaches the on-disk log,
    // same redaction rule as the timed-out path: the code, never the message.
    const launchLogLines = appErrorLogFsMock.appendFileSync.mock.calls.map((call) =>
      String(call[1])
    )
    const elevatedLogLine = launchLogLines.find(
      (line) => line.includes('Admin Tool.exe') && line.includes('as administrator')
    )
    expect(elevatedLogLine).toBeDefined()
    expect(elevatedLogLine).toContain('(1)')
    expect(elevatedLogLine).not.toContain('EncodedCommand')
    expect(elevatedLogLine).not.toContain(encodedCommand)
    expect(elevatedLogLine).not.toContain('SUPER_SECRET_TOKEN_12345')
  } finally {
    vi.useRealTimers()
  }
})

// #877: the user-facing sentence must never be the raw error (no base64, no
// CLIXML, no appArgs value, no "EncodedCommand"), whatever reason it classifies
// to, here an uncoded Error (no `.code`) classifies to 'unknown', the generic
// fallback sentence.
test('launchProfileApps reports synchronous spawn failures without tracking the failed process', async () => {
  const { launchProfileApps, runningProcesses } = await loadProcessModules()

  markExistingPath('C:/Tools/Broken.exe')
  vi.mocked(await import('child_process')).spawn.mockImplementationOnce(() => {
    throw new Error('spawn exploded')
  })

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Broken.exe'])).resolves.toMatchObject({
    success: false,
    error:
      'Failed to launch Broken.exe: Windows could not start it. The log has details: Settings, About, Open logs folder.',
    launchedCount: 0,
    failedCount: 1
  })
  expect(runningProcesses.has('c:\\tools\\broken.exe')).toBe(false)
})

// #877 constraint: Notify.tsx already prefixes "<app> failed to launch:" for
// this IPC channel, so the payload's `error` must be the bare sentence with no
// app name and no raw detail (not the raw `lost after spawn` message). The
// raw detail is still expected on disk (#638): this is the one place among
// the four producers that already pinned it before this PR.
test('launchProfileApps emits late launch errors to the renderer after initial spawn success', async () => {
  const lateError = new Error('lost after spawn') as NodeJS.ErrnoException
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn()
  }

  markExistingPath('C:/Tools/LateError.exe')
  const { launchProfileApps } = await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/LateError.exe'])
  childHandlers.get('spawn')?.()
  await expect(launchPromise).resolves.toMatchObject({ success: true, launchedCount: 1 })

  childHandlers.get('error')?.(lateError)

  expect(sender.send).toHaveBeenCalledWith('app-launch-error', {
    app: 'C:/Tools/LateError.exe',
    error: 'Windows could not start it. The log has details: Settings, About, Open logs folder.'
  })
  const launchLogLines = appErrorLogFsMock.appendFileSync.mock.calls.map((call) => String(call[1]))
  expect(launchLogLines.some((line) => line.includes('lost after spawn'))).toBe(true)
})

// #877: a late error is classified from `.code` alone, never `.message`, so
// even a message shaped like the elevated path's leaky one (base64,
// "EncodedCommand", CLIXML, a secret appArg) must not reach the renderer
// through this channel either, however unlikely that exact shape is on a
// plain (non-elevated) child.
test('a late launch error never forwards base64, EncodedCommand text or CLIXML to the renderer (#877)', async () => {
  const lateError = Object.assign(
    new Error(
      'spawn failed: -EncodedCommand JABwAGEAeQBsAG9hAGQA0gBmAGkAbABlAFAAYQB0AGgA --api-key=SUPER_SECRET_TOKEN_12345 #< CLIXML'
    ),
    { code: 'EWHATEVER' } as NodeJS.ErrnoException
  )
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn()
  }

  markExistingPath('C:/Tools/LateError.exe')
  const { launchProfileApps } = await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/LateError.exe'])
  childHandlers.get('spawn')?.()
  await expect(launchPromise).resolves.toMatchObject({ success: true, launchedCount: 1 })

  childHandlers.get('error')?.(lateError)

  expect(sender.send).toHaveBeenCalledWith('app-launch-error', {
    app: 'C:/Tools/LateError.exe',
    error: 'Windows could not start it. The log has details: Settings, About, Open logs folder.'
  })
  const [, payload] = sender.send.mock.calls.find(([channel]) => channel === 'app-launch-error')!
  expect(payload.error).not.toContain('EncodedCommand')
  expect(payload.error).not.toContain('SUPER_SECRET_TOKEN_12345')
  expect(payload.error).not.toContain('CLIXML')

  // The raw message (the only place this detail now survives) still reaches
  // the on-disk log, same redaction rule as every other exit: the log gets
  // the detail, the toast/IPC gets the classified sentence.
  const launchLogLines = appErrorLogFsMock.appendFileSync.mock.calls.map((call) => String(call[1]))
  expect(
    launchLogLines.some((line) => line.includes('LateError.exe') && line.includes('EncodedCommand'))
  ).toBe(true)
})

test('killLaunchedApps returns a no-op kill result when no companion apps are running', async () => {
  const { killLaunchedApps } = await loadProcessModules()

  await expect(killLaunchedApps('ac')).resolves.toEqual({
    success: true,
    message: 'No running companion apps to close.',
    closedCount: 0,
    failedCount: 0,
    failures: []
  })
})

test('killLaunchedApps explains no-op closes when only wrapper mismatch warnings remain', async () => {
  const { killLaunchedApps, processNameMismatchWarnings } = await loadProcessModules()

  processNameMismatchWarnings.set('c:/tools/cheat engine.exe', {
    path: 'C:/Tools/Cheat Engine.exe',
    name: 'Cheat Engine.exe',
    gameKey: 'ac',
    isGame: false,
    warning:
      'Cheat Engine.exe exited shortly after launch. If it starts another process with a different name, add that executable under tracked processes to prevent duplicate launches.'
  })

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    message: expect.stringContaining('different process name'),
    closedCount: 0,
    failedCount: 0,
    failures: []
  })
})

test('killLaunchedApps keeps generic no-op message for unrelated game wrapper warnings', async () => {
  const { killLaunchedApps, processNameMismatchWarnings } = await loadProcessModules()

  processNameMismatchWarnings.set('c:/tools/cheat engine.exe', {
    path: 'C:/Tools/Cheat Engine.exe',
    name: 'Cheat Engine.exe',
    gameKey: 'ac',
    isGame: false,
    warning:
      'Cheat Engine.exe exited shortly after launch. If it starts another process with a different name, add that executable under tracked processes to prevent duplicate launches.'
  })

  await expect(killLaunchedApps('iracing')).resolves.toEqual({
    success: true,
    message: 'No running companion apps to close.',
    closedCount: 0,
    failedCount: 0,
    failures: []
  })
})

// The closable set drives the secondary Close Apps control (#673), so it must
// mirror killLaunchedApps' own target selection: offering the action when a
// click would close nothing is the defect, and so is hiding it when it would.
// Asserted through the real tick, which is where the path resolution these
// answers depend on is actually assembled.
test('the closable set is false when nothing is running', async () => {
  const { collectRunningAppsSnapshot } = await loadProcessModules()
  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
})

test('the closable set is true for a running non-game companion', async () => {
  const { collectRunningAppsSnapshot, runningProcesses } = await loadProcessModules()
  runningProcesses.set('c:\\tools\\simhub.exe', {
    process: { pid: 1234 } as never,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    isGame: false
  })
  processNames.add('simhub.exe')

  // The set is per-profile and drives a per-row control, so a companion
  // attributed to the wrong game key would still satisfy a size check while
  // putting the button on the wrong row.
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])
})

// Seen live on #853: launching one game put a close control on three untouched
// rows, because every profile that merely CONFIGURES the same companion claimed
// the one running instance. A companion we launched belongs to the profile we
// launched it for, and those other clicks would have closed the running game's
// own companion.
test('a launched companion is not claimed by the profiles that only configure it (#853)', async () => {
  const { collectRunningAppsSnapshot, runningProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
      iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  runningProcesses.set('c:\\tools\\simhub.exe', {
    process: { pid: 1234 } as never,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    isGame: false
  })
  processNames.add('simhub.exe')

  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])
})

// The case a real config produced (#853): the companion was ALREADY RUNNING
// when the launch reached it, so nothing spawned it and there is no child
// handle to own it by — and every other profile that merely configures it lit
// up a close control for an app it had not touched. The launch claims it too.
test('a companion already running at launch is claimed by the launching profile (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
      iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    launchedCount: 0,
    skippedCount: 1
  })

  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])
})

// The one that made the whole mechanism inert, caught only by logging the live
// decision on a real machine (#853): a claim is made when the launch decides the
// app is this profile's, which is BEFORE the app is up. Companions start one at
// a time, and an elevated one waits on a consent prompt. The scan ticks in
// between, and pruning a claim on the first "not running" deleted it seconds
// after it was made. The measured result was a claim map that was empty on
// every single tick while the leak it exists to stop happened anyway.
test('a claim survives the ticks before its app is up, and ends when it goes (#853)', async () => {
  const { collectRunningAppsSnapshot, adoptedCompanionOwners } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
      iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  const { normalizePathForComparison } = await import('../../src/main/utils')

  markExistingPath('C:/Tools/SimHub.exe')
  adoptedCompanionOwners.set(normalizePathForComparison('C:/Tools/SimHub.exe'), {
    path: 'C:/Tools/SimHub.exe',
    gameKey: 'ac',
    seenRunning: false
  })

  // The app has not started yet: it is behind a consent prompt, or simply later
  // in a sequential launch. The poll ticks anyway, and this is where every
  // claim used to be deleted seconds after it was made.
  await collectRunningAppsSnapshot()
  await collectRunningAppsSnapshot()
  expect(adoptedCompanionOwners.size).toBe(1)

  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])

  // Seen once, so from here its exit is real and ends the claim rather than
  // meaning "not yet".
  processRegistry.delete(normalizeRegistryKey('C:/Tools/SimHub.exe'))
  processNames.delete('simhub.exe')
  await collectRunningAppsSnapshot()
  expect(adoptedCompanionOwners.size).toBe(0)
})

// Codex on #853. A pending claim never expires, by design, so "pending" must
// only ever mean "we have not looked yet". A companion the launch found ALREADY
// RUNNING was observed by the launch itself, and recording that as pending made
// the claim unprunable if the app exited before the next successful scan: a
// hand-started copy would then be attributed to a stale owner and the other
// profiles would lose their control over it.
test('a companion the launch already saw running is claimed as observed (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot, adoptedCompanionOwners } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
        iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { simhub: 'C:/Tools/SimHub.exe' }
    })

  markExistingPath('C:/Tools/SimHub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    skippedCount: 1
  })
  expect(adoptedCompanionOwners.get('c:\\tools\\simhub.exe')?.seenRunning).toBe(true)

  // It exits before any tick ever confirms it. The claim must go with it.
  processRegistry.delete(normalizeRegistryKey('C:/Tools/SimHub.exe'))
  processNames.delete('simhub.exe')

  await collectRunningAppsSnapshot()
  expect(adoptedCompanionOwners.size).toBe(0)
})

// CodeRabbit on #1137: an app this session started through a consent prompt is
// the switch's sign that it may run as administrator (#879). A later Launch that
// finds it already running re-claims it, and must keep that evidence, since no
// new handoff will restore it.
test('a re-claim of an app still running keeps the evidence it started elevated (#879)', async () => {
  const { launchProfileApps, adoptedCompanionOwners } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  markExistingPath('C:/Tools/SimHub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')
  adoptedCompanionOwners.set('c:\\tools\\simhub.exe', {
    path: 'C:/Tools/SimHub.exe',
    gameKey: 'ac',
    seenRunning: true,
    startConfirmed: true
  })

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])

  expect(adoptedCompanionOwners.get('c:\\tools\\simhub.exe')?.startConfirmed).toBe(true)
})

// Codex on #853, the other half of the same record: the claim is asked about by
// PATH, and the tick keys its answers by the path as configured. A path re-saved
// in a different case or slash style would go unanswered, and an unanswered path
// reads as running, so the claim would outlive its process forever.
test('a claim survives the path being re-saved in another spelling (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot, adoptedCompanionOwners } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { simhub: 'C:/Tools/SimHub.exe' }
    })

  markExistingPath('C:/Tools/SimHub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')
  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])

  // Same file, spelled the other way, which is what a re-save can produce.
  storeData.appPaths = { simhub: 'C:\\Tools\\SimHub.exe' }
  markExistingPath('C:\\Tools\\SimHub.exe')
  registerProcess('C:\\Tools\\SimHub.exe', 'simhub.exe', '1234')

  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])

  processRegistry.clear()
  processNames.delete('simhub.exe')
  await collectRunningAppsSnapshot()
  expect(adoptedCompanionOwners.size).toBe(0)
})

// CodeRabbit on #853, the last way a launch can end without starting anything.
// When the grace window expires the promise says `elevated` on spec (#675), so
// the sequence's own withdrawal pass keeps the claim. If the user then DENIES
// the prompt, the truth arrives long after that pass has run, and a pending
// claim never expires, so it would sit there attributing a later hand-started
// copy to this game.
test('a claim goes when the UAC prompt is denied after the grace window (#853)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, adoptedCompanionOwners } = await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/Admin Tool.exe'])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // Still claimed: the prompt is unanswered, which is exactly the state a
    // pending claim is for.
    expect(adoptedCompanionOwners.size).toBe(1)

    const heldCallback = heldElevatedCallback
    expect(heldCallback).not.toBeNull()
    heldCallback?.(makeAccessDeniedError())
    await vi.advanceTimersByTimeAsync(0)

    expect(adoptedCompanionOwners.size).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

// Codex on #853, the third route to the same invariant: a child that emitted
// `spawn` was positively observed, so its claim is not pending. Left pending it
// was unprunable, and an app that exited before the first successful scan left
// a claim that outlived it, ready to attribute a later hand-started copy to
// this profile and take the control from the ones that share it.
test('a spawned companion that exits before the first scan takes its claim (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot, adoptedCompanionOwners } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
        iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { simhub: 'C:/Tools/SimHub.exe' }
    })

  markExistingPath('C:/Tools/SimHub.exe')
  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
  expect(adoptedCompanionOwners.get('c:\\tools\\simhub.exe')?.seenRunning).toBe(true)

  // It dies immediately, before any tick ever polls for it.
  processRegistry.clear()
  processNames.clear()
  await collectRunningAppsSnapshot()
  expect(adoptedCompanionOwners.size).toBe(0)

  // A copy someone starts by hand later belongs to nobody, so both profiles
  // that configure it keep their control.
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '9999')
  processNames.add('simhub.exe')
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys).sort()).toEqual([
    'ac',
    'iracing'
  ])
})

// The hazard #779 already paid for, reached one rung along by the withdrawal
// added for #853. A host left alive by an earlier timed-out handoff keeps
// waiting on its prompt and can settle DURING a later sequence. If that later
// sequence set out to start the same exe itself, a stale denial must not
// delete the claim the newer start depends on.
//
// The newer start goes through another slot (#357), because the same slot is
// now left to the prompt still open (#873), and it comes second, so the denial
// lands in the delay before it: no second prompt exists yet, and only the
// claim's own record of which run started the path protects it.
test('a stale denial from an abandoned run does not withdraw the current claim (#853)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App2.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    storeData.launchDelayMs = 5000

    const { launchProfileApps, runningProcesses, adoptedCompanionOwners } =
      await loadProcessModulesWithStore({
        profiles: {
          ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
        },
        appPaths: {
          admin: 'C:/Tools/Admin Tool.exe',
          customapp2: 'C:/Tools/App2.exe',
          customapp3: 'C:/Tools/Admin Tool.exe'
        }
      })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    // Run 1: the prompt goes unanswered, the grace timer fires, the sequence
    // ends with the PowerShell host still alive and still waiting.
    const firstPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Tools/App2.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS + 5000)
    await firstPromise
    const firstRunCallback = heldElevatedCallback
    expect(firstRunCallback).not.toBeNull()

    // Clear the cooldown, and forget what run 1 started so run 2 does not skip
    // everything as already running.
    await vi.advanceTimersByTimeAsync(11000)
    processNames.clear()
    runningProcesses.clear()

    const secondPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp2', path: 'C:/Tools/App2.exe' },
      { key: 'customapp3', path: 'C:/Tools/Admin Tool.exe' }
    ])
    // Inside the delay after App2: run 2 has not reached the admin tool yet.
    await vi.advanceTimersByTimeAsync(100)
    expect(adoptedCompanionOwners.has('c:\\tools\\admin tool.exe')).toBe(true)

    // Run 1's abandoned prompt is finally DENIED, mid-run-2.
    firstRunCallback?.(makeAccessDeniedError())
    await vi.advanceTimersByTimeAsync(0)

    expect(adoptedCompanionOwners.has('c:\\tools\\admin tool.exe')).toBe(true)

    await vi.advanceTimersByTimeAsync(5000 + ELEVATED_HANDOFF_MAX_WAIT_MS)
    await secondPromise
  } finally {
    vi.useRealTimers()
  }
})

// The other side of the same rule (#873, CodeRabbit on #1128). A later launch
// that found the slot still behind run 1's prompt started nothing of its own
// and claimed the app on that prompt's word. When the prompt is denied, its
// outcome is the only thing that can ever retire the claim, which otherwise
// never expires and would attribute a copy the user starts by hand to this
// game.
test('a denied prompt a later launch was waiting on takes the claim with it (#873)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, adoptedCompanionOwners } = await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')
    const admin = { key: 'admin', path: 'C:/Tools/Admin Tool.exe' }

    const firstPromise = launchProfileApps(sender, 'ac', [admin])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await firstPromise
    await vi.advanceTimersByTimeAsync(11000)
    processNames.clear()

    await expect(launchProfileApps(sender, 'ac', [admin])).resolves.toMatchObject({
      launchedCount: 0
    })
    expect(heldElevatedCallbacks).toHaveLength(1)
    expect(adoptedCompanionOwners.has('c:\\tools\\admin tool.exe')).toBe(true)

    heldElevatedCallbacks[0](makeAccessDeniedError())
    await vi.advanceTimersByTimeAsync(0)

    expect(adoptedCompanionOwners.has('c:\\tools\\admin tool.exe')).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

// Two slots on one exe raise two prompts (#357), and the user answers them as
// they come: Yes to one, No to the other. The No must not withdraw the claim
// on the app the Yes just started, even before the poll has seen it. Reached
// through a relaunch that left both slots to their prompts (#873), where the
// run-id gate used to hold the claim by accident; without the relaunch the
// same order deleted it before #873 as well.
test.each([
  ['after a relaunch left both slots to their prompts', true],
  ['in the launch that raised them', false]
])(
  'a Yes to one sibling prompt keeps the claim through a No to the other, %s (#873)',
  async (_label, relaunch) => {
    vi.useFakeTimers()
    try {
      markExistingPath('C:/Tools/Admin Tool.exe')
      spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
      elevatedLaunchHangs = true
      storeData.launchDelayMs = 0

      const { launchProfileApps, adoptedCompanionOwners } = await loadProcessModulesWithStore({
        profiles: {
          ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
        },
        appPaths: {
          customapp1: 'C:/Tools/Admin Tool.exe',
          customapp2: 'C:/Tools/Admin Tool.exe'
        }
      })
      const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')
      const slots = [
        { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' },
        { key: 'customapp2', path: 'C:/Tools/Admin Tool.exe' }
      ]

      const firstPromise = launchProfileApps(sender, 'ac', slots)
      await vi.advanceTimersByTimeAsync(2 * ELEVATED_HANDOFF_MAX_WAIT_MS + 100)
      await firstPromise
      expect(heldElevatedCallbacks).toHaveLength(2)

      if (relaunch) {
        await vi.advanceTimersByTimeAsync(11000)
        processNames.clear()
        await expect(launchProfileApps(sender, 'ac', slots)).resolves.toMatchObject({
          launchedCount: 0
        })
        expect(heldElevatedCallbacks).toHaveLength(2)
      }

      heldElevatedCallbacks[0](null)
      await vi.advanceTimersByTimeAsync(0)
      heldElevatedCallbacks[1](makeAccessDeniedError())
      await vi.advanceTimersByTimeAsync(0)

      expect(adoptedCompanionOwners.has('c:\\tools\\admin tool.exe')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  }
)

// A DELIBERATE overlap, and the one place this mechanism does not narrow.
// CodeRabbit on #853 asked for the opposite: refuse the second claim, because
// the first profile still holds the handle and two rows offering a close means
// one game can close the other's companion. That is right about two games
// running at once, which does not happen: sims are too heavy to run in pairs.
//
// It is wrong about the sequence people do perform. Finish one sim, close the
// game, leave the companions up, start another. The first profile still holds
// the handle, so refusing the claim leaves the control on the row of the game
// that is OVER and gives none to the game now being played. Two controls beat
// zero on the row the user is looking at.
test('both profiles can close a companion each of them handled (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
      iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  vi.useFakeTimers()
  try {
    await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
    registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
    processNames.add('simhub.exe')

    // Past the post-launch cooldown, or the second launch is refused outright
    // and the test would pass without ever exercising the claim.
    await vi.advanceTimersByTimeAsync(11000)

    // iRacing's launch finds it already up and skips it. Asserted rather than
    // assumed: a refused launch writes no claim, and the test would then pass
    // for the wrong reason.
    await expect(
      launchProfileApps(sender, 'iracing', ['C:/Tools/SimHub.exe'])
    ).resolves.toMatchObject({ success: true, launchedCount: 0, skippedCount: 1 })
  } finally {
    vi.useRealTimers()
  }

  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys).sort()).toEqual([
    'ac',
    'iracing'
  ])
})

// The inverse failure the claim can cause, found by an adversarial review pass
// on #853: a claim is made for everything the launch INTENDS to handle, so an
// app that then fails to start would still attach this profile to whatever is
// running at that path. The other profiles that legitimately share it would
// lose their control over somebody else's copy.
test('a launch does not keep a claim on an app it failed to start (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot, adoptedCompanionOwners } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
        iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { simhub: 'C:/Tools/SimHub.exe' }
    })

  markExistingPath('C:/Tools/SimHub.exe')
  spawnErrors.set('C:/Tools/SimHub.exe', Object.assign(new Error('boom'), { code: 'ENOENT' }))

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
  expect(adoptedCompanionOwners.size).toBe(0)

  // Somebody else's copy is running at that path. Both profiles configure it
  // and neither started it, so both keep the control.
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '9999')
  processNames.add('simhub.exe')

  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys).sort()).toEqual([
    'ac',
    'iracing'
  ])
})

// The case that survived the first fix (#853): the app WAS launched by us, but
// elevated, so it runs under a PowerShell host we hold no handle to and
// `runningProcesses` never records it. It is the same app the launch warns it
// "cannot close from here", and it was lighting a close control on every other
// profile that configures it.
test('an elevated companion still belongs to the profile that launched it (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot, runningProcesses } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
        iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { simhub: 'C:/Tools/SimHub.exe' }
    })

  markExistingPath('C:/Tools/SimHub.exe')
  // EACCES on the direct spawn is what sends a launch down the elevated
  // handoff, which is where the handle is lost.
  spawnErrors.set('C:/Tools/SimHub.exe', makeAccessDeniedError())

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])

  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')

  expect(runningProcesses.size).toBe(0)
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])
})

// The window the fix above still lost on a real machine (#853): the claim is
// written before the launch loop starts, so between the write and the app
// actually appearing there is a stretch where nothing is running at that path —
// the whole time an unanswered UAC prompt sits on screen. A scan tick lands in
// it (the poll is FAST during a launch, and every sibling's spawn publishes one
// of its own), the liveness prune reads the path as not-running and deletes the
// claim, and the elevated app has no handle to re-establish ownership from. It
// then comes up unowned and every OTHER profile that merely configures it lights
// a close control.
test('an elevated companion keeps its claim while the consent prompt is open (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot, runningProcesses } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
        iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { simhub: 'C:/Tools/SimHub.exe' }
    })

  markExistingPath('C:/Tools/SimHub.exe')
  spawnErrors.set('C:/Tools/SimHub.exe', makeAccessDeniedError())

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])

  // The consent prompt is still on screen: the direct spawn failed, so nothing
  // is running at that path yet. (The spawn mock marks every attempted exe as
  // running regardless of whether it errored, which is precisely why the test
  // above never enters this window.)
  processNames.delete('simhub.exe')
  expect(runningProcesses.size).toBe(0)

  // The tick that the launch itself fires, and that the 2s poll fires anyway.
  // Nothing is closable yet — the point is what it does to the claim.
  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)

  // The user approves, and the elevated app comes up under a host we hold no
  // handle to.
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')

  expect(runningProcesses.size).toBe(0)
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])
})

// The claim has to end when the app does (#853, found on a real machine: close
// the apps, close the game, and the control came BACK on the launching row with
// nothing left running). An unresolved path reads as running by design, so a
// claim the tick is never asked about is a claim that never expires.
test('a claimed companion stops being closable once it exits (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])

  processRegistry.delete(normalizeRegistryKey('C:/Tools/SimHub.exe'))
  processNames.delete('simhub.exe')

  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
})

// And it has to end when the app leaves the PROFILE too, which is the one case
// the claim is not covered by the store-derived candidate list: nothing else
// asks about a path the profile no longer configures, and an unasked path reads
// as running (#853).
test('a claimed companion stops being closable once the profile drops it (#853)', async () => {
  const { launchProfileApps, collectRunningAppsSnapshot } = await loadProcessModulesWithStore({
    appPaths: { simhub: 'C:/Tools/SimHub.exe' },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', utilities: [{ id: 'simhub', enabled: true }] }]
      }
    }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])

  // The user removes it from the profile while it keeps running. Close Apps
  // builds its targets from the store, so it would no longer touch this app.
  storeData.profiles = {
    ac: {
      activeProfileId: 'default',
      profiles: [{ id: 'default', name: 'Default', utilities: [] }]
    }
  }

  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
})

// The other half of the same rule: nobody launched this one, so no profile has
// a better claim than any other and all of them keep it. Narrowing here would
// be a guess, which is what #851 exists to replace with a memory.
test('a companion nobody launched stays closable from every profile that configures it (#853)', async () => {
  const { collectRunningAppsSnapshot, runningProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] },
      iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  processNames.add('simhub.exe')

  expect(runningProcesses.size).toBe(0)
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys).sort()).toEqual([
    'ac',
    'iracing'
  ])
})

test('the closable set ignores the game itself', async () => {
  const { collectRunningAppsSnapshot, runningProcesses } = await loadProcessModules()
  runningProcesses.set('c:\\games\\acs.exe', {
    process: { pid: 1234 } as never,
    path: 'C:/Games/acs.exe',
    name: 'acs.exe',
    gameKey: 'ac',
    isGame: true
  })
  processNames.add('acs.exe')

  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
})

// Codex P2 on #536: a configured companion can be running while its game is NOT
// launched/adopted. killLaunchedApps still closes it (via companion targets), so
// the tray must be enabled — even though getRunningApps would not surface it.
test('the closable set is true for a configured companion with no game launched (#519)', async () => {
  const { collectRunningAppsSnapshot, runningProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  processNames.add('simhub.exe')

  // Nothing SimLauncher-launched is tracked; the companion is reachable only via
  // the configured-companion-targets branch.
  expect(runningProcesses.size).toBe(0)
  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])
})

// Codex P2 on #536: the no-arg close scans all profiles. A game exe configured
// as a companion under a DIFFERENT profile must never become a kill target — the
// confirmation promises the game is untouched.
test('the global close never targets a game exe configured as a companion elsewhere (#519)', async () => {
  const { collectRunningAppsSnapshot, killLaunchedApps, runningProcesses } =
    await loadProcessModulesWithStore({
      gamePaths: { ac: 'C:/Games/acs.exe' },
      // acs.exe (a game) is also configured as a tracked app, surfaced under a
      // different profile that has no game of its own.
      appPaths: { acsAsTool: 'C:/Games/acs.exe' },
      profiles: {
        iracing: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      }
    })
  // The game exe must be a valid path for it to be recognised and excluded.
  markExistingPath('C:/Games/acs.exe')
  runningProcesses.set('c:\\games\\acs.exe', {
    process: { pid: 1 } as never,
    path: 'C:/Games/acs.exe',
    name: 'acs.exe',
    gameKey: 'ac',
    isGame: true
  })
  processNames.add('acs.exe')

  // The only running process is the game → nothing closable, and a global close
  // must be a no-op rather than killing the game via the other profile's target.
  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
  await expect(killLaunchedApps()).resolves.toMatchObject({
    success: true,
    closedCount: 0,
    failedCount: 0
  })
})

// Codex P2 on #536: the game exclusion must match by full path, not basename. A
// companion whose basename collides with a DIFFERENT game's exe (different path)
// must still be closable — otherwise the per-game close drops legitimate apps.
test('a companion sharing a basename with another game is still closable (#519)', async () => {
  const { collectRunningAppsSnapshot } = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/acs.exe', other: 'C:/OtherGame/app.exe' },
    // The selected profile's companion is named app.exe but lives elsewhere than
    // the "other" game's app.exe.
    appPaths: { tool: 'C:/Tools/app.exe' },
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    }
  })
  markExistingPath('C:/Games/acs.exe')
  markExistingPath('C:/OtherGame/app.exe')
  processNames.add('app.exe')

  // app.exe is a real companion for profile ac (its path is not a game path), so
  // the per-game close must reach it despite the basename collision.
  expect((await collectRunningAppsSnapshot()).closableGameKeys.has('ac')).toBe(true)
})

// Codex P2 on #536 (Option B): a game exe launched under a NON-owning profile is
// recorded isGame=false in runningProcesses, so the all-profiles close would kill
// it via the runningProcesses branch despite the "game not affected" promise. The
// configured-game-path guard must protect it regardless of the cached isGame flag.
test('the global close never kills a game launched under another profile (#519)', async () => {
  const { collectRunningAppsSnapshot, killLaunchedApps, runningProcesses } =
    await loadProcessModulesWithStore({
      gamePaths: { ac: 'C:/Games/acs.exe' }
    })
  markExistingPath('C:/Games/acs.exe')
  // Same exe, but recorded for a different profile and (wrongly) flagged non-game.
  runningProcesses.set('c:\\games\\acs.exe', {
    process: { pid: 1 } as never,
    path: 'C:/Games/acs.exe',
    name: 'acs.exe',
    gameKey: 'other',
    isGame: false
  })
  processNames.add('acs.exe')

  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
  await expect(killLaunchedApps()).resolves.toMatchObject({
    success: true,
    closedCount: 0,
    failedCount: 0
  })
  // The game process was skipped, not killed or pruned.
  expect(runningProcesses.has('c:\\games\\acs.exe')).toBe(true)
})

test('killProfileApps rejects paths that are not configured app paths', async () => {
  const { killProfileApps } = await loadProcessModules()

  markExistingPath('C:/Tools/Unknown.exe')
  storeData.appPaths = { simhub: 'C:/Tools/SimHub.exe' }

  await expect(killProfileApps('ac', killEntries('C:/Tools/Unknown.exe'))).resolves.toEqual({
    success: false,
    error: 'Kill request includes an app path that is not configured.',
    closedCount: 0,
    failedCount: 0,
    failures: []
  })
})

test('killProfileApps targets configured untracked Windows apps by resolved PID instead of image name', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
  const { killProfileApps } = await loadProcessModulesWithStore({
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  await expect(killProfileApps('ac', killEntries('C:/Tools/SimHub.exe'))).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'powershell.exe',
        args: expect.arrayContaining([expect.stringContaining('Get-CimInstance Win32_Process')])
      }),
      expect.objectContaining({
        command: 'taskkill',
        args: ['/PID', '4321', '/T', '/F']
      })
    ])
  )
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill', args: ['/IM', 'simhub.exe', '/T', '/F'] })
    ])
  )
  expect(invalidateProcessNameCacheMock).toHaveBeenCalled()
})

test('PID lookup injects the name via env and matches it in PowerShell, not WQL (#531)', async () => {
  // An exe whose name contains a single quote (e.g. Dave'sApp.exe) must not break
  // the lookup. The name is passed via env (never interpolated) and matched with
  // -ieq in Where-Object, so no WQL string-literal quote escaping is involved.
  const quotedPath = "C:/Tools/Dave'sApp.exe"
  markExistingPath(quotedPath)
  processNames.add("dave'sapp.exe")
  registerProcess(quotedPath, "dave'sapp.exe", '4321')
  const { killProfileApps } = await loadProcessModulesWithStore({
    appPaths: { simhub: quotedPath }
  })

  await killProfileApps('ac', killEntries(quotedPath))

  const psCall = execFileCalls.find(
    (call) =>
      call.command === 'powershell.exe' &&
      call.args.some((arg) => arg.includes('Get-CimInstance Win32_Process'))
  )
  expect(psCall).toBeDefined()
  const script = psCall!.args[psCall!.args.length - 1] as string

  // Name comes from the environment, not interpolated into the script string.
  expect(script).toContain('$name = $env:SIMLAUNCHER_TARGET_PROCESS_NAME')
  expect((psCall!.options.env as Record<string, string>).SIMLAUNCHER_TARGET_PROCESS_NAME).toContain(
    "'"
  )
  // Name is matched in PowerShell (-ieq), not in a WQL string literal, so no
  // quote escaping is needed and the WQL Name filter is gone.
  expect(script).toContain('$_.Name -ieq $name')
  expect(script).not.toContain('-Filter')
  // The raw quoted name must never appear in the script (it travels via env).
  expect(script).not.toContain("Dave'sApp.exe")
})

test('killProfileApps only kills the PID matching the requested executable path (#341)', async () => {
  // Two distinct installs share the same image name (simhub.exe). Killing
  // the configured app path must target the PID whose ExecutablePath matches
  // that path, not just any simhub.exe process. Before the path-scoped mock
  // refactor, a regression that killed the wrong PID would have passed
  // undetected because the mock returned the same hardcoded PID either way.
  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('D:/Other/SimHub.exe')
  processNames.add('simhub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
  registerProcess('D:/Other/SimHub.exe', 'simhub.exe', '9999')
  const { killProfileApps } = await loadProcessModulesWithStore({
    appPaths: { simhub: 'C:/Tools/SimHub.exe', other: 'D:/Other/SimHub.exe' }
  })

  await expect(killProfileApps('ac', killEntries('C:/Tools/SimHub.exe'))).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'taskkill',
        args: ['/PID', '4321', '/T', '/F']
      })
    ])
  )
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'taskkill',
        args: ['/PID', '9999', '/T', '/F']
      })
    ])
  )
})

// #879: the profile switch names what it closed, so the kill reports the paths
// it counted as closed. The second pass kills one path per image name, so a
// second same-named exe at another path gets no attempt at all and is not one.
test('killProfileApps reports the paths it closed, which leaves out a second same-named exe (#879)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('D:/Other/SimHub.exe')
  processNames.add('simhub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
  registerProcess('D:/Other/SimHub.exe', 'simhub.exe', '9999')
  const { killProfileApps } = await loadProcessModulesWithStore({
    appPaths: { simhub: 'C:/Tools/SimHub.exe', other: 'D:/Other/SimHub.exe' }
  })

  const result = await killProfileApps(
    'ac',
    killEntries('C:/Tools/SimHub.exe', 'D:/Other/SimHub.exe')
  )

  expect(result.closedPaths).toEqual(['C:/Tools/SimHub.exe'])
})

// Codex on #1137: an attempt is not a close. The app at the configured path had
// already exited, and a same-named exe elsewhere keeps the image in the
// tasklist, so the path-scoped kill found nothing and closed nothing.
test('a kill that found nothing at its path does not report that path as closed (#879)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('D:/Other/SimHub.exe')
  processNames.add('simhub.exe')
  registerProcess('D:/Other/SimHub.exe', 'simhub.exe', '9999')
  const { killProfileApps } = await loadProcessModulesWithStore({
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  const result = await killProfileApps('ac', killEntries('C:/Tools/SimHub.exe'))

  expect(result.closedCount).toBe(0)
  expect(result.closedPaths).toEqual([])
})

test('killProfileApps excludes processes with null executable paths when resolving PIDs', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  nullExecutablePathPids.add('9876')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
  const { killProfileApps } = await loadProcessModulesWithStore({
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  await expect(killProfileApps('ac', killEntries('C:/Tools/SimHub.exe'))).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'powershell.exe',
        args: expect.arrayContaining([expect.stringContaining('$_.ExecutablePath -and')])
      }),
      expect.objectContaining({
        command: 'taskkill',
        args: ['/PID', '4321', '/T', '/F']
      })
    ])
  )
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'taskkill',
        args: ['/PID', '9876', '/T', '/F']
      })
    ])
  )
})

test('killProfileApps publishes promptly when untracked app remains elevated after kill failure', async () => {
  const webContents = createMockWebContents()

  markExistingPath('C:/Games/AssettoCorsa.exe')
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('assettocorsa.exe')
  processNames.add('simhub.exe')
  accessDeniedPids.add('4321')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
  const { killProfileApps, subscribeRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  await subscribeRunningApps(asWebContents(webContents))
  webContents.send.mockClear()

  await expect(killProfileApps('ac', killEntries('C:/Tools/SimHub.exe'))).resolves.toMatchObject({
    success: false,
    closedCount: 0,
    failedCount: 1,
    failures: [expect.objectContaining({ appPath: 'C:/Tools/SimHub.exe', reason: 'access_denied' })]
  })

  expect(webContents.send).toHaveBeenCalledWith(
    'running-apps-changed',
    expect.objectContaining({
      reason: 'kill',
      apps: expect.arrayContaining([
        expect.objectContaining({
          path: 'C:/Tools/SimHub.exe',
          gameKey: 'ac',
          tracked: true,
          elevated: true
        })
      ])
    })
  )
})

test('killLaunchedApps keeps elevated access-denied app unclosed when path recheck is inconclusive', async () => {
  const { killLaunchedApps, getRunningApps, runningProcesses, unclosedProcesses } =
    await loadProcessModules()

  storeData.profiles = {
    ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
  }
  storeData.appPaths = { simhub: 'C:/Tools/SimHub.exe' }
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  accessDeniedPids.add('1234')
  inaccessibleExecutablePathProcesses.add('simhub.exe')
  runningProcesses.set('c:\\tools\\simhub.exe', {
    process: { pid: 1234 } as never,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    isGame: false
  })

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: false,
    closedCount: 0,
    failedCount: 1,
    failures: [expect.objectContaining({ appPath: 'C:/Tools/SimHub.exe', reason: 'access_denied' })]
  })

  expect(unclosedProcesses.get('ac:c:\\tools\\simhub.exe')).toMatchObject({
    path: 'C:/Tools/SimHub.exe',
    gameKey: 'ac',
    reason: 'access_denied',
    elevated: true,
    error: expect.stringContaining('Access is denied')
  })
  await expect(getRunningApps()).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Tools/SimHub.exe',
        gameKey: 'ac',
        tracked: true,
        elevated: true,
        warning: expect.stringContaining('Access is denied')
      })
    ])
  )
})

// #1168: the 1.3.1 smoke saw one companion called "osk.exe" by Close Apps and
// "test osk" by the profile switch. A kill failure is named the way the switch
// names the same slot, from the row and from the tray alike.
test('Close Apps names a slot companion it could not close by its slot name (#1168)', async () => {
  const { killLaunchedApps, runningProcesses } = await loadProcessModules()
  const { getSwitchEntryName } = await import('../../src/main/profileSwitchPlan')

  storeData.profiles = {
    ac: {
      activeProfileId: 'default',
      profiles: [
        { id: 'default', name: 'Default', utilities: [{ id: 'customapp2', enabled: true }] }
      ]
    }
  }
  // Two slots on one exe (#357), each with its own name. The one this game's
  // profile enables is the one the user meant.
  storeData.appPaths = {
    customapp1: 'C:/Windows/System32/osk.exe',
    customapp2: 'C:/Windows/System32/osk.exe'
  }
  storeData.appNames = { customapp1: 'other osk', customapp2: 'test osk' }
  markExistingPath('C:/Windows/System32/osk.exe')
  processNames.add('osk.exe')
  accessDeniedPids.add('1234')
  inaccessibleExecutablePathProcesses.add('osk.exe')
  const trackOsk = () =>
    runningProcesses.set('c:\\windows\\system32\\osk.exe', {
      process: { pid: 1234 } as never,
      path: 'C:/Windows/System32/osk.exe',
      name: 'osk.exe',
      gameKey: 'ac',
      isGame: false
    })

  trackOsk()
  const rowResult = await killLaunchedApps('ac')
  trackOsk()
  const trayResult = await killLaunchedApps()

  const switchName = getSwitchEntryName({ key: 'customapp2', path: 'C:/Windows/System32/osk.exe' })
  expect(switchName).toBe('test osk')
  expect(rowResult.failures.map((failure) => failure.appName)).toEqual([switchName])
  expect(trayResult.failures.map((failure) => failure.appName)).toEqual([switchName])
})

// The other half of the rule: a process no slot points at keeps its exe name,
// since there is no other name to give it.
test('a kill failure for a process no slot points at keeps its exe name (#1168)', async () => {
  const { finalizeKillAttempts } = await loadProcessModulesWithStore({
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('C:/Apps/Elevated.exe')
  processNames.add('simhub.exe')
  processNames.add('elevated.exe')

  const elevatedAttempt = (processName: string, appPath: string) => ({
    processName,
    appPath,
    gameKey: 'ac',
    success: true,
    notFound: true,
    accessDenied: false
  })
  const result = await finalizeKillAttempts(
    [
      elevatedAttempt('simhub.exe', 'C:/Tools/SimHub.exe'),
      elevatedAttempt('elevated.exe', 'C:/Apps/Elevated.exe')
    ],
    'ac'
  )

  // A built-in slot without a custom name is called by its built-in name.
  expect(result.failures.map((failure) => failure.appName)).toEqual(['SimHub', 'Elevated.exe'])
})

// When the game's profile cannot say which of two slots on one exe was meant
// (neither is enabled there, or a tray close with no game), the first slot in
// config order would be an arbitrary pick. A wrong custom name is worse than
// the exe's own, so the exe name stays unless every candidate agrees (#1168).
test('a kill failure keeps the exe name when slots sharing the exe disagree and none is enabled (#1168)', async () => {
  const { finalizeKillAttempts } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', utilities: [{ id: 'simhub', enabled: true }] }]
      }
    },
    appPaths: {
      customapp1: 'C:/Windows/System32/osk.exe',
      customapp2: 'C:/Windows/System32/osk.exe',
      customapp3: 'C:/Tools/Tool.exe',
      customapp4: 'C:/Tools/Tool.exe'
    },
    appNames: { customapp1: 'other osk', customapp2: 'test osk' }
  })
  markExistingPath('C:/Windows/System32/osk.exe')
  markExistingPath('C:/Tools/Tool.exe')
  processNames.add('osk.exe')
  processNames.add('tool.exe')

  const elevatedAttempt = (processName: string, appPath: string, gameKey?: string) => ({
    processName,
    appPath,
    gameKey,
    success: true,
    notFound: true,
    accessDenied: false
  })
  const result = await finalizeKillAttempts(
    [
      elevatedAttempt('osk.exe', 'C:/Windows/System32/osk.exe', 'ac'),
      elevatedAttempt('osk.exe', 'C:/Windows/System32/osk.exe'),
      // Both unnamed, so both would be called "Tool": nothing to disagree on.
      elevatedAttempt('tool.exe', 'C:/Tools/Tool.exe')
    ],
    undefined
  )

  expect(result.failures.map((failure) => failure.appName)).toEqual(['osk.exe', 'osk.exe', 'Tool'])
})

// #638: a kill failure must be written to main-error.log, not just
// console.error, so "Open logs folder" has something for it.
test('killLaunchedApps writes an access-denied kill failure to the on-disk log', async () => {
  const { killLaunchedApps, runningProcesses } = await loadProcessModules()

  storeData.profiles = {
    ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
  }
  storeData.appPaths = { simhub: 'C:/Tools/SimHub.exe' }
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  accessDeniedPids.add('1234')
  inaccessibleExecutablePathProcesses.add('simhub.exe')
  runningProcesses.set('c:\\tools\\simhub.exe', {
    process: { pid: 1234 } as never,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    isGame: false
  })

  await killLaunchedApps('ac')

  expect(appErrorLogFsMock.appendFileSync).toHaveBeenCalledWith(
    expect.stringContaining('main-error.log'),
    expect.stringContaining('kill')
  )
  const [, loggedLine] = appErrorLogFsMock.appendFileSync.mock.calls[0]
  expect(loggedLine).toContain('C:/Tools/SimHub.exe')
  expect(loggedLine).toContain('Access is denied')
})

test('killLaunchedApps marks not-found full-path app as elevated when image still exists', async () => {
  const { killLaunchedApps, runningProcesses, unclosedProcesses } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { simhub: 'C:/Tools/SimHub.exe' }
    })

  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  processExistsNames.add('simhub.exe')
  inaccessibleExecutablePathProcesses.add('simhub.exe')

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: false,
    closedCount: 0,
    failedCount: 1,
    failures: [expect.objectContaining({ appPath: 'C:/Tools/SimHub.exe', reason: 'access_denied' })]
  })

  expect(unclosedProcesses.get('ac:c:\\tools\\simhub.exe')).toMatchObject({
    path: 'C:/Tools/SimHub.exe',
    reason: 'access_denied',
    elevated: true
  })
  expect(runningProcesses.has('c:\\tools\\simhub.exe')).toBe(false)
})

// #827 (decision 8): auto-close resolves its targets when it arms and hands
// them to the close 15 seconds later. A profile edited inside that window must
// neither add an app the session never had nor spare one it had.
const GARAGE61_ONLY = {
  ac: {
    activeProfileId: 'default',
    profiles: [{ id: 'default', name: 'Default', utilities: [{ id: 'garage61', enabled: true }] }]
  }
}
const SIMHUB_ONLY = {
  ac: {
    activeProfileId: 'default',
    profiles: [{ id: 'default', name: 'Default', utilities: [{ id: 'simhub', enabled: true }] }]
  }
}

function runBothCompanions() {
  processNames.add('garage61 telemetry agent.exe')
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
}

const GARAGE61_IMAGE_KILL = ['/IM', 'garage61 telemetry agent.exe', '/T', '/F']
const SIMHUB_PID_KILL = ['/PID', '4321', '/T', '/F']
const taskkillArgs = () =>
  execFileCalls.filter((call) => call.command === 'taskkill').map((call) => call.args)

test('a close given its targets acts on them, not on the profile as edited since (#827)', async () => {
  const { killLaunchedApps, getProfileCompanionTargets } = await loadProcessModulesWithStore({
    profiles: GARAGE61_ONLY,
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  const armedTargets = getProfileCompanionTargets('ac')

  // Inside the window: Garage61 switched off, SimHub switched on.
  storeData.profiles = SIMHUB_ONLY
  runBothCompanions()

  await killLaunchedApps('ac', { companionTargets: armedTargets })

  expect(taskkillArgs()).toContainEqual(GARAGE61_IMAGE_KILL)
  expect(taskkillArgs()).not.toContainEqual(SIMHUB_PID_KILL)
})

// The resolver never returns a configured game exe or a secondary (#932), and
// a snapshot must not get past that because another game was set up inside the
// window.
test('a target that became a configured game exe since arming is not closed (#827)', async () => {
  const { killLaunchedApps, getProfileCompanionTargets } = await loadProcessModulesWithStore({
    profiles: SIMHUB_ONLY,
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  const armedTargets = getProfileCompanionTargets('ac')

  storeData.gamePaths = { acc: 'C:/Tools/SimHub.exe' }
  runBothCompanions()

  await killLaunchedApps('ac', { companionTargets: armedTargets })

  expect(taskkillArgs()).not.toContainEqual(SIMHUB_PID_KILL)
})

// The rest of the resolver's never-a-target rules (#932): a secondary of any
// profile, by path or by name (the review bot on #1133).
test.each([
  ['a path target', SIMHUB_ONLY, 'C:/Tools/SimHub.exe', SIMHUB_PID_KILL],
  ['a curated name target', GARAGE61_ONLY, 'Garage61 telemetry agent.exe', GARAGE61_IMAGE_KILL]
])(
  '%s that became a secondary since arming is not closed (#827)',
  async (_case, armedProfiles, secondary, kill) => {
    const { killLaunchedApps, getProfileCompanionTargets } = await loadProcessModulesWithStore({
      profiles: armedProfiles,
      appPaths: { simhub: 'C:/Tools/SimHub.exe' }
    })
    const armedTargets = getProfileCompanionTargets('ac')

    storeData.profiles = {
      ...armedProfiles,
      acc: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: [secondary] }]
      }
    }
    runBothCompanions()

    await killLaunchedApps('ac', { companionTargets: armedTargets })

    expect(taskkillArgs()).not.toContainEqual(kill)
  }
)

// The resolver drops a utility path whose file is gone, and a snapshot must
// too: a path that is no longer a file falls back to `taskkill /IM`, which
// reaches every same-named process (CodeRabbit on #1133).
test('a path target whose file is gone by the close is not closed by name (#827)', async () => {
  const { killLaunchedApps, getProfileCompanionTargets } = await loadProcessModulesWithStore({
    profiles: SIMHUB_ONLY,
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  markExistingPath('C:/Tools/SimHub.exe')
  const armedTargets = getProfileCompanionTargets('ac')

  existingPaths.clear()
  processNames.add('simhub.exe')

  await killLaunchedApps('ac', { companionTargets: armedTargets })

  expect(taskkillArgs()).not.toContainEqual(['/IM', 'simhub.exe', '/T', '/F'])
})

test('control: a close without targets resolves the profile as it is now (#827)', async () => {
  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: SIMHUB_ONLY,
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  runBothCompanions()

  await killLaunchedApps('ac')

  expect(taskkillArgs()).toContainEqual(SIMHUB_PID_KILL)
  expect(taskkillArgs()).not.toContainEqual(GARAGE61_IMAGE_KILL)
})

test('killLaunchedApps treats not-found full-path app as closed when image no longer exists', async () => {
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  // The image is briefly visible to tasklist when the kill is dispatched but
  // disappears by the time the post-kill recheck runs - this is the "process
  // exited cleanly between the initial scan and the recheck" case where the
  // path-keyed WMI lookup correctly reports 0 PIDs both times.
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  inaccessibleExecutablePathProcesses.add('simhub.exe')
  processNamesGoneAfterWmiLookup.add('simhub.exe')

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0,
    failures: []
  })

  expect(unclosedProcesses.has('ac:c:\\tools\\simhub.exe')).toBe(false)
})

test('killLaunchedApps treats stale taskkill PID responses as closed', async () => {
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  // Register a process so the initial WMI lookup returns PID 4321 and
  // killProcessByImageName issues a real taskkill /PID. The taskkill returns
  // the "no running instance" error indicating the PID was stale, and the
  // post-kill recheck must find no surviving PIDs to treat this as closed.
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
  staleTaskkillPids.add('4321')
  processNamesGoneAfterWmiLookup.add('simhub.exe')

  const result = await killLaunchedApps('ac')

  expect(result).toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0,
    failures: []
  })
  expect(result.error).toBeUndefined()
  expect(unclosedProcesses.has('ac:c:\\tools\\simhub.exe')).toBe(false)
  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill', args: ['/PID', '4321', '/T', '/F'] })
    ])
  )
})

test('killLaunchedApps keeps stale taskkill attempts failed when a replacement process is live', async () => {
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  staleTaskkillPids.add('4321')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')

  const result = await killLaunchedApps('ac')

  expect(result).toMatchObject({
    success: false,
    closedCount: 0,
    failedCount: 1,
    failures: [expect.objectContaining({ appPath: 'C:/Tools/SimHub.exe', reason: 'still_running' })]
  })
  expect(unclosedProcesses.get('ac:c:\\tools\\simhub.exe')).toMatchObject({
    path: 'C:/Tools/SimHub.exe',
    reason: 'still_running'
  })
})

test('killLaunchedApps uses image-name fallback for utility companion apps', async () => {
  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    }
  })
  processNames.add('garage61 telemetry agent.exe')

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'taskkill',
        args: ['/IM', 'garage61 telemetry agent.exe', '/T', '/F']
      })
    ])
  )
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ command: 'powershell.exe' })])
  )
})

test('killLaunchedApps registers elevated utility companion when image-name fallback is denied', async () => {
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    }
  })
  processNames.add('garage61 telemetry agent.exe')
  accessDeniedImageNames.add('garage61 telemetry agent.exe')

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: false,
    closedCount: 0,
    failedCount: 1,
    failures: [
      expect.objectContaining({ appPath: 'Garage61 telemetry agent.exe', reason: 'access_denied' })
    ]
  })

  expect(unclosedProcesses.get('ac:garage61 telemetry agent.exe')).toMatchObject({
    path: 'Garage61 telemetry agent.exe',
    reason: 'access_denied',
    elevated: true
  })
})

// #772. The all-profiles close (no gameKey) walks every profile, and the
// companion target map used to be keyed by exe BASENAME, so a utility shared
// across profiles was overwritten and the last profile enumerated won. A failed
// close was then filed under a game the user had not been playing, which made
// that game surface as having leftover apps. It is the documented reason the
// tray Close Apps item was pulled before 1.0.0, and the blocker on #519.
test('an all-profiles close does not attribute a shared utility to an arbitrary game (#772)', async () => {
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    }
  })
  processNames.add('garage61 telemetry agent.exe')
  accessDeniedImageNames.add('garage61 telemetry agent.exe')

  // No gameKey: the tray/global close.
  const result = await killLaunchedApps()

  // The user is still told, because `failures` is built from the attempts and
  // never consults gameKey. Only the attribution is withheld.
  expect(result).toMatchObject({
    success: false,
    failedCount: 1,
    failures: [
      expect.objectContaining({ appPath: 'Garage61 telemetry agent.exe', reason: 'access_denied' })
    ]
  })

  // Neither game may claim it. Before the fix exactly one of these held, chosen
  // by store insertion order.
  expect(unclosedProcesses.has('ac:garage61 telemetry agent.exe')).toBe(false)
  expect(unclosedProcesses.has('iracing:garage61 telemetry agent.exe')).toBe(false)
  expect(unclosedProcesses.get('unknown:garage61 telemetry agent.exe')).toMatchObject({
    gameKey: '',
    reason: 'access_denied'
  })

  // One kill, not one per owning profile: the image-name kill already covers
  // every profile that enabled it.
  expect(
    execFileCalls.filter(
      (call) => call.command === 'taskkill' && call.args.includes('garage61 telemetry agent.exe')
    )
  ).toHaveLength(1)
})

test('an all-profiles close still attributes a utility only one profile enables (#772)', async () => {
  // The complement of the test above, and the reason the fix cannot simply drop
  // attribution: with a single owner there is nothing ambiguous to withhold.
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default' }]
      }
    }
  })
  processNames.add('garage61 telemetry agent.exe')
  accessDeniedImageNames.add('garage61 telemetry agent.exe')

  await killLaunchedApps()

  expect(unclosedProcesses.get('ac:garage61 telemetry agent.exe')).toMatchObject({
    gameKey: 'ac',
    reason: 'access_denied'
  })
  expect(unclosedProcesses.has('unknown:garage61 telemetry agent.exe')).toBe(false)
})

test('a per-game close of a shared utility is unchanged (#772)', async () => {
  // Per-row Close Apps passes a gameKey, which filters the profile loop to one
  // entry, so the map could never collide and this path stayed shipped. Pinned
  // so the fix cannot regress it into the unattributed case.
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    }
  })
  processNames.add('garage61 telemetry agent.exe')
  accessDeniedImageNames.add('garage61 telemetry agent.exe')

  await killLaunchedApps('ac')

  expect(unclosedProcesses.get('ac:garage61 telemetry agent.exe')).toMatchObject({
    gameKey: 'ac',
    reason: 'access_denied'
  })
})

test('two profiles pointing at same-named exes in different folders close both (#772)', async () => {
  // The second half of the basename-keying defect, and a silently MISSED kill
  // rather than a misattributed one: `C:/Tools/Overlay.exe` and
  // `C:/UserApps/Overlay.exe` are two different processes, but one Map key held
  // them both, so the all-profiles close only ever closed the survivor.
  const acOverlay = 'C:/Tools/Overlay.exe'
  const iracingOverlay = 'C:/UserApps/Overlay.exe'
  markExistingPath(acOverlay)
  markExistingPath(iracingOverlay)
  processNames.add('overlay.exe')
  registerProcess(acOverlay, 'overlay.exe', '1111')
  registerProcess(iracingOverlay, 'overlay.exe', '2222')

  const { killLaunchedApps } = await loadProcessModulesWithStore({
    appPaths: { acOverlay, iracingOverlay },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'acOverlay', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingOverlay', enabled: true }] }
        ]
      }
    }
  })

  await killLaunchedApps()

  const killedPids = execFileCalls
    .filter((call) => call.command === 'taskkill' && call.args[0] === '/PID')
    .map((call) => call.args[1])
  expect(killedPids).toEqual(expect.arrayContaining(['1111', '2222']))
})

// #929: the phantom-exit warning tells the user to add the child's image NAME
// from Task Manager under Secondary executables. #890 made that typeable; this
// is the half that makes it do something. A bare name is never a file on disk,
// so every consumer that guarded on existence dropped it without a word.
//
// This harness mocks getProfileTrackablePaths WITHOUT the existence filter, so
// a bare entry has always reached running.ts and kill.ts here; the filter that
// dropped it in production is pinned in profiles.test.ts. What is pinned here
// is what the two consumers do with a bare entry once it arrives.
test('a bare secondary exe name is surfaced as the game without buying an enumeration (#929, #946)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/acs.exe' },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: ['acs_real.exe'] }]
      }
    }
  })
  // The strip surfaces a profile's tracked apps once its game is launched or
  // adopted, so the game runs at its configured path alongside the secondary.
  markExistingPath('C:/Games/acs.exe')
  registerProcess('C:/Games/acs.exe', 'acs.exe', '77')
  processNames.add('acs.exe')
  processNames.add('acs_real.exe')

  await expect(getRunningApps()).resolves.toEqual(
    expect.arrayContaining([
      // The game under a name SimLauncher does not hold as a game path, so it
      // lights the row's dot rather than drawing a companion chip (#946).
      expect.objectContaining({
        path: 'acs_real.exe',
        name: 'acs_real.exe',
        gameKey: 'ac',
        role: 'game',
        tracked: true
      })
    ])
  )

  // The name is answered from the tasklist snapshot, never resolved as a path:
  // a bare name in the candidate set would cost one enumeration per tick for
  // an answer `isPathRunning` never reads.
  const enumerationsNamingIt = execFileCalls.filter(
    (call) =>
      call.command === 'powershell.exe' &&
      String(
        (call.options.env as Record<string, string> | undefined)
          ?.SIMLAUNCHER_TARGET_PROCESS_NAMES ?? ''
      ).includes('acs_real.exe')
  )
  expect(enumerationsNamingIt).toHaveLength(0)

  processNames.delete('acs_real.exe')
  await expect(getRunningApps()).resolves.not.toEqual(
    expect.arrayContaining([expect.objectContaining({ path: 'acs_real.exe' })])
  )
})

// The only thing that asks the user for a bare name is the phantom-exit
// warning, and what it asks for is the process a launcher stub handed off to:
// the game. Close Apps promises never to close the game, so a name entry is
// tracked and awaited but is not a target and is not offered as one. A
// companion wanted under Close Apps is configured by path (#444 owns unifying
// the two shapes).
test('a bare secondary exe name is tracked but is not a Close Apps target (#929)', async () => {
  const { collectRunningAppsSnapshot, killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: ['acs_real.exe'] }]
      }
    }
  })
  processNames.add('acs_real.exe')

  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 0,
    failedCount: 0
  })
  expect(execFileCalls.filter((call) => call.command === 'taskkill')).toEqual([])
})

// The case the rule above exists for: the stub is the configured game, the
// real process is the name the user typed, and a name-scoped target here would
// mean Close Apps kills the game mid-session.
test('a bare secondary name equal to the game exe is never a Close Apps target (#929)', async () => {
  markExistingPath('C:/Games/acs.exe')
  processNames.add('acs.exe')
  const { collectRunningAppsSnapshot, killLaunchedApps } = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/acs.exe' },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: ['acs.exe'] }]
      }
    }
  })

  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
  await killLaunchedApps('ac')
  expect(execFileCalls.filter((call) => call.command === 'taskkill')).toEqual([])
})

// #932, decision of 2026-10-11, point 1: everything under "Secondary
// executables to watch" is the game and is never a Close Apps target, path or
// name. The hazard that settled it: AC set up the natural way, Content Manager
// as the game path and the sim added with Browse, which stores a FULL path.
// That path was a target because it was not a configured game path, so Close
// Apps ended the race.
test('a secondary stored as a full path is never a Close Apps target (#932)', async () => {
  const contentManager = 'C:/Games/AC/Content Manager.exe'
  const acs = 'C:/Games/AC/acs.exe'
  // Content Manager runs too, so the row adopts the session and surfaces the
  // secondary at all: what it is surfaced AS is half of the fix.
  markExistingPath(contentManager)
  registerProcess(contentManager, 'content manager.exe', '4141')
  processNames.add('content manager.exe')
  markExistingPath(acs)
  registerProcess(acs, 'acs.exe', '4242')
  processNames.add('acs.exe')
  const { collectRunningAppsSnapshot, getRunningApps, killLaunchedApps } =
    await loadProcessModulesWithStore({
      gamePaths: { ac: contentManager },
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: [acs] }]
        }
      }
    })

  // The game, so the row lights its dot rather than drawing a companion chip
  // for it (the full-path sibling of the bare-name case above).
  await expect(getRunningApps()).resolves.toEqual(
    expect.arrayContaining([expect.objectContaining({ path: acs, gameKey: 'ac', role: 'game' })])
  )
  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
  await killLaunchedApps('ac')
  // The tray's Close Apps is the all-profiles close, and it holds too.
  await killLaunchedApps()
  expect(execFileCalls.filter((call) => call.command === 'taskkill')).toEqual([])
})

// Held across profiles, the way a configured game path is (#519): one profile
// listing an exe as its game must not leave it closable from another profile
// that happens to list the same exe as a companion.
test("another profile's companion is not closed when a profile lists it as a secondary (#932)", async () => {
  const shared = 'C:/Games/iRacing/iRacingSim64DX11.exe'
  markExistingPath(shared)
  registerProcess(shared, 'iracingsim64dx11.exe', '5151')
  processNames.add('iracingsim64dx11.exe')
  const { collectRunningAppsSnapshot, killLaunchedApps } = await loadProcessModulesWithStore({
    appPaths: { telemetry: shared },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'telemetry', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: [shared] }]
      }
    }
  })

  // Nor is the action offered for it: the row reads this set to decide whether
  // Close Apps may displace Launch (Codex P2 on #1094).
  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
  await killLaunchedApps('ac')
  await killLaunchedApps()
  expect(execFileCalls.filter((call) => call.command === 'taskkill')).toEqual([])
})

// A curated utility is closed by image name, and `/IM` reaches every process
// with that name, so a secondary of the same name is protected from it too.
test('a curated /IM target is skipped when a secondary carries its image name (#932)', async () => {
  processNames.add('garage61 telemetry agent.exe')
  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          {
            id: 'default',
            name: 'Default',
            utilities: [{ id: 'garage61', enabled: true }],
            trackedProcessPaths: ['Garage61 telemetry agent.exe']
          }
        ]
      }
    }
  })

  await killLaunchedApps('ac')
  expect(execFileCalls.filter((call) => call.command === 'taskkill')).toEqual([])
})

// #932, point 2: a companion typed into Apps as a bare name (it only gets this
// far when the file sits in SimLauncher's working directory) is unchanged. It
// stays tracked and is never closed: closing it by name would `/IM` every
// same-named process on the machine (#677). The reasons and the rejected
// options live next to the branch in `getProfileCompanionTargets`.
test('a companion typed into Apps as a bare name is tracked but never closed (#932)', async () => {
  markExistingPath('C:/Games/acs.exe')
  registerProcess('C:/Games/acs.exe', 'acs.exe', '77')
  processNames.add('acs.exe')
  processNames.add('overlay.exe')
  const { collectRunningAppsSnapshot, getRunningApps, killLaunchedApps } =
    await loadProcessModulesWithStore({
      gamePaths: { ac: 'C:/Games/acs.exe' },
      appPaths: { overlay: 'Overlay.exe' },
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [
            { id: 'default', name: 'Default', utilities: [{ id: 'overlay', enabled: true }] }
          ]
        }
      }
    })

  await expect(getRunningApps()).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'Overlay.exe', role: 'companion', tracked: true })
    ])
  )
  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
  await killLaunchedApps('ac')
  expect(execFileCalls.filter((call) => call.command === 'taskkill')).toEqual([])
})

// #874: main knows what it launched as the game, so the role rides on that
// record. Repointing the game path while the game runs used to drop it into its
// own companion strip and put the dot out; the old exe is still the game.
test('a launched game keeps the game role after its path is repointed mid-session (#874)', async () => {
  const oldPath = 'C:/Games/RaceRoom/RRRE64.exe'
  const simhub = 'C:/Tools/SimHub.exe'
  markExistingPath(oldPath)
  markExistingPath(simhub)
  const { launchProfileApps, getRunningApps } = await loadProcessModulesWithStore({
    gamePaths: { raceroom: oldPath },
    appPaths: { simhub },
    profiles: {
      raceroom: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', utilities: [{ id: 'simhub', enabled: true }] }]
      }
    }
  })

  // Spawned by this launch, not adopted: nothing is running beforehand.
  await launchProfileApps(sender, 'raceroom', [oldPath, simhub])
  registerProcess(oldPath, 'rrre64.exe', '6060')
  registerProcess(simhub, 'simhub.exe', '6161')
  processNames.add('rrre64.exe')
  processNames.add('simhub.exe')
  storeData.gamePaths = { raceroom: 'C:/Games/RaceRoom/Other/RRRE64.exe' }

  const apps = await getRunningApps()
  expect(apps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: oldPath, gameKey: 'raceroom', role: 'game' }),
      expect.objectContaining({ path: simhub, gameKey: 'raceroom', role: 'companion' })
    ])
  )
})

// #978: the stub-game warning says tracking is lost and asks for a secondary
// executable. Found in the 1.2.2 smoke with the secondary configured and
// running: the ring kept saying "can no longer detect" while the row was
// sorted as running and the child had its own chip.
async function launchStubGameThatExits(
  trackedProcessPaths: string[],
  profileExtras: Record<string, unknown> = {},
  appPaths: Record<string, string> = {}
) {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Games/StubLauncher.exe')
  const modules = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/StubLauncher.exe' },
    appPaths,
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths, ...profileExtras }]
      }
    }
  })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = modules.launchProfileApps(sender, 'ac', ['C:/Games/StubLauncher.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise
  // The stub hands off and exits inside the post-launch window.
  processNames.delete('stublauncher.exe')
  childHandlers.get('exit')?.()
  expect(modules.processNameMismatchWarnings.size).toBe(1)

  return modules
}

const stubWarning = expect.objectContaining({
  path: 'C:/Games/StubLauncher.exe',
  warning: expect.any(String)
})

test('the stub-game warning goes away while a configured secondary runs, and stays gone (#978)', async () => {
  const { getRunningApps, killLaunchedApps, processNameMismatchWarnings } =
    await launchStubGameThatExits(['GameStandIn.exe'])

  // The child has not appeared yet: nothing says tracking is restored, so the
  // warning is still true and still shown.
  await expect(getRunningApps()).resolves.toEqual([stubWarning])

  processNames.add('gamestandin.exe')
  const apps = await getRunningApps()
  expect(apps).not.toEqual(expect.arrayContaining([stubWarning]))
  // Still counted as launched, so the row keeps showing the game as running
  // through the secondary's chip rather than dropping to idle.
  expect(apps).toEqual([
    expect.objectContaining({ path: 'GameStandIn.exe', gameKey: 'ac', tracked: true })
  ])
  // Close Apps must not repeat the advice either.
  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    message: 'No running companion apps to close.'
  })

  // The game closes. The ring must not come back with the same false claim.
  processNames.delete('gamestandin.exe')
  await expect(getRunningApps()).resolves.toEqual([])
  expect(processNameMismatchWarnings.size).toBe(0)
})

test('a failed read does not clear a handed-off stub warning (#978)', async () => {
  const { getRunningApps, processNameMismatchWarnings } = await launchStubGameThatExits([
    'GameStandIn.exe'
  ])
  processNames.add('gamestandin.exe')
  await getRunningApps()

  // A failed read answers "not running" for everything, which would read as
  // the secondary stopping.
  tasklistReadShouldFail = true
  await getRunningApps()
  expect(processNameMismatchWarnings.size).toBe(1)

  tasklistReadShouldFail = false
  await expect(getRunningApps()).resolves.not.toEqual(expect.arrayContaining([stubWarning]))
})

// Codex P2 on #984: a secondary that was already running before the launch is
// no evidence of where the stub handed off. It may be a companion the user
// also lists as a secondary, while the stub's real child is untracked.
test('a secondary already running before the launch does not clear the stub warning (#978)', async () => {
  processNames.add('gamestandin.exe')
  const { getRunningApps, processNameMismatchWarnings } = await launchStubGameThatExits([
    'GameStandIn.exe'
  ])

  await expect(getRunningApps()).resolves.toEqual(expect.arrayContaining([stubWarning]))
  // Nor does its exit delete the warning.
  processNames.delete('gamestandin.exe')
  await getRunningApps()
  expect(processNameMismatchWarnings.size).toBe(1)
})

// Codex P2 on #984, round 2. The baseline has to be taken when the GAME
// starts: a utility the same sequence launched earlier (`gamePosition: 'last'`)
// and also lists as a secondary would otherwise look like the stub's child.
test('a secondary started earlier in the same launch does not clear the stub warning (#978)', async () => {
  const autoSpawningChild = (onSpawn: () => void) => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const child = {
      pid: 1234,
      exitCode: null,
      signalCode: null,
      handlers,
      once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler)
        if (event === 'spawn') {
          queueMicrotask(() => {
            onSpawn()
            handler()
          })
        }
        return child
      }),
      unref: vi.fn(),
      kill: vi.fn()
    }
    return child
  }
  markExistingPath('C:/Tools/GameStandIn.exe')
  markExistingPath('C:/Games/StubLauncher.exe')
  const { launchProfileApps, getRunningApps } = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/StubLauncher.exe' },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: ['GameStandIn.exe'] }]
      }
    }
  })
  const utilityChild = autoSpawningChild(() => processNames.add('gamestandin.exe'))
  const gameChild = autoSpawningChild(() => processNames.add('stublauncher.exe'))
  vi.mocked(await import('child_process'))
    .spawn.mockReturnValueOnce(utilityChild as never)
    .mockReturnValueOnce(gameChild as never)

  await launchProfileApps(sender, 'ac', ['C:/Tools/GameStandIn.exe', 'C:/Games/StubLauncher.exe'])
  processNames.delete('stublauncher.exe')
  gameChild.handlers.get('exit')?.()

  await expect(getRunningApps()).resolves.toEqual(expect.arrayContaining([stubWarning]))
})

// The secondary the handoff was observed through is taken out of the profile
// while it runs. Nothing exited, so the entry must not be deleted as if the
// game had closed; tracking really is lost again, so the warning returns.
test('removing the observed secondary from the profile brings the warning back (#978)', async () => {
  const { getRunningApps, processNameMismatchWarnings } = await launchStubGameThatExits([
    'GameStandIn.exe'
  ])
  processNames.add('gamestandin.exe')
  await expect(getRunningApps()).resolves.not.toEqual(expect.arrayContaining([stubWarning]))

  Object.assign(storeData, {
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    }
  })
  await expect(getRunningApps()).resolves.toEqual(expect.arrayContaining([stubWarning]))
  expect(processNameMismatchWarnings.size).toBe(1)
})

// Codex P2 on #984, round 3: a bootstrap can hand off again. The observed
// secondary exiting while another new one runs is not the game closing.
test('the handoff moves to another secondary when the observed one exits (#978)', async () => {
  const { getRunningApps, processNameMismatchWarnings } = await launchStubGameThatExits([
    'Bootstrap.exe',
    'RealGame.exe'
  ])
  processNames.add('bootstrap.exe')
  await getRunningApps()

  processNames.add('realgame.exe')
  processNames.delete('bootstrap.exe')
  await expect(getRunningApps()).resolves.toEqual([
    expect.objectContaining({ path: 'RealGame.exe', gameKey: 'ac', tracked: true })
  ])
  expect(processNameMismatchWarnings.size).toBe(1)

  processNames.delete('realgame.exe')
  await expect(getRunningApps()).resolves.toEqual([])
  expect(processNameMismatchWarnings.size).toBe(0)
})

// Codex P2 on #984, round 4. With the default game-first order the profile's
// utilities start after the baseline, so one also listed as a secondary would
// look like the stub's child. SimLauncher started it; the stub did not.
test('an enabled utility also listed as a secondary does not clear the stub warning (#978)', async () => {
  const { getRunningApps } = await launchStubGameThatExits(
    ['GameStandIn.exe'],
    { customapp2: true },
    { customapp2: 'C:/Tools/GameStandIn.exe' }
  )
  processNames.add('gamestandin.exe')

  await expect(getRunningApps()).resolves.toEqual(expect.arrayContaining([stubWarning]))
})

// The pass is scoped to the GAME's entry. Secondaries belong to the game, so a
// companion's own re-exec warning must survive the game's child running.
test("a running game secondary does not clear a companion's own stub warning (#978)", async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }
  markExistingPath('C:/Tools/Perplexity.exe')
  const { launchProfileApps, getRunningApps } = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/StubLauncher.exe' },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: ['GameStandIn.exe'] }]
      }
    }
  })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/Perplexity.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise
  processNames.delete('perplexity.exe')
  childHandlers.get('exit')?.()
  processNames.add('gamestandin.exe')

  await expect(getRunningApps()).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'C:/Tools/Perplexity.exe', warning: expect.any(String) })
    ])
  )
})

test('the stub-game warning stays while no configured secondary is running (#978)', async () => {
  const { getRunningApps } = await launchStubGameThatExits(['GameStandIn.exe'])
  // A differently named child the user has not configured: tracking really is
  // lost, which is what the warning is for.
  processNames.add('somethingelse.exe')

  await expect(getRunningApps()).resolves.toEqual([stubWarning])
})

// #976, seen in the 1.2.2 smoke: after the game had exited, Close Apps made
// the row flash as fully stopped. The elevated companion is surfaced only as a
// tracked app of a launched game, and the last launched companion exiting
// mid-close left nothing counting the game as launched until the kill
// registered the elevated one as unclosed, one tasklist read later.
test('Close Apps keeps an unclosable companion on the row while the others exit (#976)', async () => {
  markExistingPath('C:/Tools/Perplexity.exe')
  markExistingPath('C:/Tools/OculusTrayTool.exe')
  processNames.add('perplexity.exe')
  processNames.add('oculustraytool.exe')
  registerProcess('C:/Tools/OculusTrayTool.exe', 'oculustraytool.exe', '7777')
  accessDeniedPids.add('7777')

  const { collectRunningAppsSnapshot, killLaunchedApps, runningProcesses } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', customapp2: true }]
        }
      },
      appPaths: { customapp2: 'C:/Tools/OculusTrayTool.exe' }
    })
  const perplexityKey = String.raw`c:\tools\perplexity.exe`
  runningProcesses.set(perplexityKey, {
    process: { pid: 1234, exitCode: null, signalCode: null } as never,
    path: 'C:/Tools/Perplexity.exe',
    name: 'Perplexity.exe',
    gameKey: 'ac',
    isGame: false
  })
  const trayTool = expect.objectContaining({ path: 'C:/Tools/OculusTrayTool.exe', gameKey: 'ac' })
  expect((await collectRunningAppsSnapshot()).apps).toEqual(expect.arrayContaining([trayTool]))

  // Park the close before it can register anything as unclosed.
  let releaseLookup: () => void = () => {}
  wmiLookupBlocker = new Promise<void>((resolve) => {
    releaseLookup = resolve
  })
  const killPromise = killLaunchedApps('ac')
  await flushMicrotasks()

  // Perplexity is closed, and its exit handler drops the record and publishes,
  // which is the snapshot that used to come out without the tray tool.
  runningProcesses.delete(perplexityKey)
  processNames.delete('perplexity.exe')
  expect((await collectRunningAppsSnapshot()).apps).toEqual(expect.arrayContaining([trayTool]))

  releaseLookup()
  await killPromise
  // The tray tool is now held by its unclosed record, and the hold is gone.
  expect((await collectRunningAppsSnapshot()).apps).toEqual([
    expect.objectContaining({
      path: 'C:/Tools/OculusTrayTool.exe',
      gameKey: 'ac',
      warning: expect.any(String)
    })
  ])
  const { getGamesHeldDuringClose } = await import('../../src/main/processes/state')
  expect(getGamesHeldDuringClose()).toEqual([])
})

// Codex P2 on #985, round 2: the hold has to START before the kill's first
// await. A companion exiting while the initial scan is pending publishes too.
test('Close Apps holds its games while its initial scan is pending (#976)', async () => {
  markExistingPath('C:/Tools/Perplexity.exe')
  markExistingPath('C:/Tools/OculusTrayTool.exe')
  processNames.add('perplexity.exe')
  processNames.add('oculustraytool.exe')
  registerProcess('C:/Tools/OculusTrayTool.exe', 'oculustraytool.exe', '7777')
  accessDeniedPids.add('7777')

  const { collectRunningAppsSnapshot, killLaunchedApps, runningProcesses } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', customapp2: true }]
        }
      },
      appPaths: { customapp2: 'C:/Tools/OculusTrayTool.exe' }
    })
  const perplexityKey = String.raw`c:\tools\perplexity.exe`
  runningProcesses.set(perplexityKey, {
    process: { pid: 1234, exitCode: null, signalCode: null } as never,
    path: 'C:/Tools/Perplexity.exe',
    name: 'Perplexity.exe',
    gameKey: 'ac',
    isGame: false
  })

  let releaseScan: () => void = () => {}
  tasklistReadBlocker = new Promise<void>((resolve) => {
    releaseScan = resolve
  })
  const killPromise = killLaunchedApps('ac')
  await flushMicrotasks()

  runningProcesses.delete(perplexityKey)
  processNames.delete('perplexity.exe')
  expect((await collectRunningAppsSnapshot()).apps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'C:/Tools/OculusTrayTool.exe', gameKey: 'ac' })
    ])
  )

  releaseScan()
  await killPromise
  const { getGamesHeldDuringClose } = await import('../../src/main/processes/state')
  expect(getGamesHeldDuringClose()).toEqual([])
})

// Codex P2 on #985: the hold has to end before the kill's own publish. A bare
// secondary name is tracked but never a Close Apps target (#929), so a
// snapshot taken under the hold kept it, and the row, up after the close.
test('the Close Apps publish is not taken under the hold (#976)', async () => {
  const webContents = createMockWebContents()
  markExistingPath('C:/Tools/Perplexity.exe')
  processNames.add('perplexity.exe')
  processNames.add('acs_real.exe')
  registerProcess('C:/Tools/Perplexity.exe', 'perplexity.exe', '1234')

  const { killLaunchedApps, runningProcesses, subscribeRunningApps } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: ['acs_real.exe'] }]
        }
      }
    })
  runningProcesses.set(String.raw`c:\tools\perplexity.exe`, {
    process: { pid: 1234, exitCode: null, signalCode: null } as never,
    path: 'C:/Tools/Perplexity.exe',
    name: 'Perplexity.exe',
    gameKey: 'ac',
    isGame: false
  })
  await subscribeRunningApps(asWebContents(webContents))
  webContents.send.mockClear()

  await killLaunchedApps('ac')

  expect(webContents.send).toHaveBeenCalledWith(
    'running-apps-changed',
    expect.objectContaining({ reason: 'kill', apps: [] })
  )
})

// Codex P1 on PR #818, and a hazard this PR created. Scheduling is gated on the
// tasklist, which knows image NAMES only, so once two profiles can hold two
// same-named paths both get scheduled even when only one of them is running.
// The absent one's WMI lookup returns 0 PIDs, and the image is in the tasklist
// because of the OTHER profile's instance.
test('a same-named path that is not running is not reported as a leftover (#772)', async () => {
  const acOverlay = 'C:/Tools/Overlay.exe'
  const iracingOverlay = 'C:/UserApps/Overlay.exe'
  markExistingPath(acOverlay)
  markExistingPath(iracingOverlay)
  processNames.add('overlay.exe')
  // Only ac's instance exists. iracing's path is configured but nothing runs there.
  registerProcess(acOverlay, 'overlay.exe', '1111')
  // ac's kill fails, so the image stays in the tasklist afterwards. That is what
  // used to make iracing's empty lookup look like an invisible elevated process.
  accessDeniedPids.add('1111')

  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    appPaths: { acOverlay, iracingOverlay },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'acOverlay', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingOverlay', enabled: true }] }
        ]
      }
    }
  })

  const result = await killLaunchedApps()

  // ac's real instance is the only failure. iracing never had anything here, so
  // it must not be told it has an app it cannot close: that is #772's symptom,
  // a phantom leftover on a game the user was not playing.
  expect(result.failedCount).toBe(1)
  expect(unclosedProcesses.get('ac:c:\\tools\\overlay.exe')).toMatchObject({ gameKey: 'ac' })
  expect(unclosedProcesses.has('iracing:c:\\userapps\\overlay.exe')).toBe(false)
})

// CodeRabbit on PR #818, against the fix for the Codex P1 above. The sibling
// rule originally read "confirmed" as `notFound !== true`, but the lookup-error
// branch of killProcessByImageName returns neither flag, so a lookup that
// learned nothing was vouching for a sibling it never looked at. That suppressed
// a real elevated inference and dropped a genuine leftover.
test('a sibling whose lookup ERRORED does not vouch for a same-named path (#772)', async () => {
  const acOverlay = 'C:/Tools/Overlay.exe'
  const iracingOverlay = 'C:/UserApps/Overlay.exe'
  markExistingPath(acOverlay)
  markExistingPath(iracingOverlay)
  processNames.add('overlay.exe')
  // ac's lookup blows up, so it confirms nothing about anything.
  wmiLookupErrorPaths.add(normalizeRegistryKey(acOverlay))
  // iracing's finds no PIDs while the image is in the tasklist, which is exactly
  // what an elevated process with a null ExecutablePath looks like (#390).
  inaccessibleExecutablePathProcesses.add('overlay.exe')
  registerProcess(iracingOverlay, 'overlay.exe', '3333')

  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    appPaths: { acOverlay, iracingOverlay },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'acOverlay', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingOverlay', enabled: true }] }
        ]
      }
    }
  })

  await killLaunchedApps()

  // The elevated inference must survive: nothing established that the image in
  // the tasklist belongs to anything other than iracing's own invisible process.
  expect(unclosedProcesses.get('iracing:c:\\userapps\\overlay.exe')).toMatchObject({
    gameKey: 'iracing',
    reason: 'access_denied',
    elevated: true
  })
})

// Codex P2 on PR #818. A bare-name /IM confirmation says only that SOME process
// with that name exists, which may be the very process the other profile tracks
// by path, so it cannot establish that the path was empty. Only a path-scoped
// sibling at a different path can.
test('a curated /IM confirmation does not vouch for a tracked path (#772)', async () => {
  const iracingOverlay = 'C:/UserApps/Garage61 telemetry agent.exe'
  markExistingPath(iracingOverlay)
  processNames.add('garage61 telemetry agent.exe')
  // ac's curated /IM is denied: something by that name exists and is protected.
  accessDeniedImageNames.add('garage61 telemetry agent.exe')
  // iracing's tracked copy looks elevated-invisible, which is the same process.
  inaccessibleExecutablePathProcesses.add('garage61 telemetry agent.exe')
  registerProcess(iracingOverlay, 'garage61 telemetry agent.exe', '4444')

  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    appPaths: { iracingOverlay },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'garage61', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingOverlay', enabled: true }] }
        ]
      }
    }
  })

  await killLaunchedApps()

  // iracing must keep its leftover. Suppressing it would attribute the failure
  // to ac alone, which is the misattribution this whole PR exists to remove.
  expect(unclosedProcesses.get('iracing:c:\\userapps\\garage61 telemetry agent.exe')).toMatchObject(
    {
      gameKey: 'iracing',
      reason: 'access_denied'
    }
  )
})

// Codex P2 on PR #818. An attempt absent at lookup time but running by the
// post-kill recheck used to be both "failed" and "empty", and closedCount
// subtracts each once, so one attempt was deducted twice and the count could go
// negative once every attempt failed.
test('a same-named path that respawns before the recheck is only counted once (#772)', async () => {
  const acOverlay = 'C:/Tools/Overlay.exe'
  const iracingOverlay = 'C:/UserApps/Overlay.exe'
  markExistingPath(acOverlay)
  markExistingPath(iracingOverlay)
  processNames.add('overlay.exe')
  registerProcess(acOverlay, 'overlay.exe', '1111')
  registerProcess(iracingOverlay, 'overlay.exe', '2222')
  // ac is a real, confirmed sibling that fails to close.
  accessDeniedPids.add('1111')
  // iracing reports nothing pre-kill and is back by the recheck.
  pathsAppearingAfterKill.add(normalizeRegistryKey(iracingOverlay))

  const { killLaunchedApps } = await loadProcessModulesWithStore({
    appPaths: { acOverlay, iracingOverlay },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'acOverlay', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingOverlay', enabled: true }] }
        ]
      }
    }
  })

  const result = await killLaunchedApps()

  // Two attempts, both still running afterwards. Nothing closed, and nothing
  // deducted twice.
  expect(result.closedCount).toBe(0)
  expect(result.failedCount).toBe(2)
})

// CodeRabbit on PR #818, and the same mistake as its earlier finding one lookup
// later: findProcessIdsByExecutablePath returns zero PIDs both when nothing is
// there and when the lookup itself failed, so the count alone cannot tell those
// apart. Reading a failed POST-kill lookup as "empty" would suppress a real
// elevated leftover and subtract it from closedCount.
test('a FAILED post-kill lookup does not make a path count as empty (#772)', async () => {
  const acOverlay = 'C:/Tools/Overlay.exe'
  const iracingOverlay = 'C:/UserApps/Overlay.exe'
  markExistingPath(acOverlay)
  markExistingPath(iracingOverlay)
  processNames.add('overlay.exe')
  // ac is a genuinely confirmed sibling at a different path, and fails to close
  // so the image stays in the tasklist.
  registerProcess(acOverlay, 'overlay.exe', '1111')
  accessDeniedPids.add('1111')
  // iracing finds nothing pre-kill, then its recheck blows up.
  wmiPostKillLookupErrorPaths.add(normalizeRegistryKey(iracingOverlay))

  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    appPaths: { acOverlay, iracingOverlay },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'acOverlay', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingOverlay', enabled: true }] }
        ]
      }
    }
  })

  await killLaunchedApps()

  // Nothing established that iracing's path was empty, so the elevated
  // inference stands and its leftover is reported.
  expect(unclosedProcesses.get('iracing:c:\\userapps\\overlay.exe')).toMatchObject({
    gameKey: 'iracing',
    reason: 'access_denied'
  })
})

// Codex P2 on PR #818. When one profile curated-enables a utility and another
// tracks a same-named path, both targets are deliberately kept so neither loses
// coverage. If only the tracked instance is running, the /IM kill takes it down
// and the path attempt then finds nothing, so one process was reported as two.
test('an /IM kill that covered the only instance is not counted twice (#772)', async () => {
  const iracingPath = 'C:/UserApps/Garage61 telemetry agent.exe'
  markExistingPath(iracingPath)
  processNames.add('garage61 telemetry agent.exe')
  registerProcess(iracingPath, 'garage61 telemetry agent.exe', '8888')

  const { killLaunchedApps } = await loadProcessModulesWithStore({
    appPaths: { iracingPath },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'garage61', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingPath', enabled: true }] }
        ]
      }
    }
  })

  const result = await killLaunchedApps()

  // Both targets are still attempted, which is the point of keeping them.
  const killCalls = execFileCalls.filter((call) => call.command === 'taskkill')
  expect(killCalls.map((call) => call.args)).toEqual(
    expect.arrayContaining([['/IM', 'garage61 telemetry agent.exe', '/T', '/F']])
  )
  // But there was only ever one process.
  expect(result.closedCount).toBe(1)
  expect(result.failedCount).toBe(0)
})

// Companion to the /IM subsumption above, and the guard that keeps it from
// swallowing the earlier P2. A successful /IM is enough to say a same-named path
// attempt CLOSED NOTHING, but not that the path was EMPTY: here the /IM took
// down what it could while an elevated instance at iracing's path survived, so
// the leftover is real and must still be reported.
test('a successful /IM does not prove a same-named path was empty (#772)', async () => {
  const iracingPath = 'C:/UserApps/Garage61 telemetry agent.exe'
  markExistingPath(iracingPath)
  processNames.add('garage61 telemetry agent.exe')
  // /IM succeeds, but the image survives because one instance is protected.
  imageNamesSurvivingImageKill.add('garage61 telemetry agent.exe')
  // That survivor is iracing's, invisible to WMI the way elevated ones are.
  inaccessibleExecutablePathProcesses.add('garage61 telemetry agent.exe')
  registerProcess(iracingPath, 'garage61 telemetry agent.exe', '6666')

  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    appPaths: { iracingPath },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'garage61', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingPath', enabled: true }] }
        ]
      }
    }
  })

  await killLaunchedApps()

  expect(unclosedProcesses.get('iracing:c:\\userapps\\garage61 telemetry agent.exe')).toMatchObject(
    { gameKey: 'iracing', reason: 'access_denied' }
  )
})

test('a same-named path that is not running is not counted as closed (#772)', async () => {
  // The other half of the same finding. With ac's instance actually closing,
  // the image leaves the tasklist, which finalize reads as success for EVERY
  // attempt including iracing's empty one, so one app reported as two.
  const acOverlay = 'C:/Tools/Overlay.exe'
  const iracingOverlay = 'C:/UserApps/Overlay.exe'
  markExistingPath(acOverlay)
  markExistingPath(iracingOverlay)
  processNames.add('overlay.exe')
  processNamesGoneAfterKill.add('overlay.exe')
  registerProcess(acOverlay, 'overlay.exe', '1111')

  const { killLaunchedApps } = await loadProcessModulesWithStore({
    appPaths: { acOverlay, iracingOverlay },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'acOverlay', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingOverlay', enabled: true }] }
        ]
      }
    }
  })

  await expect(killLaunchedApps()).resolves.toMatchObject({
    success: true,
    closedCount: 1
  })
})

test('a curated utility with a configured path is closed once, by path (#772)', async () => {
  // Regression guard on the fix itself rather than on the original bug. The old
  // basename keying collapsed the curated-name target and the configured-path
  // target onto one Map key, so only the path-scoped kill ever ran. Keying by
  // identity separates them, and without a deliberate collapse this would issue
  // BOTH an /IM and a path-scoped kill for one app, closing it twice and
  // counting it twice.
  const garage61Path = 'C:/Tools/Garage61 telemetry agent.exe'
  markExistingPath(garage61Path)
  processNames.add('garage61 telemetry agent.exe')
  registerProcess(garage61Path, 'garage61 telemetry agent.exe', '9090')

  const { killLaunchedApps } = await loadProcessModulesWithStore({
    appPaths: { garage61: garage61Path },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    }
  })

  await expect(killLaunchedApps()).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  const killCalls = execFileCalls.filter((call) => call.command === 'taskkill')
  expect(killCalls).toHaveLength(1)
  // Path-scoped, so it cannot take down a same-named process from elsewhere.
  expect(killCalls[0].args).toEqual(['/PID', '9090', '/T', '/F'])
})

test('a coincidental basename does not collapse another profile away (#772)', async () => {
  // Raised by both review bots on PR #818 against the collapse above. Profile
  // `ac` enables the curated utility and configures no path for it; profile
  // `iracing` happens to track a freeform path whose basename is the same.
  // Those are two configurations, not one duplicate. Collapsing on the name
  // alone deleted `ac`'s target, which left the surviving path target looking
  // uniquely owned by `iracing` -- #772 reintroduced through its own fix -- and
  // silently dropped the /IM coverage `ac` had asked for.
  const iracingPath = 'C:/Other/Garage61 telemetry agent.exe'
  markExistingPath(iracingPath)
  processNames.add('garage61 telemetry agent.exe')
  registerProcess(iracingPath, 'garage61 telemetry agent.exe', '7777')

  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    appPaths: { iracingPath },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'garage61', enabled: true }] }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'iracingPath', enabled: true }] }
        ]
      }
    }
  })
  // Both must fail, or whichever succeeds first takes the image out of the
  // tasklist and the other is finalized as a success with nothing to attribute.
  accessDeniedImageNames.add('garage61 telemetry agent.exe')
  accessDeniedPids.add('7777')

  await killLaunchedApps()

  // Both survive: ac's curated /IM and iracing's path-scoped kill.
  const killCalls = execFileCalls.filter((call) => call.command === 'taskkill')
  expect(killCalls.map((call) => call.args)).toEqual(
    expect.arrayContaining([
      ['/IM', 'garage61 telemetry agent.exe', '/T', '/F'],
      ['/PID', '7777', '/T', '/F']
    ])
  )

  // And each is attributed to the profile that actually configured it, since
  // each has exactly one owner. Neither may be filed under the other's game,
  // and neither may end up unattributed.
  expect(unclosedProcesses.get('ac:garage61 telemetry agent.exe')).toMatchObject({
    gameKey: 'ac'
  })
  expect(unclosedProcesses.get('iracing:c:\\other\\garage61 telemetry agent.exe')).toMatchObject({
    gameKey: 'iracing'
  })
  expect(unclosedProcesses.has('iracing:garage61 telemetry agent.exe')).toBe(false)
  expect(unclosedProcesses.has('unknown:garage61 telemetry agent.exe')).toBe(false)
})

test('a path target covering only one of two owners does not collapse the name target (#772)', async () => {
  // Found by mutation, not by review: with the collapse condition weakened from
  // `every` to `some` the whole suite stayed green, which meant nothing pinned
  // the difference. This is the case that does.
  //
  // `ac` enables the curated utility AND tracks its executable; `iracing`
  // enables the same utility with no path of its own. The path target therefore
  // covers `ac` but not `iracing`, so it is not a duplicate of the name target
  // and cannot replace it: collapsing would leave `iracing` with no coverage at
  // all, since a path-scoped kill only ever touches that one file.
  const acPath = 'C:/Tools/Garage61 telemetry agent.exe'
  markExistingPath(acPath)
  processNames.add('garage61 telemetry agent.exe')
  registerProcess(acPath, 'garage61 telemetry agent.exe', '5555')

  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    appPaths: { acPath },
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          {
            id: 'default',
            name: 'Default',
            utilities: [
              { id: 'garage61', enabled: true },
              { id: 'acPath', enabled: true }
            ]
          }
        ]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default', utilities: [{ id: 'garage61', enabled: true }] }
        ]
      }
    }
  })
  accessDeniedImageNames.add('garage61 telemetry agent.exe')
  accessDeniedPids.add('5555')

  await killLaunchedApps()

  const killCalls = execFileCalls.filter((call) => call.command === 'taskkill')
  expect(killCalls.map((call) => call.args)).toEqual(
    expect.arrayContaining([
      ['/IM', 'garage61 telemetry agent.exe', '/T', '/F'],
      ['/PID', '5555', '/T', '/F']
    ])
  )

  // The name target is owned by both profiles, so it stays unattributed. The
  // path target is owned by `ac` alone, so it is attributed.
  expect(unclosedProcesses.get('unknown:garage61 telemetry agent.exe')).toMatchObject({
    gameKey: ''
  })
  expect(unclosedProcesses.get('ac:c:\\tools\\garage61 telemetry agent.exe')).toMatchObject({
    gameKey: 'ac'
  })
})

test('pruneUnclosedProcesses removes stale entries and keeps running entries', async () => {
  const { pruneUnclosedProcesses, unclosedProcesses } = await loadProcessModules()
  unclosedProcesses.set('ac:c:\\tools\\stale.exe', {
    path: 'C:/Tools/Stale.exe',
    name: 'Stale.exe',
    gameKey: 'ac',
    error: 'still running',
    reason: 'still_running',
    elevated: false
  })
  unclosedProcesses.set('ac:c:\\tools\\simhub.exe', {
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    error: 'access denied',
    reason: 'access_denied',
    elevated: true
  })

  // Takes a PATH predicate now (#674), which is the whole point: a leftover
  // used to be prunable only when its image NAME left the tasklist, so one
  // same-named stranger made it permanent.
  pruneUnclosedProcesses((appPath) => appPath === 'C:/Tools/SimHub.exe')

  expect(unclosedProcesses.has('ac:c:\\tools\\stale.exe')).toBe(false)
  expect(unclosedProcesses.get('ac:c:\\tools\\simhub.exe')).toMatchObject({
    path: 'C:/Tools/SimHub.exe',
    elevated: true
  })
})

test('killProfileApps skips game executable paths without issuing kill commands', async () => {
  markExistingPath('C:/Games/AssettoCorsa.exe')
  const { killProfileApps } = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' },
    appPaths: { acgame: 'C:/Games/AssettoCorsa.exe' }
  })
  processNames.add('assettocorsa.exe')

  await expect(
    killProfileApps('ac', killEntries('C:/Games/AssettoCorsa.exe'))
  ).resolves.toMatchObject({
    success: true,
    closedCount: 0,
    failedCount: 0
  })
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill' }),
      expect.objectContaining({ command: 'powershell.exe' })
    ])
  )
})

test('killProfileApps clears previous unclosed and running state after successful kill', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  const { killProfileApps, runningProcesses, unclosedProcesses } =
    await loadProcessModulesWithStore({
      appPaths: { simhub: 'C:/Tools/SimHub.exe' }
    })
  runningProcesses.set('c:\\tools\\simhub.exe', {
    process: { pid: 1234 } as never,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    isGame: false
  })
  unclosedProcesses.set('ac:c:\\tools\\simhub.exe', {
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    error: 'access denied',
    reason: 'access_denied',
    elevated: true
  })

  await expect(killProfileApps('ac', killEntries('C:/Tools/SimHub.exe'))).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill', args: ['/PID', '1234', '/T', '/F'] })
    ])
  )
  expect(unclosedProcesses.has('ac:c:\\tools\\simhub.exe')).toBe(false)
  expect(runningProcesses.has('c:\\tools\\simhub.exe')).toBe(false)
})

test('killProfileApps suppresses wrapper warnings for SimLauncher-initiated profile switch closes', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Tools/Cheat Engine.exe')
  processNames.add('cheat engine.exe')
  const { getRunningApps, killProfileApps, launchProfileApps, processNameMismatchWarnings } =
    await loadProcessModulesWithStore({
      profiles: {
        ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
      },
      appPaths: { customapp1: 'C:/Tools/Cheat Engine.exe' }
    })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/Cheat Engine.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise

  const killPromise = killProfileApps('ac', killEntries('C:/Tools/Cheat Engine.exe'))
  processNames.delete('cheat engine.exe')
  childHandlers.get('exit')?.()

  await expect(killPromise).resolves.toMatchObject({ success: true, failedCount: 0 })
  expect(processNameMismatchWarnings.size).toBe(0)
  await expect(getRunningApps()).resolves.not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: 'C:/Tools/Cheat Engine.exe',
        warning: expect.any(String)
      })
    ])
  )
})

test('killLaunchedApps uses plural message for multiple successful companion kills', async () => {
  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe', overlay: 'C:/Tools/Overlay.exe' }
  })
  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('C:/Tools/Overlay.exe')
  processNames.add('simhub.exe')
  processNames.add('overlay.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
  registerProcess('C:/Tools/Overlay.exe', 'overlay.exe', '5678')

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    message: 'Closed 2 companion apps.',
    closedCount: 2,
    failedCount: 0
  })
})

test('subscribeRunningApps returns initial snapshot and tracks subscriber', async () => {
  const { subscribeRunningApps } = await loadProcessModules()
  const webContents = createMockWebContents()

  const snapshot = await subscribeRunningApps(asWebContents(webContents))
  expect(snapshot.reason).toBe('initial')
  expect(snapshot.apps).toEqual([])
  expect(webContents.once).toHaveBeenCalledWith('destroyed', expect.any(Function))
})

test('publishRunningApps emits changed event to subscribers when state changes', async () => {
  const webContents = createMockWebContents()

  markExistingPath('C:/Games/AssettoCorsa.exe')
  const { subscribeRunningApps, publishRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
  })
  await subscribeRunningApps(asWebContents(webContents))

  // Change state: add a process
  processNames.add('assettocorsa.exe')

  await publishRunningApps('scan')

  expect(webContents.send).toHaveBeenCalledWith(
    'running-apps-changed',
    expect.objectContaining({
      reason: 'scan',
      apps: expect.arrayContaining([
        expect.objectContaining({ name: 'AssettoCorsa.exe', gameKey: 'ac', tracked: true })
      ])
    })
  )
})

test('publishRunningApps deduplicates emissions if snapshot is identical', async () => {
  const { subscribeRunningApps, publishRunningApps } = await loadProcessModules()
  const webContents = createMockWebContents()

  await subscribeRunningApps(asWebContents(webContents))
  webContents.send.mockClear()

  // No state change
  await publishRunningApps('scan')

  expect(webContents.send).not.toHaveBeenCalled()
})

// #673's state, end to end and from a cold start: no in-memory record of ever
// having launched anything (exactly what a restart leaves behind), a configured
// companion alive, and the game closed. The strip stays empty because
// `getTrackedRunningApps` still gates on adoption, which is #794's call and not
// this fix's; what changes is that the row is now told there is something to
// close. Before this, `subscribeRunningApps` could only ever answer "nothing".
test('the bootstrap snapshot reports closable companions with an empty strip (#673)', async () => {
  const { subscribeRunningApps, runningProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    gamePaths: { ac: 'C:/Games/acs.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  markExistingPath('C:/Games/acs.exe')
  markExistingPath('C:/Tools/SimHub.exe')
  // The companion is running; the game is NOT, so nothing adopts the key.
  processNames.add('simhub.exe')

  const snapshot = await subscribeRunningApps(asWebContents(createMockWebContents()))

  expect(runningProcesses.size).toBe(0)
  expect(snapshot.apps).toEqual([])
  expect(snapshot.closableGameKeys).toEqual(['ac'])
})

// The proving test for the refresh architecture: the control has to clear on
// its own when the companion exits, with no click and no relaunch. A per-click
// answer would pass every other test in this file and still leave a button that
// lies until the user interacts with it.
test('the closable set clears on its own once the companion exits (#673)', async () => {
  const webContents = createMockWebContents()
  const { subscribeRunningApps, publishRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')

  const snapshot = await subscribeRunningApps(asWebContents(webContents))
  expect(snapshot.closableGameKeys).toEqual(['ac'])

  webContents.send.mockClear()
  processNames.delete('simhub.exe')
  await publishRunningApps('scan')

  // Both halves matter. The payload must SAY the set is empty, and it must have
  // been sent at all: the app list was empty before and after, so the identical
  // -snapshot gate is what would otherwise swallow this tick and freeze the
  // control in its last state for the rest of the session.
  expect(webContents.send).toHaveBeenCalledWith(
    'running-apps-changed',
    expect.objectContaining({ reason: 'scan', apps: [], closableGameKeys: [] })
  )
})

test('concurrent launchProfileApps rejects with the active-launch message (#342)', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  // Start the first launch but do NOT fire 'spawn' yet so the launch sits in
  // its `activeLaunches.add(gameKey)` window. The second concurrent call must
  // be rejected with the active-launch message instead of beginning its own
  // launch pipeline.
  const firstLaunch = launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
  const secondResult = await launchProfileApps(sender, 'iracing', ['C:/Tools/SimHub.exe'])

  expect(secondResult).toEqual({
    success: false,
    error: 'Another profile is already launching.'
  })

  // Release the first launch so the test does not leak the active-launch flag.
  childHandlers.get('spawn')?.()
  await firstLaunch
})

// #716 review finding (inverse window): a plain launch-profile call landing
// while a relaunch/switch IPC handler is still in its pre-launch async window
// (its controller registered via registerActiveLaunch, but launchProfileApps
// not yet entered — so activeLaunches is still EMPTY) used to pass the
// activeLaunches gate and SELF-REGISTER for the same gameKey, evicting the
// handler's controller from the registry. Close Apps then aborted only the
// newer controller and the handler's sequence still proceeded. The gate must
// also count pre-registered controllers.
test('launchProfileApps is rejected while a foreign launch controller is pre-registered (#716)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps, registerActiveLaunch, unregisterActiveLaunch, abortActiveLaunches } =
    await loadProcessModules()

  // Models an IPC handler mid pre-launch window for the same game.
  const preRegistered = registerActiveLaunch('ac')

  try {
    await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toEqual({
      success: false,
      error: 'Another profile is already launching.'
    })

    // Nothing spawned, and the handler's controller was NOT evicted — a
    // Close Apps click still reaches it.
    expect(spawnCalls).toHaveLength(0)
    abortActiveLaunches('ac')
    expect(preRegistered.signal.aborted).toBe(true)
  } finally {
    unregisterActiveLaunch('ac', preRegistered)
  }
})

// Positive control for the gate above: the controller threaded through
// options IS the pre-registered one, so it must not block its own launch —
// otherwise the relaunch/switch handlers could never launch at all.
test('launchProfileApps with its own pre-registered controller via options is not self-blocked (#716)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps, registerActiveLaunch } = await loadProcessModules()

  const controller = registerActiveLaunch('ac')

  await expect(
    launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'], { controller })
  ).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })
})

test('rapid re-launch within the cooldown window returns the settling message (#342)', async () => {
  const dateNow = vi.spyOn(Date, 'now')

  dateNow.mockReturnValue(10_000)
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModules()

  // First launch succeeds; this sets launchBlockedUntil to now + 10000.
  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })

  // Advance only 2 seconds - still inside the post-launch cooldown.
  dateNow.mockReturnValue(12_000)
  markExistingPath('C:/Tools/Overlay.exe')
  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/Overlay.exe'])).resolves.toMatchObject({
    success: false,
    error: expect.stringMatching(/Launch is settling\. Try again in 8s\./)
  })

  dateNow.mockRestore()
})

// #875: the launch IPC handlers put this on every reply, and the renderer holds
// its lock for exactly this long, so it has to count down from the launch that
// armed it and stop at zero.
test('getLaunchSettleRemainingMs counts down the window a launch armed (#875)', async () => {
  const dateNow = vi.spyOn(Date, 'now')

  dateNow.mockReturnValue(10_000)
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps, getLaunchSettleRemainingMs } = await loadProcessModules()

  expect(getLaunchSettleRemainingMs()).toBe(0)
  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])

  expect(getLaunchSettleRemainingMs(12_500)).toBe(7_500)
  expect(getLaunchSettleRemainingMs(20_000)).toBe(0)
  expect(getLaunchSettleRemainingMs(25_000)).toBe(0)

  dateNow.mockRestore()
})

// #987 criterion 4: main pushes its launch state so a remounted game list can
// show a launch it did not start. Main's own settle deadline is the one pushed,
// as epoch ms, with the game that armed it: the renderer's settle lock carries
// the game, and a row tells its own settle from another game's by it.
test('a launch that started something pushes its start, its settle window and its end (#987)', async () => {
  const dateNow = vi.spyOn(Date, 'now')
  dateNow.mockReturnValue(10_000)
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModules()
  const launchState = await import('../../src/main/processes/launchState')
  const send = vi.fn()
  launchState.initLaunchState(send)

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])

  expect(send.mock.calls.map(([channel]) => channel)).toEqual([
    'launch-state-changed',
    'launch-state-changed',
    'launch-state-changed'
  ])
  expect(send.mock.calls.map(([, payload]) => payload)).toEqual([
    expect.objectContaining({ revision: 2, launchingGameKey: 'ac', settleUntil: null }),
    expect.objectContaining({
      revision: 3,
      launchingGameKey: 'ac',
      settleUntil: 20_000,
      settleGameKey: 'ac'
    }),
    expect.objectContaining({
      revision: 4,
      launchingGameKey: null,
      settleUntil: 20_000,
      settleGameKey: 'ac'
    })
  ])

  dateNow.mockRestore()
})

test('settleUntil is an epoch deadline 10 s after a launch that started something (#987)', async () => {
  const dateNow = vi.spyOn(Date, 'now')
  dateNow.mockReturnValue(1_700_000_000_000)
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps, getLaunchSettleRemainingMs } = await loadProcessModules()
  const { getMainLaunchState } = await import('../../src/main/processes/launchState')

  await launchProfileApps(sender, 'iracing', ['C:/Tools/SimHub.exe'])

  expect(getMainLaunchState()).toMatchObject({
    launchingGameKey: null,
    settleUntil: 1_700_000_010_000,
    settleGameKey: 'iracing'
  })
  // The refusal reads the same deadline the renderer is sent.
  expect(getLaunchSettleRemainingMs(1_700_000_004_000)).toBe(6_000)

  dateNow.mockRestore()
})

// The relaunch and switch handlers register their controller before their own
// scans (#716). From that moment the game is launching for every window, and
// the launch they then run under it is the same launch, not a second one.
test('a controller registered before the launch shows launching once, until the sequence ends (#987)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  const { launchProfileApps, registerActiveLaunch, unregisterActiveLaunch } =
    await loadProcessModules()
  const launchState = await import('../../src/main/processes/launchState')
  const send = vi.fn()
  launchState.initLaunchState(send)

  const controller = registerActiveLaunch('ac')
  expect(launchState.getMainLaunchState().launchingGameKey).toBe('ac')
  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'], { controller })
  unregisterActiveLaunch('ac', controller)

  // Nothing started, so no settle window: one push for the start, one for the end.
  expect(send.mock.calls.map(([, payload]) => payload)).toEqual([
    expect.objectContaining({ revision: 2, launchingGameKey: 'ac' }),
    expect.objectContaining({ revision: 3, launchingGameKey: null, settleUntil: null })
  ])
})

test('launchBlockedUntil is not set when no apps were actually launched (#342)', async () => {
  const dateNow = vi.spyOn(Date, 'now')

  dateNow.mockReturnValue(50_000)
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  const { launchProfileApps } = await loadProcessModules()

  // SimHub is already running so launchProfileApps short-circuits with
  // skippedCount=1, launchedCount=0 and never enters the launch loop.
  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 0,
    skippedCount: 1
  })

  // No cooldown should be active. If launchBlockedUntil had been set, the
  // next call would be rejected with the settling message; instead it
  // proceeds and reports "already running".
  dateNow.mockReturnValue(50_100)
  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 0,
    skippedCount: 1
  })

  dateNow.mockRestore()
})

// #670: a kill mid-sequence used to only stop what was already running — the
// launch loop kept going and spawned the remaining profile apps regardless,
// ending in a success toast for apps the user had just asked to close.
test('killLaunchedApps mid-sequence cancels the launch loop before remaining apps spawn (#670)', async () => {
  markExistingPath('C:/Tools/App1.exe')
  markExistingPath('C:/Tools/App2.exe')
  markExistingPath('C:/Tools/App3.exe')
  storeData.launchDelayMs = 5000
  const { launchProfileApps, killLaunchedApps } = await loadProcessModules()

  const launchPromise = launchProfileApps(sender, 'ac', [
    'C:/Tools/App1.exe',
    'C:/Tools/App2.exe',
    'C:/Tools/App3.exe'
  ])

  // Let App1 spawn and the loop reach its (real, 5s) inter-app delay before
  // the kill lands, proving the abort interrupts THIS wait rather than
  // merely preventing a future one.
  await flushMicrotasks()

  const killResult = await killLaunchedApps('ac')
  const launchResult = await launchPromise

  expect(spawnCalls.map((call) => call.appPath)).toEqual(['C:/Tools/App1.exe'])
  expect(launchResult).toMatchObject({
    success: false,
    cancelled: true,
    launchedCount: 1
  })
  expect(killResult.success).toBe(true)
  expect(killResult.closedCount).toBe(1)
})

test('killProfileApps mid-sequence also cancels the launch loop before remaining apps spawn (#670)', async () => {
  markExistingPath('C:/Tools/App1.exe')
  markExistingPath('C:/Tools/App2.exe')
  storeData.launchDelayMs = 5000
  const { launchProfileApps, killProfileApps } = await loadProcessModulesWithStore({
    appPaths: { customapp1: 'C:/Tools/App1.exe', customapp2: 'C:/Tools/App2.exe' }
  })

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/App1.exe', 'C:/Tools/App2.exe'])
  await flushMicrotasks()

  await killProfileApps('ac', killEntries('C:/Tools/App1.exe'))
  const launchResult = await launchPromise

  expect(spawnCalls.map((call) => call.appPath)).toEqual(['C:/Tools/App1.exe'])
  expect(launchResult).toMatchObject({ success: false, cancelled: true, launchedCount: 1 })
})

test('two concurrent Close Apps clicks during the same sequence do not throw (idempotent abort, #670)', async () => {
  markExistingPath('C:/Tools/App1.exe')
  markExistingPath('C:/Tools/App2.exe')
  storeData.launchDelayMs = 5000
  const { launchProfileApps, killLaunchedApps } = await loadProcessModules()

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/App1.exe', 'C:/Tools/App2.exe'])
  await flushMicrotasks()

  const [firstKill, secondKill] = await Promise.all([
    killLaunchedApps('ac'),
    killLaunchedApps('ac')
  ])
  const launchResult = await launchPromise

  expect(firstKill.success).toBe(true)
  expect(secondKill.success).toBe(true)
  expect(launchResult).toMatchObject({ success: false, cancelled: true, launchedCount: 1 })
  // App2 must never have spawned, regardless of the double kill.
  expect(spawnCalls.map((call) => call.appPath)).toEqual(['C:/Tools/App1.exe'])
})

test('Close Apps clicked again after the sequence already ended is a clean no-op (#670)', async () => {
  markExistingPath('C:/Tools/App1.exe')
  markExistingPath('C:/Tools/App2.exe')
  storeData.launchDelayMs = 5000
  const { launchProfileApps, killLaunchedApps } = await loadProcessModules()

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/App1.exe', 'C:/Tools/App2.exe'])
  await flushMicrotasks()

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({ success: true, closedCount: 1 })
  await expect(launchPromise).resolves.toMatchObject({ cancelled: true })

  // The in-flight sequence's controller was already unregistered when it
  // ended above — this must find nothing to abort and resolve cleanly, not
  // throw (#670).
  await expect(killLaunchedApps('ac')).resolves.toMatchObject({ success: true, closedCount: 0 })
})

test('a fresh launch for the same gameKey after a cancelled one proceeds normally (#670)', async () => {
  const dateNow = vi.spyOn(Date, 'now')
  dateNow.mockReturnValue(0)

  markExistingPath('C:/Tools/App1.exe')
  markExistingPath('C:/Tools/App2.exe')
  markExistingPath('C:/Tools/App3.exe')
  storeData.launchDelayMs = 5000
  const { launchProfileApps, killLaunchedApps } = await loadProcessModules()

  const firstLaunch = launchProfileApps(sender, 'ac', ['C:/Tools/App1.exe', 'C:/Tools/App2.exe'])
  await flushMicrotasks()
  await killLaunchedApps('ac')
  await expect(firstLaunch).resolves.toMatchObject({ cancelled: true, launchedCount: 1 })

  // Past the post-launch cooldown (#342), with a fresh controller for the
  // same gameKey — must launch normally, not inherit the previous
  // cancellation's aborted signal (#670).
  dateNow.mockReturnValue(20_000)
  storeData.launchDelayMs = 0
  const secondResult = await launchProfileApps(sender, 'ac', ['C:/Tools/App3.exe'])

  expect(secondResult.success).toBe(true)
  expect(secondResult.launchedCount).toBe(1)
  expect(secondResult.cancelled).toBeUndefined()
  expect(spawnCalls.map((call) => call.appPath)).toEqual(['C:/Tools/App1.exe', 'C:/Tools/App3.exe'])

  dateNow.mockRestore()
})

// killProfileApps must signal the in-flight launch BEFORE its own tasklist
// scan — that await can be slow, and a launch loop sitting in a short
// inter-app wait would otherwise spawn its next app past the kill's snapshot
// (#670 Codex P2). The blocked tasklist read below models the slow scan: the
// launch must still resolve cancelled while the kill is stuck in it.
test('killProfileApps aborts the launch before waiting on its tasklist scan (#670)', async () => {
  markExistingPath('C:/Tools/App1.exe')
  markExistingPath('C:/Tools/App2.exe')
  storeData.launchDelayMs = 5000
  const { launchProfileApps, killProfileApps } = await loadProcessModulesWithStore({
    appPaths: { customapp1: 'C:/Tools/App1.exe', customapp2: 'C:/Tools/App2.exe' }
  })

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/App1.exe', 'C:/Tools/App2.exe'])
  await flushMicrotasks()

  // Arm AFTER the launch's own scan: only the kill's entry scan is delayed.
  let releaseTasklistRead: () => void = () => {}
  tasklistReadBlocker = new Promise((resolve) => (releaseTasklistRead = resolve))

  const killPromise = killProfileApps('ac', killEntries('C:/Tools/App1.exe'))
  // The abort fired in killProfileApps' synchronous prefix, so the launch
  // resolves cancelled even though the kill is still stuck in its scan.
  await expect(launchPromise).resolves.toMatchObject({ cancelled: true, launchedCount: 1 })
  expect(spawnCalls.map((call) => call.appPath)).toEqual(['C:/Tools/App1.exe'])

  releaseTasklistRead()
  await killPromise
})

// The abort can land while spawnDetachedApp is still in its async pre-spawn
// probe (PE subsystem read). The kill's snapshot can't include a process that
// hasn't spawned yet — spawning after the abort would leave an app running
// that the user just closed (#670 Codex P1). The signal is re-checked right
// before spawn(), with no await in between.
test('spawnDetachedApp does not spawn when the abort landed during its pre-spawn probe (#670)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { spawnDetachedApp } = await loadProcessModules()

  const controller = new AbortController()
  controller.abort()

  const result = await spawnDetachedApp(
    sender,
    'ac',
    { key: 'simhub', path: 'C:/Tools/SimHub.exe' },
    undefined,
    controller.signal
  )

  expect(result).toEqual({ status: 'cancelled', appPath: 'C:/Tools/SimHub.exe' })
  expect(spawnCalls).toEqual([])
})

// A kill landing during the pre-loop prep (the tasklist scan await) must be
// reported as cancelled by the early-return paths too — an "All profile
// applications are already running." success toast right after the user's
// Close Apps click would contradict what they just did (#670 review finding).
test('a kill landing during launch prep reports cancelled, not success (#670)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  const { launchProfileApps, killLaunchedApps } = await loadProcessModules()

  // launchProfileApps suspends on the tasklist read; the kill's abort fires
  // synchronously before that continuation runs.
  const launch = launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
  await killLaunchedApps('ac')

  await expect(launch).resolves.toMatchObject({ cancelled: true, success: false })
})

// The launch guard + abort registration are armed before any prep work (store
// read, tasklist scan, path checks). A throw during that prep must still
// release both via the finally — otherwise every future launch is permanently
// blocked behind the stale activeLaunches entry (#670 review finding).
test('a throw during launch prep releases the launch guard instead of wedging it (#670)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps } = await loadProcessModules()

  storeReadShouldThrow = true
  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).rejects.toThrow(
    'store corrupted'
  )

  // The next launch must proceed normally — NOT "Another profile is already
  // launching." from a leaked guard entry.
  storeReadShouldThrow = false
  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })
})

// Abort-point sweep (#670): the "nothing spawns after a kill's abort"
// invariant, exercised through the real launch sequence. Each row parks the
// launch at one suspension point, lands the abort while it is provably parked
// there, and asserts nothing further spawned.
//
// Since #715 the rows are no longer the enforcement. The invariant lives in
// spawnUnlessAborted, which re-reads the signal in the same synchronous block
// as spawn(), so a suspension point with no row of its own is covered anyway —
// which is the whole point, because the five #714 findings were all a
// suspension point nobody had thought to add a check for. What these rows still
// buy is end-to-end evidence that the primitive is actually reached through the
// launch path (remove its check and all of them fail), and that the launch
// REPORTS an abort at each point the way the user is told it does. So a new
// await does not need a row; a new user-visible cancellation path does.
// The structural half of the guarantee is in tests/main/guardedStart.test.ts.
// (The post-spawn EACCES elevation handoff is the one abortable point this
// table can't reach — it has its own test right below.)
const abortPointSweep: {
  point: string
  launchDelayMs: number
  arm: () => { release: () => void; consumed: () => boolean } | null
  spawnsBeforeAbort: number
  launchedCount: number
}[] = [
  {
    point: 'pre-loop tasklist scan',
    launchDelayMs: 0,
    arm: () => {
      let release: () => void = () => {}
      tasklistReadBlocker = new Promise((resolve) => (release = resolve))
      return { release, consumed: () => tasklistReadBlocker === null }
    },
    spawnsBeforeAbort: 0,
    launchedCount: 0
  },
  {
    point: "first app's pre-spawn console probe",
    launchDelayMs: 0,
    arm: () => {
      let release: () => void = () => {}
      consoleProbeBlocker = { atCall: 1, promise: new Promise((resolve) => (release = resolve)) }
      return { release, consumed: () => consoleProbeBlocker === null }
    },
    spawnsBeforeAbort: 0,
    launchedCount: 0
  },
  {
    point: "second app's pre-spawn console probe",
    launchDelayMs: 0,
    arm: () => {
      let release: () => void = () => {}
      consoleProbeBlocker = { atCall: 2, promise: new Promise((resolve) => (release = resolve)) }
      return { release, consumed: () => consoleProbeBlocker === null }
    },
    spawnsBeforeAbort: 1,
    launchedCount: 1
  },
  {
    point: 'inter-app delay wait',
    launchDelayMs: 5000,
    // The real (unmocked) wait() is abortable by design — the kill's abort
    // itself releases this point, so there is nothing to arm.
    arm: () => null,
    spawnsBeforeAbort: 1,
    launchedCount: 1
  }
]

test.each(abortPointSweep)(
  'no app spawns after an abort landing during the $point (#670)',
  async ({ launchDelayMs, arm, spawnsBeforeAbort, launchedCount }) => {
    markExistingPath('C:/Tools/App1.exe')
    markExistingPath('C:/Tools/App2.exe')
    storeData.launchDelayMs = launchDelayMs
    const { launchProfileApps, killLaunchedApps } = await loadProcessModules()

    const blocker = arm()
    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/App1.exe',
      'C:/Tools/App2.exe'
    ])
    await flushMicrotasks()

    // Prove the launch is parked at the swept point before aborting: the armed
    // blocker was consumed (so the point still exists in the launch path — a
    // refactor that removes it must fail here, not pass vacuously) and only
    // the spawns from BEFORE the point have landed.
    if (blocker) {
      expect(blocker.consumed()).toBe(true)
    }
    expect(spawnCalls.length).toBe(spawnsBeforeAbort)

    await killLaunchedApps('ac')
    blocker?.release()

    await expect(launchPromise).resolves.toMatchObject({
      success: false,
      cancelled: true,
      launchedCount
    })
    // The invariant under sweep: after the abort, not one more spawn.
    expect(spawnCalls.length).toBe(spawnsBeforeAbort)
  }
)

// The loop-top check is about promptness, not prevention (#715): the guarded
// start already makes it impossible for the app below to spawn. What it buys is
// that a cancelled launch does not first walk into spawnDetachedApp and pay an
// unbounded PE-subsystem probe for an app it will never start — while holding
// the process-wide launch guard that every window's Launch waits on (Codex P2
// on #828). Asserted on the probe count, because that is the cost, and because
// a check no test can distinguish from its own absence is decoration.
test('a cancelled launch does not probe the app it will never start (#715)', async () => {
  markExistingPath('C:/Tools/App1.exe')
  markExistingPath('C:/Tools/App2.exe')
  storeData.launchDelayMs = 5000
  const { launchProfileApps, killLaunchedApps } = await loadProcessModules()

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/App1.exe', 'C:/Tools/App2.exe'])
  await flushMicrotasks()
  // App1 has spawned and the loop is parked on the inter-app wait, which the
  // abort below releases.
  expect(spawnCalls.length).toBe(1)
  expect(consoleProbeCallCount).toBe(1)

  await killLaunchedApps('ac')

  await expect(launchPromise).resolves.toMatchObject({ cancelled: true, launchedCount: 1 })
  expect(spawnCalls.length).toBe(1)
  // The point: App2 was never probed, not merely never spawned.
  expect(consoleProbeCallCount).toBe(1)
})

// The abort can also land AFTER spawn() was attempted: the child fails with
// EACCES (asynchronously, some time after spawn returns) and the error handler
// hands off to an elevated launch — which would pop a UAC prompt right after
// the user's Close Apps click and start an elevated app the kill's snapshot
// can never include (and that SimLauncher cannot close). The handoff must
// re-check the signal and report the attempt as cancelled instead (#670).
test('an EACCES elevation handoff arriving after the abort does not launch elevated (#670)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }
  const { spawnDetachedApp } = await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const controller = new AbortController()
  const resultPromise = spawnDetachedApp(
    sender,
    'ac',
    { key: 'simhub', path: 'C:/Tools/SimHub.exe' },
    undefined,
    controller.signal
  )
  // Let the pre-spawn probe resolve and spawn() run — the child's handlers are
  // registered but no event has fired yet.
  await flushMicrotasks()

  // The abort lands in the window between spawn() and the error event.
  controller.abort()
  childHandlers.get('error')!(makeAccessDeniedError())

  await expect(resultPromise).resolves.toEqual({
    status: 'cancelled',
    appPath: 'C:/Tools/SimHub.exe'
  })
  // The elevated relaunch (powershell Start-Process -Verb RunAs) must never fire.
  expect(execFileCalls.filter((call) => call.command === 'powershell.exe')).toEqual([])
})

// Sets up spawnDetachedApp parked in a PENDING UAC handoff: the child fails
// with EACCES, launchElevated starts, and the powershell callback is held so
// the test controls when (and how) the handoff concludes (#670 Codex P2).
async function startPendingElevationHandoff() {
  markExistingPath('C:/Tools/SimHub.exe')
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }
  const { spawnDetachedApp } = await loadProcessModules()
  const childProcessModule = vi.mocked(await import('child_process'))
  childProcessModule.spawn.mockReturnValueOnce(child as never)

  let concludeHandoff: (error: Error | null) => void = () => {}
  const elevationHostKill = vi.fn()
  childProcessModule.execFile.mockImplementationOnce(((
    _command: string,
    _args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ) => {
    concludeHandoff = (error) => callback(error, '', '')
    return { kill: elevationHostKill }
  }) as never)

  const controller = new AbortController()
  const resultPromise = spawnDetachedApp(
    sender,
    'ac',
    { key: 'simhub', path: 'C:/Tools/SimHub.exe' },
    undefined,
    controller.signal
  )
  await flushMicrotasks()
  // EACCES arrives with the signal still clean → the handoff starts and parks
  // on the held powershell callback.
  childHandlers.get('error')!(makeAccessDeniedError())
  await flushMicrotasks()

  return { resultPromise, controller, concludeHandoff, elevationHostKill }
}

// The abort can land while the UAC handoff itself is pending: the consent
// prompt sits on screen until the user answers, so this window is wide. The
// abort unblocks the sequence at once (#670 Codex P2), and that is ALL it does.
// It used to kill the host as well, which handed every pending prompt of the
// sequence to whichever abort came first, untracked profiles and retained slots
// alike, and bypassed the rule each canceller applies (#873). Whether the host
// dies is now the cancel's decision, so a No answered after the abort is the
// user's real answer to a live prompt and is logged as one.
test('an abort during the pending UAC handoff stops waiting without killing the host (#873)', async () => {
  const { resultPromise, controller, concludeHandoff, elevationHostKill } =
    await startPendingElevationHandoff()

  controller.abort()
  expect(elevationHostKill).not.toHaveBeenCalled()
  await expect(resultPromise).resolves.toMatchObject({
    status: 'elevated',
    confirmed: false,
    appPath: 'C:/Tools/SimHub.exe'
  })

  concludeHandoff(new Error('the user declined'))
  const launchLogLines = appErrorLogFsMock.appendFileSync.mock.calls.map((call) => String(call[1]))
  expect(launchLogLines.filter((line) => line.includes('as administrator'))).toHaveLength(1)
})

// If the user accepts the UAC prompt before the host kill takes effect, the
// elevated app IS running — the result must say so (status 'elevated'), not
// pretend the cancellation prevented it (#670 Codex P2).
test('a UAC handoff accepted despite the abort still reports elevated (#670)', async () => {
  const { resultPromise, controller, concludeHandoff } = await startPendingElevationHandoff()

  controller.abort()
  concludeHandoff(null)

  await expect(resultPromise).resolves.toMatchObject({
    status: 'elevated',
    appPath: 'C:/Tools/SimHub.exe'
  })
})

// Sequence-level honesty: elevated apps that completed their handoff survive
// the kill (SimLauncher cannot close them) — the cancellation toast must name
// them instead of implying everything was closed (#670 Codex P2).
test('the cancellation message names elevated apps the kill cannot close (#670)', async () => {
  markExistingPath('C:/Tools/App1.exe')
  markExistingPath('C:/Tools/App2.exe')
  storeData.launchDelayMs = 5000
  const { launchProfileApps, killLaunchedApps } = await loadProcessModules()
  // App1's spawn fails EACCES; the default execFile mock resolves the
  // powershell handoff immediately as success → status 'elevated'.
  spawnErrors.set('C:/Tools/App1.exe', makeAccessDeniedError())

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/App1.exe', 'C:/Tools/App2.exe'])
  await flushMicrotasks()
  await killLaunchedApps('ac')

  await expect(launchPromise).resolves.toMatchObject({
    success: false,
    cancelled: true,
    elevatedCount: 1,
    message:
      'Launch cancelled: closed apps instead. One app started with administrator permission and cannot be closed from here.'
  })
})

test('killLaunchedApps skips entries flagged as isGame (#343)', async () => {
  markExistingPath('C:/Games/AssettoCorsa.exe')
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('assettocorsa.exe')
  processNames.add('simhub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
  registerProcess('C:/Games/AssettoCorsa.exe', 'assettocorsa.exe', '9999')
  const { killLaunchedApps, runningProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  runningProcesses.set('c:\\games\\assettocorsa.exe', {
    process: { pid: 9999 } as never,
    path: 'C:/Games/AssettoCorsa.exe',
    name: 'AssettoCorsa.exe',
    gameKey: 'ac',
    isGame: true
  })
  runningProcesses.set('c:\\tools\\simhub.exe', {
    process: { pid: 4321 } as never,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    isGame: false
  })

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  // The companion app was killed via /PID 4321, the game executable's PID 9999
  // must never appear in any taskkill call (whether /PID or /IM).
  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill', args: ['/PID', '4321', '/T', '/F'] })
    ])
  )
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill', args: ['/PID', '9999', '/T', '/F'] })
    ])
  )
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'taskkill',
        args: ['/IM', 'assettocorsa.exe', '/T', '/F']
      })
    ])
  )
})

test('killLaunchedApps closing game A keeps game B same-named companion tracked (#677)', async () => {
  // End-to-end sibling of the direct finalize #677 test, through the caller and
  // its gameKey filter: two games each launched a companion named telemetry.exe
  // from different paths. Closing game A's apps must kill only A's process and
  // leave game B's still-alive companion tracked (ChildProcess handle intact) —
  // the gameKey filter keeps B a non-target, and finalize must not prune it by
  // shared basename.
  markExistingPath('C:/GameA/telemetry.exe')
  markExistingPath('C:/GameB/telemetry.exe')
  processNames.add('telemetry.exe')
  registerProcess('C:/GameA/telemetry.exe', 'telemetry.exe', '1111')
  registerProcess('C:/GameB/telemetry.exe', 'telemetry.exe', '2222')

  const { killLaunchedApps, runningProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' },
    appPaths: {}
  })

  runningProcesses.set('c:\\gamea\\telemetry.exe', {
    process: { pid: 1111 } as never,
    path: 'C:/GameA/telemetry.exe',
    name: 'telemetry.exe',
    gameKey: 'ac',
    isGame: false
  })
  runningProcesses.set('c:\\gameb\\telemetry.exe', {
    process: { pid: 2222 } as never,
    path: 'C:/GameB/telemetry.exe',
    name: 'telemetry.exe',
    gameKey: 'iracing',
    isGame: false
  })

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  // A pruned; B (different game, different path) stays tracked.
  expect(runningProcesses.has('c:\\gamea\\telemetry.exe')).toBe(false)
  expect(runningProcesses.has('c:\\gameb\\telemetry.exe')).toBe(true)
  // B's PID must never be taskkilled: the gameKey filter kept it a non-target,
  // so B is spared as a target AND not clobbered by finalize's name arm.
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill', args: ['/PID', '2222', '/T', '/F'] })
    ])
  )
})

test('killLaunchedApps should kill tracked utility processes (#350)', async () => {
  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    }
  })
  processNames.add('garage61 telemetry agent.exe')

  // The utility companion is registered under garage61 with no full path, so
  // killProcessByImageName follows the /IM fallback and the tasklist mock
  // drops the image on success.
  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'taskkill',
        args: ['/IM', 'garage61 telemetry agent.exe', '/T', '/F']
      })
    ])
  )
})

test('killLaunchedApps should skip game processes during kill (#350)', async () => {
  markExistingPath('C:/Games/AssettoCorsa.exe')
  processNames.add('assettocorsa.exe')
  const { killLaunchedApps, runningProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
  })
  runningProcesses.set('c:\\games\\assettocorsa.exe', {
    process: { pid: 9999 } as never,
    path: 'C:/Games/AssettoCorsa.exe',
    name: 'AssettoCorsa.exe',
    gameKey: 'ac',
    isGame: true
  })

  // The only running process is the game itself - because it's flagged
  // isGame: true, killLaunchedApps must produce a no-op result with no
  // taskkill calls and no game-exe /IM fallback.
  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 0,
    failedCount: 0
  })
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill', args: expect.arrayContaining(['/PID']) })
    ])
  )
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'taskkill',
        args: expect.arrayContaining(['/IM', 'assettocorsa.exe'])
      })
    ])
  )
})

test('launchProfileApps skips a tracked wrapper child on subsequent launch (#314, #345)', async () => {
  const dateNow = vi.spyOn(Date, 'now')
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  dateNow.mockReturnValue(1000)
  markExistingPath('C:/Program Files/Cheat Engine/Cheat Engine.exe')
  markExistingPath('C:/Program Files/Cheat Engine/cheatengine-x86_64-sse4-avx2.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          {
            id: 'default',
            name: 'Default',
            trackedProcessPaths: ['C:/Program Files/Cheat Engine/cheatengine-x86_64-sse4-avx2.exe']
          }
        ]
      }
    },
    appPaths: { customapp1: 'C:/Program Files/Cheat Engine/Cheat Engine.exe' }
  })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  // First launch: the wrapper exits but spawns the tracked child process
  // configured under `trackedProcessPaths`. This is the #314 Cheat Engine
  // scenario: the configured exe name disappears from tasklist while a
  // differently-named child remains alive.
  const firstLaunch = launchProfileApps(sender, 'ac', [
    'C:/Program Files/Cheat Engine/Cheat Engine.exe'
  ])
  childHandlers.get('spawn')?.()
  await firstLaunch
  processNames.delete('cheat engine.exe')
  processNames.add('cheatengine-x86_64-sse4-avx2.exe')
  childHandlers.get('exit')?.()

  // Advance past the 10s post-launch cooldown window before the second call.
  dateNow.mockReturnValue(20_000)

  // Regression for #314: the tracked child path must be skipped by
  // `isRunningExePath` because its image name IS in processNames. The
  // wrapper exe's image name is gone from tasklist, so production may still
  // attempt to relaunch it; this test asserts the contract that matters -
  // the tracked child is NOT relaunched.
  const spawnCallCountBefore = spawnCalls.length
  const secondResult = await launchProfileApps(sender, 'ac', [
    'C:/Program Files/Cheat Engine/cheatengine-x86_64-sse4-avx2.exe'
  ])
  expect(secondResult).toMatchObject({
    success: true,
    launchedCount: 0,
    skippedCount: 1,
    message: 'All profile applications are already running.'
  })
  expect(spawnCalls.length).toBe(spawnCallCountBefore)

  dateNow.mockRestore()
})

test('finalize keeps stale-only attempts closed when image is gone (staleTask predicate, #326, #345)', async () => {
  // Isolates the `staleTask !== true` predicate at kill.ts:362. The other
  // two predicates of isElevatedInconclusive must stay TRUE so the staleTask
  // check is the only thing keeping it false:
  //   1. attempt.notFound === true                       <- stale taskkill error
  //   2. attempt.staleTask !== true                      <- THE PREDICATE under test
  //   3. processNamesAfterKill.has(attempt.processName)  <- image must still be in tasklist
  //
  // We use `processNamesGoneAfterKill` (NOT `processNamesGoneAfterWmiLookup`)
  // so the post-kill WMI lookup returns 0 PIDs while leaving `simhub.exe` in
  // `processNames`. That keeps predicate #3 true. If the production code
  // regressed `staleTask !== true` to `staleTask === true` or removed it,
  // isElevatedInconclusive would flip true and this test would fail because
  // the attempt would be registered as unclosed/elevated.
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '4321')
  staleTaskkillPids.add('4321')
  processNamesGoneAfterKill.add('simhub.exe')

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0,
    failures: []
  })
  expect(unclosedProcesses.has('ac:c:\\tools\\simhub.exe')).toBe(false)
})

test('killLaunchedApps non-full-path utility companion with replacement is reported unclosed (#326, #345)', async () => {
  // When a utility companion is killed by image name (no full path) and a
  // replacement process with the same name appears in tasklist on the
  // recheck, finalizeKillAttempts must mark it as still_running. This
  // covers the image-name-only branch of the elevated/replacement check.
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    }
  })
  processNames.add('garage61 telemetry agent.exe')
  // The taskkill /IM mock deletes the image from processNames on success,
  // so to model "replacement is alive on recheck" we use accessDeniedImageNames
  // to make taskkill fail and leave the image in tasklist.
  accessDeniedImageNames.add('garage61 telemetry agent.exe')

  const result = await killLaunchedApps('ac')
  expect(result).toMatchObject({
    success: false,
    closedCount: 0,
    failedCount: 1,
    failures: [
      expect.objectContaining({
        appPath: 'Garage61 telemetry agent.exe',
        reason: 'access_denied'
      })
    ]
  })
  expect(unclosedProcesses.get('ac:garage61 telemetry agent.exe')).toMatchObject({
    reason: 'access_denied',
    elevated: true
  })
})

test('WMI returning 0 PIDs after taskkill is treated as closed (genuine exit) (#352)', async () => {
  // Negative test for the elevated-process recovery path: when the initial
  // WMI lookup yields 0 PIDs AND the post-kill recheck also yields 0 PIDs
  // AND the image is gone from tasklist, the kill must succeed - no
  // unclosed/elevated entry should be registered.
  markExistingPath('C:/Tools/SimHub.exe')
  processNames.add('simhub.exe')
  inaccessibleExecutablePathProcesses.add('simhub.exe')
  processNamesGoneAfterWmiLookup.add('simhub.exe')
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0,
    failures: []
  })
  expect(unclosedProcesses.has('ac:c:\\tools\\simhub.exe')).toBe(false)
  // Critically: no taskkill /PID call should have run for this companion -
  // the WMI lookup returned 0 PIDs so the elevated/exited branch was taken.
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill', args: expect.arrayContaining(['/PID']) })
    ])
  )
})

// #674, the kill half: the false "it must be running as administrator".
//
// A path-scoped kill correctly finds nothing at the configured path, but the
// post-kill tasklist still shows the IMAGE, because something unrelated on the
// system runs an exe with the same name. The pre-#674 code could not tell that
// from #390's elevated-invisible process and blamed elevation, leaving a
// leftover the user could not clear. In the field repro the "leftover SimHub"
// was 20 ambient `cmd.exe` processes.
test('a surviving same-named process at another path is not reported as elevated (#674)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  // The collider: same image name, readable, somewhere else entirely. It is
  // still in the tasklist after the kill, which is what created the ambiguity.
  registerProcess('C:/Other/SimHub.exe', 'simhub.exe', '4321')
  processNames.add('simhub.exe')
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 0,
    failedCount: 0,
    failures: []
  })
  expect(unclosedProcesses.has('ac:c:\\tools\\simhub.exe')).toBe(false)
})

// #390 MUST NOT REGRESS, and this is the test that decides whether the fix
// above widened the query or just inverted a predicate. The setup is identical
// except that the survivor's path is unreadable in an interactive session,
// which is exactly what a process running at higher integrity looks like. That
// is genuinely undecidable, so the elevated leftover has to stay.
test('a surviving same-named process with no readable path still reports elevated (#390)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  registerHiddenProcess('simhub.exe', '4321')
  processNames.add('simhub.exe')
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: false,
    failedCount: 1
  })
  expect(unclosedProcesses.get('ac:c:\\tools\\simhub.exe')).toMatchObject({
    reason: 'access_denied',
    elevated: true
  })
})

// The free half of the discriminator, on the kill path. Session 0 is the
// non-interactive services session, so it cannot be the companion the user
// launched — an unreadable path is still decidable there, and on a real machine
// that covers 170 of the 187 processes WMI will not disclose a path for.
test('a surviving same-named service in session 0 is not reported as elevated (#674)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  registerHiddenProcess('simhub.exe', '4321', 0)
  processNames.add('simhub.exe')
  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 0,
    failedCount: 0
  })
  expect(unclosedProcesses.has('ac:c:\\tools\\simhub.exe')).toBe(false)
})

// The cost rule, mirrored from the launch half: a close where everything asked
// for actually died leaves no image in the post-kill tasklist, so no path needs
// discriminating and no enumeration runs. Without this the fix would add a
// PowerShell spawn to every Close Apps click.
test('a close with nothing surviving runs no enumeration at all (#674)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  processNames.add('simhub.exe')
  processNamesGoneAfterKill.add('simhub.exe')
  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  await killLaunchedApps('ac')

  const enumerations = execFileCalls.filter(
    (call) =>
      call.command === 'powershell.exe' &&
      typeof (call.options.env as Record<string, string> | undefined)
        ?.SIMLAUNCHER_TARGET_PROCESS_NAMES === 'string'
  )
  expect(enumerations).toHaveLength(0)
})

// The closable set answers "would Close Apps do anything?", so a
// same-named stranger must not make it say yes — that would offer the user an
// action that closes nothing (#674, pre-wiring for #673). Deliberately MORE
// precise than killLaunchedApps' own scheduling, which stays name-gated
// because attempting a doomed path-scoped kill is harmless.
test('the closable set is false when only a same-named stranger runs (#674)', async () => {
  const { collectRunningAppsSnapshot, runningProcesses } = await loadProcessModules()
  registerProcess('C:/Other/SimHub.exe', 'simhub.exe', '4321')
  runningProcesses.set('c:\\tools\\simhub.exe', {
    process: { pid: 1234 } as never,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    isGame: false
  })
  processNames.add('simhub.exe')

  expect((await collectRunningAppsSnapshot()).closableGameKeys.size).toBe(0)
})

// The other direction, and the one that keeps the action reachable (CodeRabbit
// on #845): pinning only the `false` answer would let a change that always
// returns `false` hide Close Apps entirely and still pass.
test('the closable set is true when the candidate runs at its own path (#674)', async () => {
  const { collectRunningAppsSnapshot, runningProcesses } = await loadProcessModules()
  registerProcess('C:/Tools/SimHub.exe', 'simhub.exe', '1234')
  runningProcesses.set('c:\\tools\\simhub.exe', {
    process: { pid: 1234 } as never,
    path: 'C:/Tools/SimHub.exe',
    name: 'SimHub.exe',
    gameKey: 'ac',
    isGame: false
  })
  processNames.add('simhub.exe')

  expect(Array.from((await collectRunningAppsSnapshot()).closableGameKeys)).toEqual(['ac'])
})

test('killProfileApps falls back to /IM for non-full-path utility companions (#352)', async () => {
  // When the configured app path is an image-name only (e.g. a utility
  // companion that has no installed location), killProfileApps cannot use
  // the WMI PID lookup and must fall back to taskkill /IM <image-name>.
  // Note: killProfileApps requires a full-path appPath in `appPaths`, so
  // this fallback path is exercised via killLaunchedApps + a utility
  // companion whose registered name is just the image.
  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    }
  })
  processNames.add('garage61 telemetry agent.exe')

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0
  })

  // No WMI lookup should occur for the image-name-only target.
  expect(execFileCalls).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ command: 'powershell.exe' })])
  )
  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        command: 'taskkill',
        args: ['/IM', 'garage61 telemetry agent.exe', '/T', '/F']
      })
    ])
  )
})

test('pruneUnclosedProcesses removes entries whose image is no longer active (#352)', async () => {
  // Direct unit coverage for the cleanup invariant at kill.ts:331 - when
  // a tracked unclosed entry no longer appears in the running process
  // names, it should be removed so it does not surface in getRunningApps.
  const { pruneUnclosedProcesses, unclosedProcesses } = await loadProcessModules()

  unclosedProcesses.set('ac:c:\\tools\\active.exe', {
    path: 'C:/Tools/Active.exe',
    name: 'Active.exe',
    gameKey: 'ac',
    error: 'access denied',
    reason: 'access_denied',
    elevated: true
  })
  unclosedProcesses.set('ac:c:\\tools\\inactive.exe', {
    path: 'C:/Tools/Inactive.exe',
    name: 'Inactive.exe',
    gameKey: 'ac',
    error: 'still running',
    reason: 'still_running',
    elevated: false
  })
  unclosedProcesses.set('ac:c:\\tools\\also-inactive.exe', {
    path: 'C:/Tools/Also-Inactive.exe',
    name: 'Also-Inactive.exe',
    gameKey: 'ac',
    error: 'access denied',
    reason: 'access_denied',
    elevated: true
  })

  pruneUnclosedProcesses((appPath) => appPath === 'C:/Tools/Active.exe')

  expect(unclosedProcesses.has('ac:c:\\tools\\active.exe')).toBe(true)
  expect(unclosedProcesses.has('ac:c:\\tools\\inactive.exe')).toBe(false)
  expect(unclosedProcesses.has('ac:c:\\tools\\also-inactive.exe')).toBe(false)
})

test('kill is reported successful when the launched exe is gone from tasklist even if taskkill complained (#390)', async () => {
  // Reproduces the Perplexity scenario from #390: the launched exe (a wrapper
  // / Electron stub) spawns the real app under a different process name and
  // exits. When the user closes the profile, taskkill against the tracked
  // PID may fail (access-denied / no-running-instance) because the wrapper
  // PID is already stale, BUT the launched image is gone from tasklist on
  // the post-kill recheck — the kill effectively succeeded. The finalize
  // logic must treat this as success and NOT emit a "couldn't be closed"
  // toast / unclosed entry.
  markExistingPath('C:/Users/test/AppData/Local/Programs/Perplexity/Perplexity.exe')
  processNames.add('perplexity.exe')
  registerProcess(
    'C:/Users/test/AppData/Local/Programs/Perplexity/Perplexity.exe',
    'perplexity.exe',
    '9876'
  )
  // taskkill /PID 9876 will report access-denied, but the image disappears
  // from tasklist anyway (the wrapper exited / the OS finished tearing down
  // the tree).
  accessDeniedPids.add('9876')
  pidsAccessDeniedButImageGone.add('9876')

  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: {
      perplexity: 'C:/Users/test/AppData/Local/Programs/Perplexity/Perplexity.exe'
    }
  })

  await expect(killLaunchedApps('ac')).resolves.toMatchObject({
    success: true,
    closedCount: 1,
    failedCount: 0,
    failures: []
  })
  expect(
    unclosedProcesses.has(
      'ac:c:\\users\\test\\appdata\\local\\programs\\perplexity\\perplexity.exe'
    )
  ).toBe(false)
})

test('kill is NOT reported successful when taskkill failed and the post-kill tasklist read itself failed (#399)', async () => {
  // Codex review noted that gating success on `!processNamesAfterKill.has(...)`
  // alone collapses two very different states into one when the post-kill
  // tasklist command itself fails: production's readRunningProcessNames
  // swallows the error and returns an empty Set, which would make the
  // imageGoneFromTasklist override misfire and turn a real taskkill failure
  // into a false success. The fix propagates a `succeeded` flag so the
  // override only applies when the read actually confirmed the image is gone.
  markExistingPath('C:/tools/access-denied-app.exe')
  processNames.add('access-denied-app.exe')
  registerProcess('C:/tools/access-denied-app.exe', 'access-denied-app.exe', '5555')
  // taskkill /PID 5555 reports access-denied AND leaves the image in
  // tasklist — i.e. nothing was actually terminated.
  accessDeniedPids.add('5555')

  const { killLaunchedApps, unclosedProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    appPaths: {
      accessdenied: 'C:/tools/access-denied-app.exe'
    }
  })

  // Let the PRE-kill scan succeed so a kill attempt is actually dispatched,
  // then make the POST-kill recheck fail. With the buggy code, the empty Set
  // from the failed recheck satisfied `!processNamesAfterKill.has(...)` and
  // turned the access-denied failure into success: true / closedCount: 1.
  //
  // Armed off the taskkill for this PID rather than off a call index, so the
  // failure cannot drift onto the pre-kill scan when an unrelated read slips
  // in first (#751).
  failTasklistAfterAccessDeniedPids.add('5555')

  const result = await killLaunchedApps('ac')

  // Loud guard, and the reason this test is worth trusting: everything below
  // asserts how a kill FAILURE is reported, so it is only meaningful if a kill
  // was dispatched at all. Without this, a killLaunchedApps that bailed early
  // and never issued a taskkill fails on `result.success` with a message that
  // says nothing about the real cause (#751).
  expect(execFileCalls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ command: 'taskkill', args: ['/PID', '5555', '/T', '/F'] })
    ])
  )

  expect(result.success).toBe(false)
  expect(result.failedCount).toBe(1)
  expect(result.closedCount).toBe(0)
  expect(result.failures).toHaveLength(1)
  // Named by its slot, which has no name set, so by the exe without `.exe`:
  // what the profile switch calls the same app (#1168).
  expect(result.failures[0]).toMatchObject({
    appName: 'access-denied-app',
    reason: 'access_denied'
  })
  // The unclosed-process entry must be registered so the UI surfaces the
  // failure rather than silently clearing it.
  expect(unclosedProcesses.has('ac:c:\\tools\\access-denied-app.exe')).toBe(true)
})

// --- Direct unit tests for spawnDetachedApp (#344) ---
//
// These bypass launchProfileApps so we can probe spawnDetachedApp's exit /
// error / mismatch-warning branches without setting up the full launch
// orchestration (validity gates, store reads, post-launch cooldown, etc.).

test('spawnDetachedApp resolves with launched on the happy path and registers the running process', async () => {
  markExistingPath('C:/Apps/Happy.exe')
  const { spawnDetachedApp, runningProcesses } = await loadProcessModules()

  const result = await spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp1', path: 'C:/Apps/Happy.exe' },
    undefined
  )

  expect(result).toEqual({ status: 'launched', appPath: 'C:/Apps/Happy.exe' })
  expect(spawnCalls).toHaveLength(1)
  expect(spawnCalls[0]).toMatchObject({
    appPath: 'C:/Apps/Happy.exe',
    options: { detached: true, stdio: 'ignore' }
  })
  // The runningProcesses registry must contain the spawned exe so subsequent
  // kill/track operations can find it.
  expect(runningProcesses.size).toBe(1)
})

test('spawnDetachedApp emits a process-name-mismatch warning when the wrapper exits inside the post-launch window', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Apps/Wrapper.exe')
  const { spawnDetachedApp, processNameMismatchWarnings } = await loadProcessModules()
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp1', path: 'C:/Apps/Wrapper.exe' },
    undefined
  )
  childHandlers.get('spawn')?.()
  await launchPromise

  // Wrapper exits immediately (still within POST_LAUNCH_BLOCK_MS), the child
  // process re-spawns under a different name — exactly the scenario the
  // mismatch warning is designed to surface (#262, #390).
  childHandlers.get('exit')?.()

  expect(sender.send).toHaveBeenCalledWith(
    'process-name-mismatch-warning',
    expect.objectContaining({
      app: 'C:/Apps/Wrapper.exe',
      warning: expect.stringContaining('SimLauncher can no longer detect when you close it')
    })
  )
  expect(processNameMismatchWarnings.size).toBe(1)
})

test('spawnDetachedApp exit handler does not wipe a new entry installed under the same canonical key', async () => {
  // Two slots can share a canonical runningKey (#357: same exe path, different
  // appArgs). If the old child's 'exit' event arrives AFTER a fresh spawn has
  // re-`set` the entry under the same key (realistic during a profile switch
  // that kills the old child and immediately spawns the new one), the late
  // delete must be a no-op — otherwise the new running process disappears
  // from runningProcesses and the UI loses track of it.
  const oldHandlers = new Map<string, (...args: unknown[]) => void>()
  const oldChild = {
    pid: 1111,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      oldHandlers.set(event, handler)
      return oldChild
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }
  const newHandlers = new Map<string, (...args: unknown[]) => void>()
  const newChild = {
    pid: 2222,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      newHandlers.set(event, handler)
      return newChild
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Apps/Shared.exe')
  const { spawnDetachedApp, runningProcesses } = await loadProcessModules()
  const spawnMock = vi.mocked(await import('child_process')).spawn
  spawnMock.mockReturnValueOnce(oldChild as never).mockReturnValueOnce(newChild as never)

  const oldLaunch = spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp1', path: 'C:/Apps/Shared.exe' },
    undefined
  )
  oldHandlers.get('spawn')?.()
  await oldLaunch

  // Simulate the kill that runs before the profile switches: it removes the
  // old entry the same way kill.ts:418 does. The 'exit' event has not fired
  // yet — that's the whole point of the race.
  const runningKey = 'c:\\apps\\shared.exe'
  expect(runningProcesses.has(runningKey)).toBe(true)
  runningProcesses.delete(runningKey)

  const newLaunch = spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp2', path: 'C:/Apps/Shared.exe' },
    undefined
  )
  newHandlers.get('spawn')?.()
  await newLaunch

  expect(runningProcesses.get(runningKey)?.process).toBe(newChild)

  // Late exit of the OLD child arrives. With the identity guard it must be a
  // no-op; without the guard it would wipe the new entry.
  oldHandlers.get('exit')?.()

  expect(runningProcesses.get(runningKey)?.process).toBe(newChild)
})

test('spawnDetachedApp returns elevated when the OS rejects the spawn with EACCES', async () => {
  markExistingPath('C:/Apps/Elevated.exe')
  spawnErrors.set('C:/Apps/Elevated.exe', makeAccessDeniedError())
  const { spawnDetachedApp } = await loadProcessModules()

  const result = await spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp1', path: 'C:/Apps/Elevated.exe' },
    undefined
  )

  // The EACCES error path must trigger the PowerShell Start-Process -Verb
  // RunAs fallback and resolve with an `elevated` status carrying the user
  // warning string. Without the export, this path is only reachable
  // indirectly via launchProfileApps.
  expect(result.status).toBe('elevated')
  if (result.status === 'elevated') {
    expect(result.appPath).toBe('C:/Apps/Elevated.exe')
    expect(result.warning).toContain('administrator permission')
  }
  expect(execFileCalls.some((call) => call.command === 'powershell.exe')).toBe(true)
})

// #638: a non-elevated launch failure must be written to main-error.log, not
// just console.error, so "Open logs folder" has something for it.
test('spawnDetachedApp writes a failed (non-elevated) launch error to the on-disk log', async () => {
  markExistingPath('C:/Apps/Broken.exe')
  spawnErrors.set(
    'C:/Apps/Broken.exe',
    Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
  )
  const { spawnDetachedApp } = await loadProcessModules()

  const result = await spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp1', path: 'C:/Apps/Broken.exe' },
    undefined
  )

  // The user-facing result is the classified sentence (#877), not the raw
  // Node error; the raw detail still reaches the on-disk log below.
  expect(result).toEqual({
    status: 'failed',
    appPath: 'C:/Apps/Broken.exe',
    error: 'the file could not be found.',
    reason: 'missing'
  })
  expect(appErrorLogFsMock.appendFileSync).toHaveBeenCalledWith(
    expect.stringContaining('main-error.log'),
    expect.stringContaining('launch')
  )
  const [, loggedLine] = appErrorLogFsMock.appendFileSync.mock.calls[0]
  expect(loggedLine).toContain('C:/Apps/Broken.exe')
  expect(loggedLine).toContain('spawn ENOENT')
})

// Logging must never break the launch path even if the write itself fails
// (disk full, locked file, etc.) — errorLog.ts's appendToLog already swallows
// this, but the call site must not assume otherwise.
test('a failing on-disk log write does not affect the spawnDetachedApp result', async () => {
  markExistingPath('C:/Apps/Broken.exe')
  spawnErrors.set(
    'C:/Apps/Broken.exe',
    Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
  )
  const { spawnDetachedApp } = await loadProcessModules()
  appErrorLogFsMock.appendFileSync.mockImplementation(() => {
    throw new Error('ENOSPC: no space left on device')
  })

  const result = await spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp1', path: 'C:/Apps/Broken.exe' },
    undefined
  )

  expect(result).toEqual({
    status: 'failed',
    appPath: 'C:/Apps/Broken.exe',
    error: 'the file could not be found.',
    reason: 'missing'
  })
})

// #877: each measured OS error maps to a stable reason and a plain sentence,
// never the raw text, whether the error arrives through the async 'error'
// event (ENOENT above) or a SYNCHRONOUS throw out of spawn(). Measured on
// Electron 44.5.1 (ELECTRON_RUN_AS_NODE, no window): a text file renamed to
// .exe throws `spawn UNKNOWN` (matching the 1.2.3 smoke run's "Failed to
// launch Broken.exe: spawn UNKNOWN"), and a deny-execute ACL throws `spawn
// EPERM`, NOT `EACCES`, so it is a genuine failure here, not an elevation
// request (see launchFailures.ts for the full mapping and why). Each also
// pins that the raw code still reaches the on-disk log: the toast no longer
// carries it, so main-error.log is the only place it survives.
test('spawnDetachedApp maps a synchronous "spawn UNKNOWN" throw (text file renamed to .exe) to a plain sentence', async () => {
  markExistingPath('C:/Apps/NotAProgram.exe')
  spawnThrows.set(
    'C:/Apps/NotAProgram.exe',
    Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' })
  )
  const { spawnDetachedApp } = await loadProcessModules()

  const result = await spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp1', path: 'C:/Apps/NotAProgram.exe' },
    undefined
  )

  expect(result).toEqual({
    status: 'failed',
    appPath: 'C:/Apps/NotAProgram.exe',
    error: 'it is not a program Windows can start.',
    reason: 'not_a_program'
  })
  expect(appErrorLogFsMock.appendFileSync.mock.calls[0][1]).toContain('spawn UNKNOWN')
})

// A zero-byte or truncated .exe (an interrupted download, a damaged install)
// throws EFTYPE rather than UNKNOWN, but means the same thing to the user:
// see launchFailures.ts for the Win32 codes behind both.
test('spawnDetachedApp maps a synchronous "spawn EFTYPE" throw (empty/truncated .exe) to a plain sentence', async () => {
  markExistingPath('C:/Apps/Truncated.exe')
  spawnThrows.set(
    'C:/Apps/Truncated.exe',
    Object.assign(new Error('spawn EFTYPE'), { code: 'EFTYPE' })
  )
  const { spawnDetachedApp } = await loadProcessModules()

  const result = await spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp1', path: 'C:/Apps/Truncated.exe' },
    undefined
  )

  expect(result).toEqual({
    status: 'failed',
    appPath: 'C:/Apps/Truncated.exe',
    error: 'it is not a program Windows can start.',
    reason: 'not_a_program'
  })
  expect(appErrorLogFsMock.appendFileSync.mock.calls[0][1]).toContain('spawn EFTYPE')
})

test('spawnDetachedApp maps a synchronous "spawn EPERM" throw (deny-execute ACL) to a plain sentence', async () => {
  markExistingPath('C:/Apps/Denied.exe')
  spawnThrows.set('C:/Apps/Denied.exe', Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }))
  const { spawnDetachedApp } = await loadProcessModules()

  const result = await spawnDetachedApp(
    sender,
    'ac',
    { key: 'customapp1', path: 'C:/Apps/Denied.exe' },
    undefined
  )

  expect(result).toEqual({
    status: 'failed',
    appPath: 'C:/Apps/Denied.exe',
    error: 'Windows denied permission to run it.',
    reason: 'access_denied'
  })
  expect(appErrorLogFsMock.appendFileSync.mock.calls[0][1]).toContain('spawn EPERM')
})

// --- Direct unit tests for finalizeKillAttempts (#344) ---
//
// Drive the predicates (notFound, staleTask, image-gone-from-tasklist,
// elevated-inconclusive) without going through killLaunchedApps /
// killProfileApps so we can hand-craft KillAttemptResult inputs.

test('finalizeKillAttempts returns the empty-attempts message and reports zero counts when given no attempts', async () => {
  const { finalizeKillAttempts } = await loadProcessModules()

  const result = await finalizeKillAttempts([], 'ac')

  expect(result.success).toBe(true)
  expect(result.closedCount).toBe(0)
  expect(result.failedCount).toBe(0)
  expect(result.failures).toEqual([])
  expect(result.message).toBe('No running companion apps to close.')
})

test('finalizeKillAttempts treats a notFound attempt as closed and prunes the running-process entry', async () => {
  const { finalizeKillAttempts, runningProcesses, unclosedProcesses } = await loadProcessModules()

  // Pre-seed runningProcesses with a stale entry — finalize must remove it
  // when the kill attempt reports the image as already gone.
  runningProcesses.set('c:\\apps\\notfound.exe', {
    process: { pid: 9999 } as never,
    path: 'C:/Apps/NotFound.exe',
    name: 'NotFound.exe',
    gameKey: 'ac',
    isGame: false
  })

  // No entry in processNames -> the post-kill tasklist read reports the
  // image as absent, exercising the imageGoneFromTasklist branch.
  const result = await finalizeKillAttempts(
    [
      {
        processName: 'notfound.exe',
        appPath: 'C:/Apps/NotFound.exe',
        gameKey: 'ac',
        success: true,
        notFound: true
      }
    ],
    'ac'
  )

  expect(result.success).toBe(true)
  expect(result.closedCount).toBe(1)
  expect(result.failedCount).toBe(0)
  expect(result.failures).toEqual([])
  expect(runningProcesses.size).toBe(0)
  expect(unclosedProcesses.size).toBe(0)
})

// CodeRabbit on #1137: `closedCount` counts an attempt that found its app
// already gone, because the image is gone either way. The profile switch names
// what it closed, and that app it did not close, so `closedPaths` leaves it out
// while a kill that did close an app is in it (#879).
test('finalizeKillAttempts names as closed only the apps it closed, not ones already gone (#879)', async () => {
  const { finalizeKillAttempts } = await loadProcessModules()

  const result = await finalizeKillAttempts(
    [
      {
        processName: 'gone.exe',
        appPath: 'C:/Apps/Gone.exe',
        gameKey: 'ac',
        success: true,
        notFound: true
      },
      {
        processName: 'closed.exe',
        appPath: 'C:/Apps/Closed.exe',
        gameKey: 'ac',
        success: true
      }
    ],
    'ac'
  )

  expect(result.closedCount).toBe(2)
  expect(result.closedPaths).toEqual(['C:/Apps/Closed.exe'])
})

test('finalizeKillAttempts prunes only the attempt path, not a same-named companion of another game (#677)', async () => {
  const { finalizeKillAttempts, runningProcesses } = await loadProcessModules()

  // Two games each launched a companion named telemetry.exe from DIFFERENT
  // paths. Closing game A's apps must delete A's entry only; B's still-alive
  // companion must keep its runningProcesses entry (and its ChildProcess
  // handle). The old name-based cleanup arm deleted B too (name match), which
  // is the collateral tracking loss this fixes.
  // A's exe exists here (the common case: a real companion's exe is on disk),
  // which drives finalize's WMI still-running check. Cleanup scoping itself is
  // gated on path SHAPE (isPathScopedExe), not existence — the missing-exe
  // variant is covered by the next test.
  markExistingPath('C:/GameA/telemetry.exe')
  runningProcesses.set('c:\\gamea\\telemetry.exe', {
    process: { pid: 1111 } as never,
    path: 'C:/GameA/telemetry.exe',
    name: 'telemetry.exe',
    gameKey: 'ac',
    isGame: false
  })
  runningProcesses.set('c:\\gameb\\telemetry.exe', {
    process: { pid: 2222 } as never,
    path: 'C:/GameB/telemetry.exe',
    name: 'telemetry.exe',
    gameKey: 'iracing',
    isGame: false
  })

  // processNames empty -> the post-kill tasklist reports the image gone, so A's
  // full-path attempt finalizes as closed and the cleanup loop runs.
  const result = await finalizeKillAttempts(
    [
      {
        processName: 'telemetry.exe',
        appPath: 'C:/GameA/telemetry.exe',
        gameKey: 'ac',
        success: true,
        notFound: true
      }
    ],
    'ac'
  )

  expect(result.success).toBe(true)
  expect(result.closedCount).toBe(1)
  // A pruned by its normalized path; B (different path, different game) survives.
  expect(runningProcesses.has('c:\\gamea\\telemetry.exe')).toBe(false)
  expect(runningProcesses.has('c:\\gameb\\telemetry.exe')).toBe(true)
})

test('finalizeKillAttempts keeps cleanup path-scoped even when the attempt exe is missing (#677)', async () => {
  const { finalizeKillAttempts, runningProcesses } = await loadProcessModules()

  // Same collision as above, but game A's exe is NOT on disk at finalize time
  // (uninstalled mid-session, on a disconnected/removable drive, or transiently
  // locked). isFullExePath is therefore false — yet the attempt is still a FULL
  // PATH, so cleanup must stay scoped to A's own path and leave B's same-named
  // companion tracked. Gating the name fallback on isFullExePath (which stats
  // the file) instead of path shape would reintroduce the #677 collateral
  // deletion. A's path is deliberately left unmarked (existsSync -> false).
  runningProcesses.set('c:\\gamea\\telemetry.exe', {
    process: { pid: 1111 } as never,
    path: 'C:/GameA/telemetry.exe',
    name: 'telemetry.exe',
    gameKey: 'ac',
    isGame: false
  })
  runningProcesses.set('c:\\gameb\\telemetry.exe', {
    process: { pid: 2222 } as never,
    path: 'C:/GameB/telemetry.exe',
    name: 'telemetry.exe',
    gameKey: 'iracing',
    isGame: false
  })

  // processNames empty -> tasklist reports the image gone, so the attempt
  // finalizes as closed and the cleanup loop runs. The missing exe skips the
  // WMI branch, but stillRunning stays false because the image is gone.
  const result = await finalizeKillAttempts(
    [
      {
        processName: 'telemetry.exe',
        appPath: 'C:/GameA/telemetry.exe',
        gameKey: 'ac',
        success: true,
        notFound: true
      }
    ],
    'ac'
  )

  expect(result.success).toBe(true)
  expect(result.closedCount).toBe(1)
  // A pruned by its normalized path; B survives despite A's exe being absent.
  expect(runningProcesses.has('c:\\gamea\\telemetry.exe')).toBe(false)
  expect(runningProcesses.has('c:\\gameb\\telemetry.exe')).toBe(true)
})

test('finalizeKillAttempts still prunes a same-named entry for a bare-name attempt (#677 fallback preserved)', async () => {
  const { finalizeKillAttempts, runningProcesses } = await loadProcessModules()

  // Bare-name attempts (a UTILITY_COMPANION_PROCESS_NAMES kill issued via
  // taskkill /IM, no path to scope by) must keep pruning by exe name — that is
  // the fallback #677 deliberately preserved. The kill was name-scoped, so a
  // name-scoped prune stays consistent.
  runningProcesses.set('c:\\tools\\garage61.exe', {
    process: { pid: 3333 } as never,
    path: 'C:/Tools/garage61.exe',
    name: 'garage61.exe',
    gameKey: 'ac',
    isGame: false
  })

  // appPath is a BARE NAME -> isFullExePath is false -> the name fallback is the
  // only thing that can prune the entry (the path arm resolves the bare name to
  // a cwd-relative absolute path that never matches the entry key).
  const result = await finalizeKillAttempts(
    [
      {
        processName: 'garage61.exe',
        appPath: 'garage61.exe',
        gameKey: 'ac',
        success: true,
        notFound: true
      }
    ],
    'ac'
  )

  expect(result.success).toBe(true)
  expect(result.closedCount).toBe(1)
  expect(runningProcesses.has('c:\\tools\\garage61.exe')).toBe(false)
})

test('finalizeKillAttempts treats image-gone-from-tasklist as closed even when taskkill reported access-denied (#390)', async () => {
  const { finalizeKillAttempts, unclosedProcesses } = await loadProcessModules()

  // processNames is empty, so the post-kill tasklist read confirms the
  // image is gone. Production code must let the imageGoneFromTasklist
  // override turn this access-denied attempt into success — that's the
  // exact fix for #390 wrappers whose child process kills the wrapper PID.
  const result = await finalizeKillAttempts(
    [
      {
        processName: 'wrapper.exe',
        appPath: 'C:/Apps/Wrapper.exe',
        gameKey: 'ac',
        success: false,
        accessDenied: true,
        error: 'Access is denied.'
      }
    ],
    'ac'
  )

  expect(result.success).toBe(true)
  expect(result.closedCount).toBe(1)
  expect(result.failedCount).toBe(0)
  expect(unclosedProcesses.size).toBe(0)
})

test('finalizeKillAttempts flags an elevated-inconclusive attempt as still running and registers an unclosed-process entry', async () => {
  const { finalizeKillAttempts, unclosedProcesses } = await loadProcessModules()

  // For the elevated-inconclusive triple-predicate to fire we need:
  //   1. !imageGoneFromTasklist           -> processName stays in processNames
  //   2. attempt.notFound === true        -> taskkill reported not-found
  //   3. attempt.staleTask !== true       -> NOT a "no running instance"
  //   4. processNamesAfterKill.has(...)   -> same as #1
  markExistingPath('C:/Apps/Elevated.exe')
  processNames.add('elevated.exe')

  const result = await finalizeKillAttempts(
    [
      {
        processName: 'elevated.exe',
        appPath: 'C:/Apps/Elevated.exe',
        gameKey: 'ac',
        success: true,
        notFound: true,
        // staleTask intentionally absent -> staleTask !== true holds
        accessDenied: false
      }
    ],
    'ac'
  )

  expect(result.success).toBe(false)
  expect(result.closedCount).toBe(0)
  expect(result.failedCount).toBe(1)
  expect(result.failures).toHaveLength(1)
  // The triple-predicate flips accessDenied to true, so the failure must
  // surface as `access_denied` (matches what the UI shows for elevated
  // processes that SimLauncher can't terminate).
  expect(result.failures[0]).toMatchObject({
    appName: 'Elevated.exe',
    reason: 'access_denied'
  })
  expect(unclosedProcesses.size).toBe(1)
})

test('finalizeKillAttempts treats a notFound elevated-suspect attempt as still running when the post-kill tasklist read failed', async () => {
  // Companion regression to the access-denied + tasklist-failed test (#399):
  // when WMI returns 0 PIDs (notFound=true, success=true — the
  // findProcessIdsByExecutablePath elevated-invisible branch) AND the
  // post-kill tasklist read itself fails, the empty processNamesAfterKill
  // Set must NOT be read as evidence-of-exit. Without the gate, the
  // isElevatedInconclusive predicate short-circuits to false and the attempt
  // is silently cleared as success. Be conservative: treat as inconclusive.
  const { finalizeKillAttempts, unclosedProcesses } = await loadProcessModules()

  markExistingPath('C:/Apps/Elevated.exe')
  // Pre-kill tasklist scan succeeds; post-kill recheck fails. The attempt is
  // synthesised directly (notFound=true models WMI returning 0 PIDs for an
  // elevated process), so we only need the post-kill tasklist branch to fail.
  tasklistReadShouldFail = true

  const result = await finalizeKillAttempts(
    [
      {
        processName: 'elevated.exe',
        appPath: 'C:/Apps/Elevated.exe',
        gameKey: 'ac',
        success: true,
        notFound: true,
        accessDenied: false
      }
    ],
    'ac'
  )

  expect(result.success).toBe(false)
  expect(result.failedCount).toBe(1)
  expect(result.closedCount).toBe(0)
  expect(result.failures[0]).toMatchObject({
    appName: 'Elevated.exe',
    reason: 'access_denied'
  })
  expect(unclosedProcesses.size).toBe(1)
})

// --- Fire-and-forget when tracking is off (#591) ---
//
// The rule is applied at the SOURCE: an untracked profile's launched apps are
// never recorded in `runningProcesses`. An earlier attempt filtered them on the
// way out of getRunningApps instead and was reverted, because two things
// downstream read the unfiltered list and a display filter cannot reach either.
// The second test below is that reverted approach's worst case.

test('a tracking-off profile launches its apps and records nothing (#591)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps, getRunningApps, runningProcesses } = await loadProcessModulesWithStore(
    {
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Default', trackingEnabled: false }]
        }
      },
      gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
    }
  )

  await expect(launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])).resolves.toMatchObject({
    success: true,
    launchedCount: 1
  })

  // It really launched: opting out of tracking is not opting out of launching.
  expect(spawnCalls.map((call) => call.appPath)).toContain('C:/Tools/SimHub.exe')
  // ...and left nothing behind to surface, count, kill or auto-close.
  expect(runningProcesses.size).toBe(0)
  await expect(getRunningApps()).resolves.toEqual([])
})

// The same fixture WITHOUT the flag, because that is what every existing
// profile looks like: nobody has `trackingEnabled` set.
//
// What this pins is that the launch path is WIRED to the rule and records when
// it says yes: with the tracking-off test above, a guard hardcoded either way
// fails one of the two. It cannot pin the rule ITSELF, because this suite mocks
// `../profiles` and the mock carries its own copy of the predicate, so the real
// one could be inverted with every test here still green. The default is pinned
// against the real function in profiles.test.ts, which is where it belongs.
test('a profile with no tracking flag is still tracked (#591)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps, runningProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default' }]
      }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
  })

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])

  expect(runningProcesses.size).toBe(1)
})

// M2 from the reverted output-filter spike, and the reason the fix lives at the
// source. `launchedExeNames` is a GLOBAL basename dedup set built from the
// unfiltered list, so an untracked profile launching a shared exe used to
// suppress a tracked profile's own copy of it, and the final filter then
// removed the untracked copy: the companion surfaced nowhere. Shared companion
// exes are the normal case for anyone running more than one sim.
test('an untracked profile launching a shared exe does not hide it from a tracked one (#591)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  // Both game exes exist AND both games are running below, so AC is adoptable
  // on every axis except the one under test. Without that the "nothing for AC"
  // assertion would hold for the wrong reason.
  markExistingPath('C:/Games/AssettoCorsa.exe')
  markExistingPath('C:/Games/iRacingUI.exe')
  const { launchProfileApps, getRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackingEnabled: false }]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: ['C:/Tools/SimHub.exe'] }]
      }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe', iracing: 'C:/Games/iRacingUI.exe' },
    appPaths: { simhub: 'C:/Tools/SimHub.exe' }
  })

  // Both games are already running, so both profiles are adoptable and their
  // tracked paths would be surfaced from the tasklist.
  processNames.add('iracingui.exe')
  processNames.add('assettocorsa.exe')

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])

  // SimHub is now up because AC's profile started it. The tasklist snapshot is
  // cached for 500ms and the launch already primed it, so invalidate rather
  // than waiting the window out.
  processNames.add('simhub.exe')
  ;(await import('../../src/main/processes/tasklist')).invalidateProcessNameCache()

  const runningApps = await getRunningApps()

  expect(runningApps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'C:/Tools/SimHub.exe', gameKey: 'iracing', tracked: true })
    ])
  )
  // And it is not attributed to the profile that opted out.
  expect(runningApps.filter((app) => app.gameKey === 'ac')).toEqual([])
})

// The mismatch warning exists to say "tracking was lost". It has nothing to
// tell a profile that asked not to be tracked, and it would be the one thing
// still lighting that game's card.
test('a tracking-off profile gets no process-name-mismatch warning (#591)', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Games/AssettoCorsa.exe')
  const { launchProfileApps, processNameMismatchWarnings } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackingEnabled: false }]
      }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
  })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Games/AssettoCorsa.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise

  // A fast exit inside the post-launch window: exactly what writes the warning
  // for a tracked profile.
  childHandlers.get('exit')?.()

  expect(processNameMismatchWarnings.size).toBe(0)
})

// A profile switch launches the incoming profile's apps BEFORE the renderer
// saves the new activeProfileId, so the store still calls the outgoing profile
// active while these apps start. Resolving tracking from the store there would
// apply the wrong profile's setting in both directions: switching to a
// fire-and-forget profile would still record its apps, and switching away from
// one would leave the incoming tracked profile with no running strip at all.
test('a switch to an untracked profile records nothing, before the switch is saved (#591)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps, runningProcesses } = await loadProcessModulesWithStore({
    // The store still says 'default' (tracked) is active, exactly as it would
    // be mid-switch.
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [
          { id: 'default', name: 'Default' },
          { id: 'quiet', name: 'Quiet', trackingEnabled: false }
        ]
      }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
  })

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'], { profileId: 'quiet' })

  expect(spawnCalls.map((call) => call.appPath)).toContain('C:/Tools/SimHub.exe')
  expect(runningProcesses.size).toBe(0)
})

// The same switch in the other direction, which is the worse failure: reading
// the store would take the outgoing untracked profile's setting and leave the
// incoming tracked profile with nothing in its strip.
test('a switch away from an untracked profile still records the incoming one (#591)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const { launchProfileApps, runningProcesses } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'quiet',
        profiles: [
          { id: 'quiet', name: 'Quiet', trackingEnabled: false },
          { id: 'default', name: 'Default' }
        ]
      }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
  })

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'], { profileId: 'default' })

  expect(runningProcesses.size).toBe(1)
})

// #591 desired behavior 2, verbatim: "Tray 'Close Apps' must not offer that
// profile." Not recording the launch is not enough on its own, because
// `getProfileCompanionTargets` rebuilds targets from the STORED profile rather
// than from what was launched — so the global Close Apps found and killed the
// companion anyway, whether SimLauncher started it or the user did. Found by
// Codex on PR #834, not by the tests above, all of which assert on
// `runningProcesses` and are blind to the target map.
test('close apps does not kill a tracking-off profile companion (#591)', async () => {
  processNames.add('garage61 telemetry agent.exe')

  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'quiet',
        profiles: [{ id: 'quiet', name: 'Quiet', garage61: true, trackingEnabled: false }]
      }
    }
  })

  await killLaunchedApps()

  const killCalls = execFileCalls.filter((call) => call.command === 'taskkill')
  expect(killCalls).toHaveLength(0)
})

// The same rule from the other side, and the half the user actually sees: the
// action must not be OFFERED. Both read `getProfileCompanionTargets`, so one
// guard covers them, but a future refactor could easily give them separate
// paths again.
test('close apps is not offered for a tracking-off profile (#591)', async () => {
  processNames.add('garage61 telemetry agent.exe')

  const { collectRunningAppsSnapshot } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'quiet',
        profiles: [{ id: 'quiet', name: 'Quiet', garage61: true, trackingEnabled: false }]
      }
    }
  })

  expect((await collectRunningAppsSnapshot()).closableGameKeys.has('ac')).toBe(false)
})

// The same profile with tracking left ON, so the two tests above cannot pass by
// the target map being empty for some unrelated reason.
test('close apps still targets the same companion when tracking is on (#591)', async () => {
  processNames.add('garage61 telemetry agent.exe')

  const { killLaunchedApps, collectRunningAppsSnapshot } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'loud',
        profiles: [{ id: 'loud', name: 'Loud', garage61: true }]
      }
    }
  })

  expect((await collectRunningAppsSnapshot()).closableGameKeys.has('ac')).toBe(true)
  await killLaunchedApps()

  const killCalls = execFileCalls.filter((call) => call.command === 'taskkill')
  expect(killCalls.map((call) => call.args)).toContainEqual([
    '/IM',
    'garage61 telemetry agent.exe',
    '/T',
    '/F'
  ])
})

// Turning tracking OFF has to act on what is already recorded, not only on the
// next launch. `runningProcesses` is written at launch time and nothing removes
// an entry until its exe exits, so the strip, the dot and Close Apps used to
// keep offering the apps for the rest of the session — the saved setting simply
// did not apply to the state it was saved to change.
//
// `simhub.exe` is added to `processNames` for every read that matters, so the
// entry does NOT disappear via `pruneStoppedRunningProcesses`: it has to be this
// rule removing it, not the exe appearing to have exited. It is added AFTER the
// launch because an app already in the tasklist is skipped as already running.
test('turning tracking off forgets apps already recorded under it (#591)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  const profile: { id: string; name: string; trackingEnabled?: boolean } = {
    id: 'default',
    name: 'Default'
  }
  const { launchProfileApps, getRunningApps, runningProcesses } = await loadProcessModulesWithStore(
    {
      profiles: { ac: { activeProfileId: 'default', profiles: [profile] } },
      gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
    }
  )

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
  expect(runningProcesses.size).toBe(1)
  processNames.add('simhub.exe')
  await expect(getRunningApps()).resolves.not.toEqual([])

  // What saving the profile with the toggle off does to the store.
  profile.trackingEnabled = false

  await expect(getRunningApps()).resolves.toEqual([])
  // Forgotten, not killed: nothing was asked to close.
  expect(runningProcesses.size).toBe(0)
  expect(execFileCalls.filter((call) => call.command === 'taskkill')).toHaveLength(0)
})

// The same defect as the two Close Apps findings above, one layer down, and the
// tests above are blind to it for the same reason: they assert on
// `runningProcesses`, and the pending-handoff registry is neither that map nor
// the companion-target map.
//
// `cancelPendingElevatedHandoffs` runs in BOTH kill entry points' prologues,
// before any profile filtering, so a global Close Apps would kill the
// PowerShell host of an app the user opted out of us managing. The late
// approval would then start nothing, and they would be told a consent prompt
// was stranded by a profile SimLauncher promised not to touch.
test('a tracking-off profile keeps its elevated handoff answerable through Close Apps (#591)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' },
      profiles: {
        ac: {
          activeProfileId: 'quiet',
          profiles: [{ id: 'quiet', name: 'Quiet', trackingEnabled: false }]
        }
      }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // The global (tray) form, with no gameKey, which is the one that reaches
    // every profile regardless of which game the user was looking at.
    const killPromise = killLaunchedApps()
    await vi.advanceTimersByTimeAsync(0)
    const result = await killPromise

    // The host stays alive, so answering the prompt still starts the app.
    expect(elevatedHostKills).toHaveLength(0)
    // Absent rather than 0: `withStrandedConsentPrompts` only attaches the
    // field when the count is above zero, so this IS the "nothing stranded"
    // shape, and the paired test below shows the same fixture producing 1.
    expect(result.strandedConsentPrompts).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

// The same fixture with tracking left ON, so the test above cannot pass because
// the handoff never reached the grace window in the first place.
test('a tracked profile has its elevated handoff cancelled by Close Apps (#591)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' },
      profiles: {
        ac: {
          activeProfileId: 'loud',
          profiles: [{ id: 'loud', name: 'Loud' }]
        }
      }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    const killPromise = killLaunchedApps()
    await vi.advanceTimersByTimeAsync(0)
    const result = await killPromise

    expect(elevatedHostKills).toHaveLength(1)
    expect(result.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// The same rule on the OTHER elevation branch. `spawnDetachedApp` reaches
// `launchElevated` from two places: the 'error' event (covered above) and the
// try/catch around a synchronous throw from spawn(). Both had to be given the
// tracking decision, and only the first had a fixture, so dropping the argument
// from this one left the whole suite green.
test('the same holds when spawn throws elevation synchronously (#591)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnThrows.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' },
      profiles: {
        ac: {
          activeProfileId: 'quiet',
          profiles: [{ id: 'quiet', name: 'Quiet', trackingEnabled: false }]
        }
      }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    const killPromise = killLaunchedApps()
    await vi.advanceTimersByTimeAsync(0)
    const result = await killPromise

    expect(elevatedHostKills).toHaveLength(0)
    expect(result.strandedConsentPrompts).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

// And the positive control for that branch, which also pins that the throw
// fixture reaches the elevation path at all rather than failing the launch.
test('a tracked profile is cancelled on the synchronous-throw branch too (#591)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnThrows.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' },
      profiles: {
        ac: { activeProfileId: 'loud', profiles: [{ id: 'loud', name: 'Loud' }] }
      }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    const killPromise = killLaunchedApps()
    await vi.advanceTimersByTimeAsync(0)
    const result = await killPromise

    expect(elevatedHostKills).toHaveLength(1)
    expect(result.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// The toggle has to reach a handoff that was registered BEFORE it was flipped.
// `launchElevated` refuses to register one for a profile that is untracked at
// launch, but a launch that started while tracked and timed out into the
// registry predates the toggle entirely, so only the reconcile pass can reach
// it (Codex on #834). Left behind, a later Close Apps still kills its host and
// strands the prompt of a profile that is now fire-and-forget.
test('turning tracking off puts a handoff registered while it was on out of Close Apps reach (#591)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const profile: { id: string; name: string; trackingEnabled?: boolean } = {
      id: 'default',
      name: 'Default'
    }
    const { launchProfileApps, killLaunchedApps, getRunningApps } =
      await loadProcessModulesWithStore({
        appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
        gamePaths: { ac: 'C:/Games/Race.exe' },
        profiles: { ac: { activeProfileId: 'default', profiles: [profile] } }
      })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    // Launched while TRACKED, so the handoff really is registered.
    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // What saving the profile with the toggle off does to the store, followed
    // by the publish that reconciles against it.
    profile.trackingEnabled = false
    await getRunningApps()

    const killPromise = killLaunchedApps()
    await vi.advanceTimersByTimeAsync(0)
    const result = await killPromise

    // Out of reach, not cancelled: the host is alive, so the prompt is still
    // answerable, and nothing is reported as stranded.
    expect(elevatedHostKills).toHaveLength(0)
    expect(result.strandedConsentPrompts).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

// Tracking is read LIVE at cancellation, so it works in both directions. Two
// earlier attempts to keep it as stored state on the handoff failed the other
// way round: deleting the entry hid it from the profile-switch consumer, and
// marking `tracked = false` was a one-way door, because the untracked reconcile
// only ever receives the untracked set and so never restored the flag when the
// user turned tracking back on (Codex P2 on #842). Close Apps then ignored the
// handoff for the rest of its life even though the profile was managed again.
test('turning tracking back on brings a handoff into Close Apps reach again (#842)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const profile: { id: string; name: string; trackingEnabled?: boolean } = {
      id: 'default',
      name: 'Default'
    }
    const { launchProfileApps, killLaunchedApps, getRunningApps } =
      await loadProcessModulesWithStore({
        appPaths: { customapp1: 'C:/Tools/Admin Tool.exe' },
        gamePaths: { ac: 'C:/Games/Race.exe' },
        profiles: { ac: { activeProfileId: 'default', profiles: [profile] } }
      })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // Off, reconciled, then back on and reconciled again, all while the consent
    // prompt is still unanswered.
    profile.trackingEnabled = false
    await getRunningApps()
    profile.trackingEnabled = true
    await getRunningApps()

    const killPromise = killLaunchedApps()
    await vi.advanceTimersByTimeAsync(0)
    const result = await killPromise

    // Managed again, so Close Apps closes it and says the prompt is dead.
    expect(elevatedHostKills).toHaveLength(1)
    expect(result.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// The switch consumer is unaffected by any of that: it cancels a handoff for a
// profile the user is leaving whether or not that profile is managed (Codex P2
// on #842).
test('a handoff hidden from Close Apps is still cancellable by a profile switch (#842)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const profile: { id: string; name: string; trackingEnabled?: boolean } = {
      id: 'default',
      name: 'Default'
    }
    const { launchProfileApps, killProfileApps, getRunningApps } =
      await loadProcessModulesWithStore({
        appPaths: { customapp1: 'C:/Tools/Admin Tool.exe' },
        gamePaths: { ac: 'C:/Games/Race.exe' },
        profiles: { ac: { activeProfileId: 'default', profiles: [profile] } }
      })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // Tracking goes off, and the publish reconciles against it. Under the old
    // delete-based reconcile the handoff would be gone from here on.
    profile.trackingEnabled = false
    await getRunningApps()

    const result = await killProfileApps('ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    ])
    await vi.advanceTimersByTimeAsync(0)

    expect(elevatedHostKills).toHaveLength(1)
    expect(result.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// A profile that was fire-and-forget from the START, which used never to be
// registered at all. Leaving the profile has to cancel it for the same reason:
// approving the prompt afterwards starts an app for a profile the user left.
// Fire-and-forget is a promise not to CLOSE running apps, not a promise to keep
// launching them for profiles that are gone (Codex P2 on #842).
test('a switch cancels a fire-and-forget profile pending handoff (#842)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' },
      profiles: {
        ac: {
          activeProfileId: 'quiet',
          profiles: [{ id: 'quiet', name: 'Quiet', trackingEnabled: false }]
        }
      }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    const result = await killProfileApps('ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    ])
    await vi.advanceTimersByTimeAsync(0)

    expect(elevatedHostKills).toHaveLength(1)
    expect(result.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// Fix 2: the registry records the path AS LAUNCHED, while a caller's entries are
// rebuilt from the CURRENT `appPaths`. Editing that slot's exe in Settings while
// its prompt is unanswered makes the two disagree, and a `key + path` match then
// misses the handoff entirely, so approving it starts the FORMER executable for
// a profile the user has left (Codex P2 on #842). The slot key does not move.
test('a slot whose exe changed after launch is still cancelled by its key (#842)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/Replacement.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const appPaths: Record<string, string> = { customapp1: 'C:/Tools/Admin Tool.exe' }
    const { launchProfileApps, killProfileApps } = await loadProcessModulesWithStore({ appPaths })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    // What editing the slot's path in Settings does to the store. The registry
    // still holds 'Admin Tool.exe'; every entry built from here on says
    // 'Replacement.exe'.
    appPaths.customapp1 = 'C:/Tools/Replacement.exe'

    const result = await killProfileApps('ac', [
      { key: 'customapp1', path: 'C:/Tools/Replacement.exe' }
    ])
    await vi.advanceTimersByTimeAsync(0)

    expect(elevatedHostKills).toHaveLength(1)
    expect(result.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// --- #873: who may kill a pending prompt ---
//
// The abort used to kill every pending host of the sequence it stopped, before
// any canceller's own rule was applied. One controller per game made that the
// whole sequence: untracked profiles, retained slots and the game's own prompt
// alike, and only while the sequence was still running, which is why the 1.2.0
// smoke run measured the same action cancelling too much on one run and too
// little on the next. Every test below runs on the real registry and the real
// AbortController and counts the hosts that actually died.

/**
 * A tracking-off profile whose elevated companion is behind an unanswered
 * prompt while the launch is still running, then the tray's Close Apps.
 * `waitMs` places the click before or after the grace window.
 */
async function trayCloseAppsDuringUntrackedLaunch(waitMs: number) {
  markExistingPath('C:/Tools/Admin Tool.exe')
  markExistingPath('C:/Games/Race.exe')
  spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
  elevatedLaunchHangs = true
  // Keeps the sequence running past the grace window, parked before the game.
  storeData.launchDelayMs = 5000

  const { launchProfileApps, killLaunchedApps, hasPendingElevatedHandoffForPath } =
    await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
      gamePaths: { ac: 'C:/Games/Race.exe' },
      profiles: {
        ac: {
          activeProfileId: 'quiet',
          profiles: [{ id: 'quiet', name: 'Quiet', trackingEnabled: false }]
        }
      }
    })

  const launchPromise = launchProfileApps(sender, 'ac', [
    'C:/Tools/Admin Tool.exe',
    'C:/Games/Race.exe'
  ])
  await vi.advanceTimersByTimeAsync(waitMs)

  // The global (tray) form: it aborts every game's launch at once.
  const killPromise = killLaunchedApps()
  await vi.advanceTimersByTimeAsync(0)
  const killResult = await killPromise
  const launchResult = await launchPromise

  return {
    killResult,
    launchResult,
    stillPending: hasPendingElevatedHandoffForPath('C:/Tools/Admin Tool.exe')
  }
}

test('the tray leaves an untracked prompt alone while its launch is still running (#873)', async () => {
  vi.useFakeTimers()
  try {
    const { killResult, launchResult, stillPending } = await trayCloseAppsDuringUntrackedLaunch(10)

    // The launch in progress is still stopped: the game never starts...
    expect(launchResult.cancelled).toBe(true)
    expect(spawnCalls.map((call) => call.appPath)).not.toContain('C:/Games/Race.exe')
    // ...but the prompt the user opted out of us managing is still answerable.
    expect(elevatedHostKills).toEqual([])
    expect(stillPending).toBe(true)
    expect(killResult.strandedConsentPrompts).toBeUndefined()
    // And the toast says so. The 1.3.1 smoke read "One app may have started"
    // here while the prompt sat unanswered on screen (#1168).
    expect(launchResult.message).toBe(
      'Launch cancelled: closed apps instead. One app is still waiting for administrator permission and will start if you answer Yes to the Windows prompt.'
    )
  } finally {
    vi.useRealTimers()
  }
})

test('the tray leaves an untracked prompt alone after its grace window too (#873)', async () => {
  vi.useFakeTimers()
  try {
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')
    const { killResult, launchResult, stillPending } = await trayCloseAppsDuringUntrackedLaunch(
      ELEVATED_HANDOFF_MAX_WAIT_MS + 10
    )

    expect(elevatedHostKills).toEqual([])
    expect(stillPending).toBe(true)
    expect(killResult.strandedConsentPrompts).toBeUndefined()
    // Past the grace window the sequence had stopped waiting on the prompt,
    // which is the `unknown` fate. Still waiting, not "may have started" (#1168).
    expect(launchResult.message).toContain(
      'One app is still waiting for administrator permission and will start if you answer Yes'
    )
  } finally {
    vi.useRealTimers()
  }
})

// The other half of #1168: the hedge stays for the one case nobody can answer.
// A Close Apps reached the host after it had already exited, so the kill
// stranded nothing and the callback that would say whether the app started has
// not run yet. "Still waiting" would be as wrong here as "may have started" was
// for a prompt left on screen.
test('a stopped launch still hedges a host that exited before anyone heard how (#1168)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    storeData.launchDelayMs = 5000

    const { launchProfileApps, killLaunchedApps, hasPendingElevatedHandoffForPath } =
      await loadProcessModulesWithStore({
        appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
        gamePaths: { ac: 'C:/Games/Race.exe' }
      })

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Games/Race.exe'
    ])
    await vi.advanceTimersByTimeAsync(10)

    elevatedHostKillFails = true
    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    await killPromise
    const launchResult = await launchPromise

    // The precondition, loudly: the cancel took the handoff out of the
    // registry without killing anything, so neither a kill nor a prompt left
    // on screen explains it.
    expect(elevatedHostKills).toEqual([])
    expect(hasPendingElevatedHandoffForPath('C:/Tools/Admin Tool.exe')).toBe(false)
    expect(launchResult.cancelled).toBe(true)
    expect(launchResult.message).toBe(
      'Launch cancelled: closed apps instead. One app may have started with administrator permission and could not be closed from here.'
    )
  } finally {
    vi.useRealTimers()
  }
})

// Leaving a profile while its launch is still running: the leaving slot's
// prompt dies, the game's own prompt does not. A companion-only operation must
// never cancel the game's launch, and the game is in no start list that could
// recover it (#782). Close Apps afterwards is "stop the launch in progress", so
// the game's prompt is its to kill.
test('a departure mid-launch kills the leaving prompt and spares the game (#873)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Games/Race.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    spawnErrors.set('C:/Games/Race.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps, cancelDepartingHandoffs } =
      await loadProcessModulesWithStore({
        appPaths: { customapp1: 'C:/Tools/Admin Tool.exe' },
        gamePaths: { ac: 'C:/Games/Race.exe' }
      })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' },
      { key: 'ac', path: 'C:/Games/Race.exe' }
    ])
    // Host 0, the companion, is past its grace window; host 1, the game, has
    // just raised its own prompt and the sequence is parked on it.
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS + 10)
    expect(heldElevatedCallbacks).toHaveLength(2)

    expect(cancelDepartingHandoffs('ac', ['customapp1'])).toBe(1)
    await vi.advanceTimersByTimeAsync(0)
    const launchResult = await launchPromise

    expect(elevatedHostKills).toEqual([0])
    // The game is still behind its prompt, and the summary says that answering
    // it starts the game. Not "may have started": the departure spared that host
    // on purpose, so it is known to be waiting (#1168).
    expect(launchResult.cancelled).toBe(true)
    expect(launchResult.message).toBe(
      'Launch cancelled: closed apps instead. One app is still waiting for administrator permission and will start if you answer Yes to the Windows prompt.'
    )

    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    const killResult = await killPromise

    expect(elevatedHostKills).toEqual([0, 1])
    expect(killResult.strandedConsentPrompts).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// A pending app is in no tasklist, so it read as not running and every
// launch-shaped action started it again: a second consent prompt for the same
// launch (smoke finding 12 of 1.2.0). Another slot on the same exe still
// starts, because it carries its own args (#357), and once the first prompt is
// gone the slot starts normally again.
test('a launch does not start a second copy of a slot still behind its prompt (#873)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/Admin Tool.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')
    const slot1 = { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    const slot2 = { key: 'customapp2', path: 'C:/Tools/Admin Tool.exe' }
    const launch = async (
      entries: (typeof slot1)[],
      options?: { profileId: string },
      gameKey = 'ac'
    ) => {
      const promise = launchProfileApps(sender, gameKey, entries, options)
      await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
      const result = await promise
      // Past the post-launch settle window, so the next launch is admitted.
      await vi.advanceTimersByTimeAsync(11000)
      // The harness lists every exe it was asked to spawn, a failed elevated
      // spawn included. An app behind a prompt is in no real tasklist.
      processNames.clear()
      return result
    }

    await launch([slot1])
    expect(heldElevatedCallbacks).toHaveLength(1)

    // Launch again, and the same thing in the shape a profile switch uses.
    const again = await launch([slot1])
    await launch([slot1], { profileId: 'default' })

    expect(heldElevatedCallbacks).toHaveLength(1)
    expect(again).toMatchObject({ success: true, launchedCount: 0 })
    expect(again.message).toBe('No apps were started; 1 is waiting for administrator permission.')

    // Another game's launch of the same slot and exe is not waiting on that
    // prompt: ac's Close Apps or profile switch may cancel it at any moment, so
    // it starts its own.
    await launch([slot1], undefined, 'acc')
    expect(heldElevatedCallbacks).toHaveLength(2)

    await launch([slot2])
    expect(heldElevatedCallbacks).toHaveLength(3)

    await killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    await launch([slot1])
    expect(heldElevatedCallbacks).toHaveLength(4)
  } finally {
    vi.useRealTimers()
  }
})

// The waiting clause is about the end of the launch, not its start: a prompt
// the user answers while this launch is still running is no longer waiting
// (CodeRabbit on #1128).
test('a slot left to an earlier prompt is not reported waiting once that prompt is answered (#873)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/Admin Two.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    spawnErrors.set('C:/Tools/Admin Two.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/Admin Two.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')
    const slot1 = { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    const slot2 = { key: 'customapp2', path: 'C:/Tools/Admin Two.exe' }

    const firstPromise = launchProfileApps(sender, 'ac', [slot1])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await firstPromise
    await vi.advanceTimersByTimeAsync(11000)
    processNames.clear()

    // Slot 1 is left to its first prompt; slot 2 raises its own and the
    // sequence waits on it. Meanwhile the user denies slot 1's prompt.
    const secondPromise = launchProfileApps(sender, 'ac', [slot1, slot2])
    await vi.advanceTimersByTimeAsync(100)
    expect(heldElevatedCallbacks).toHaveLength(2)
    heldElevatedCallbacks[0](makeAccessDeniedError())
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    const result = await secondPromise

    expect(result.message).toBe('No apps were started; 1 is waiting for administrator permission.')
  } finally {
    vi.useRealTimers()
  }
})

// The path scan awaits, and a Close Apps landing in it used to be reported by
// the loop, which the slot behind its prompt reached. That slot is filtered
// out now, so with everything else already running the launch would answer a
// Close Apps with a plain success (CodeRabbit on #1128). Untracked, so the tray
// leaves the prompt alone and the filter really does remove the slot.
test('a Close Apps during the path scan still reports the launch cancelled (#873)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App2.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/App2.exe' },
      profiles: {
        ac: {
          activeProfileId: 'quiet',
          profiles: [{ id: 'quiet', name: 'Quiet', trackingEnabled: false }]
        }
      }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')
    const slot1 = { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    const app2 = { key: 'customapp2', path: 'C:/Tools/App2.exe' }

    const firstPromise = launchProfileApps(sender, 'ac', [slot1])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await firstPromise
    await vi.advanceTimersByTimeAsync(11000)
    processNames.clear()
    // App2 is up, by name only, so the scan has to ask where it runs.
    processNames.add('app2.exe')

    const isPathScan = (call: (typeof execFileCalls)[number]) =>
      call.command === 'powershell.exe' && call.args.includes('-Command')
    const scansBefore = execFileCalls.filter(isPathScan).length
    const secondPromise = launchProfileApps(sender, 'ac', [slot1, app2])
    for (
      let step = 0;
      step < 50 && execFileCalls.filter(isPathScan).length === scansBefore;
      step++
    ) {
      await Promise.resolve()
    }
    expect(execFileCalls.filter(isPathScan).length).toBeGreaterThan(scansBefore)

    const killPromise = killLaunchedApps()
    await vi.advanceTimersByTimeAsync(0)
    await killPromise
    const result = await secondPromise

    expect(elevatedHostKills).toEqual([])
    expect(result).toMatchObject({ success: false, cancelled: true })
  } finally {
    vi.useRealTimers()
  }
})

// The count is what a canceller killed itself, returned to it, not a shared
// tally a later operation drains (#873). Two cancellers reaching for the same
// host in the same tick: the first kills it and reports it, the second finds
// nothing and reports nothing.
test('overlapping cancellers each report only the hosts they killed (#873)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps, cancelDepartingHandoffs } =
      await loadProcessModulesWithStore({ appPaths: { customapp1: 'C:/Tools/Admin Tool.exe' } })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    const killPromise = killLaunchedApps('ac')
    const departed = cancelDepartingHandoffs('ac', ['customapp1'])
    await vi.advanceTimersByTimeAsync(0)
    const killResult = await killPromise

    expect(elevatedHostKills).toEqual([0])
    expect(killResult.strandedConsentPrompts).toBe(1)
    expect(departed).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

// A host that already exited, its callback not yet run, is not killed, so its
// prompt is not stranded and nothing may say it was.
test('a kill that reaches a host already gone reports no stranded prompt (#873)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'C:/Tools/Admin Tool.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS } = await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      { key: 'customapp1', path: 'C:/Tools/Admin Tool.exe' }
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    await launchPromise

    elevatedHostKillFails = true
    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    const killResult = await killPromise

    expect(killResult.strandedConsentPrompts).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

// The BOUNDARY of the Close Apps guard above, pinned so the residual is a
// recorded decision rather than something a later reader discovers.
//
// `addOwner` never overwrites, so a tracked profile contributes a shared
// companion on its own and the target survives the untracked profile being
// skipped. The process is therefore still killed, exactly as it was before this
// PR, because back then the untracked profile contributed the same target
// itself. The guard only ever changed the case where NO tracked profile
// configures the app.
//
// #839 holds the decision on whether that should change. If it does, this test
// is the one to update, deliberately.
test('a shared companion is still a target when a tracked profile configures it too (#591)', async () => {
  processNames.add('garage61 telemetry agent.exe')

  const { killLaunchedApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: {
        activeProfileId: 'quiet',
        profiles: [{ id: 'quiet', name: 'Quiet', garage61: true, trackingEnabled: false }]
      },
      iracing: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', garage61: true }]
      }
    }
  })

  await killLaunchedApps()

  const killCalls = execFileCalls.filter((call) => call.command === 'taskkill')
  expect(killCalls.map((call) => call.args)).toContainEqual([
    '/IM',
    'garage61 telemetry agent.exe',
    '/T',
    '/F'
  ])
})

// The deferred half of the reconcile (Codex on #834). Saving the toggle DURING
// a launch is skipped on purpose, because the store's active profile is
// unreliable mid-sequence. Nothing else publishes when a sequence ENDS, though:
// every per-app publish runs before the unregister, and the poll stops outright
// once the last subscriber goes. So the sequence has to reconcile on its way
// out or the stale records can outlive the toggle indefinitely.
test('a toggle saved during a launch is applied when the sequence ends (#591)', async () => {
  markExistingPath('C:/Tools/SimHub.exe')
  markExistingPath('C:/Tools/CrewChief.exe')
  const profile: { id: string; name: string; trackingEnabled?: boolean } = {
    id: 'default',
    name: 'Default'
  }
  const { launchProfileApps, runningProcesses, getRunningApps } = await loadProcessModulesWithStore(
    {
      profiles: { ac: { activeProfileId: 'default', profiles: [profile] } },
      gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
    }
  )

  // Flipped WHILE the sequence is in flight: the first app's publish reconciles
  // and must skip this game, because a launch is active.
  spawnHooks.set('C:/Tools/SimHub.exe', () => {
    profile.trackingEnabled = false
  })

  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe', 'C:/Tools/CrewChief.exe'])

  // Both really started: turning tracking off is not cancelling the launch.
  expect(spawnCalls.map((call) => call.appPath)).toEqual(
    expect.arrayContaining(['C:/Tools/SimHub.exe', 'C:/Tools/CrewChief.exe'])
  )
  // And by the time the sequence returns, the toggle has been applied.
  expect(runningProcesses.size).toBe(0)
  await expect(getRunningApps()).resolves.toEqual([])
})

// The elevation warning is a PROMISE about what SimLauncher will do next, and
// it was made unconditionally (CodeRabbit on #834). Telling a fire-and-forget
// profile that we "will detect when it's running" is the same lie #591 exists
// to stop: we will not, deliberately.
test('the elevated warning does not promise detection to an untracked profile (#591)', async () => {
  markExistingPath('C:/Tools/Admin Tool.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
    profiles: {
      ac: {
        activeProfileId: 'quiet',
        profiles: [{ id: 'quiet', name: 'Quiet', trackingEnabled: false }]
      }
    }
  })
  spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())

  const result = await launchProfileApps(sender, 'ac', ['C:/Tools/Admin Tool.exe'])

  expect(result.warning).toContain('Process tracking is off for this profile')
  expect(result.warning).not.toContain('will detect when')
})

// The same launch with tracking on keeps the original promise, which is true
// there: the tasklist scan really does surface an elevated app it cannot close.
test('a tracked profile still gets the detection promise (#591)', async () => {
  markExistingPath('C:/Tools/Admin Tool.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    appPaths: { admin: 'C:/Tools/Admin Tool.exe' },
    profiles: {
      ac: { activeProfileId: 'loud', profiles: [{ id: 'loud', name: 'Loud' }] }
    }
  })
  spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())

  const result = await launchProfileApps(sender, 'ac', ['C:/Tools/Admin Tool.exe'])

  expect(result.warning).toContain('will detect when')
  expect(result.warning).not.toContain('Process tracking is off')
})

// Two elevated apps do not produce two warnings: the plural branch REPLACES the
// per-app ones with a count, so fixing the singular copy alone left the promise
// standing behind a second app (Codex on #834).
test('the plural elevated warning does not promise detection either (#591)', async () => {
  markExistingPath('C:/Tools/Admin Tool.exe')
  markExistingPath('C:/Tools/Admin Tool 2.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    appPaths: { admin: 'C:/Tools/Admin Tool.exe', admin2: 'C:/Tools/Admin Tool 2.exe' },
    profiles: {
      ac: {
        activeProfileId: 'quiet',
        profiles: [{ id: 'quiet', name: 'Quiet', trackingEnabled: false }]
      }
    }
  })
  spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
  spawnErrors.set('C:/Tools/Admin Tool 2.exe', makeAccessDeniedError())

  const result = await launchProfileApps(sender, 'ac', [
    'C:/Tools/Admin Tool.exe',
    'C:/Tools/Admin Tool 2.exe'
  ])

  expect(result.elevatedCount).toBe(2)
  expect(result.warning).toContain('2 apps requested administrator permission')
  expect(result.warning).toContain('Process tracking is off for this profile')
  expect(result.warning).not.toContain('will detect when')
})

// Same pairing as the singular case: with tracking on the plural promise is
// true, so the fix must not have flattened both branches into the safe wording.
test('a tracked profile still gets the plural detection promise (#591)', async () => {
  markExistingPath('C:/Tools/Admin Tool.exe')
  markExistingPath('C:/Tools/Admin Tool 2.exe')
  const { launchProfileApps } = await loadProcessModulesWithStore({
    appPaths: { admin: 'C:/Tools/Admin Tool.exe', admin2: 'C:/Tools/Admin Tool 2.exe' },
    profiles: {
      ac: { activeProfileId: 'loud', profiles: [{ id: 'loud', name: 'Loud' }] }
    }
  })
  spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
  spawnErrors.set('C:/Tools/Admin Tool 2.exe', makeAccessDeniedError())

  const result = await launchProfileApps(sender, 'ac', [
    'C:/Tools/Admin Tool.exe',
    'C:/Tools/Admin Tool 2.exe'
  ])

  expect(result.elevatedCount).toBe(2)
  expect(result.warning).toContain('will detect when')
  expect(result.warning).not.toContain('Process tracking is off')
})

// The fast-exit warning fires up to POST_LAUNCH_BLOCK_MS after the launch, so
// the launch-time tracking decision can be stale by the time it speaks (Codex on
// #834). The stored warning would be pruned by the reconcile on the next
// publish, but the toast is already on screen and cannot be retracted.
test('a toggle inside the post-launch window silences the fast-exit warning (#591)', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 4321,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Tools/Perplexity.exe')
  const profile: { id: string; name: string; trackingEnabled?: boolean } = {
    id: 'default',
    name: 'Default'
  }
  const { launchProfileApps, processNameMismatchWarnings } = await loadProcessModulesWithStore({
    profiles: { ac: { activeProfileId: 'default', profiles: [profile] } },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
  })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Tools/Perplexity.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise

  // Tracking goes off while the app is still inside the window, i.e. after the
  // sequence has ended and its own reconcile has already run.
  profile.trackingEnabled = false

  processNames.delete('perplexity.exe')
  processNames.add('perplexity-helper.exe')
  childHandlers.get('exit')?.()

  expect(processNameMismatchWarnings.size).toBe(0)
  expect(
    sender.send.mock.calls.filter(([channel]) => channel === 'process-name-mismatch-warning')
  ).toHaveLength(0)
})

// `isGame` was read back off the running record, and the reconcile can delete
// that record while the app is still alive. The exe being the game does not
// depend on us having recorded it, so it must not be looked up in something
// prunable (Codex on #834). Contrived path to reach the state, but it is the
// only one that reaches it with tracking back on.
test('the game exe keeps its toast suppressed after its record is pruned (#591)', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 5678,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }

  markExistingPath('C:/Games/AssettoCorsa.exe')
  const profile: { id: string; name: string; trackingEnabled?: boolean } = {
    id: 'default',
    name: 'Default'
  }
  const { launchProfileApps, publishRunningApps, runningProcesses, processNameMismatchWarnings } =
    await loadProcessModulesWithStore({
      profiles: { ac: { activeProfileId: 'default', profiles: [profile] } },
      gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
    })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)

  const launchPromise = launchProfileApps(sender, 'ac', ['C:/Games/AssettoCorsa.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise
  expect(runningProcesses.size).toBe(1)

  // Off, then the reconcile forgets the record, then the user changes their mind.
  profile.trackingEnabled = false
  await publishRunningApps('config')
  expect(runningProcesses.size).toBe(0)
  profile.trackingEnabled = true

  processNames.delete('assettocorsa.exe')
  processNames.add('acs.exe')
  childHandlers.get('exit')?.()

  // Tracking is on again, so the card warning is correct to appear.
  expect(processNameMismatchWarnings.size).toBe(1)
  // A launcher stub exiting fast is the normal pattern for the game exe, so the
  // toast stays suppressed. Nothing in the record survives to say so.
  expect(
    sender.send.mock.calls.filter(([channel]) => channel === 'process-name-mismatch-warning')
  ).toHaveLength(0)
})

// Against the REAL pathResolution/tasklist pipeline rather than the mocked
// one in running.test.ts: `resolveTrackedPathStates` awaits
// `findProcessesByName`'s PowerShell enumeration for any unfamiliar pid under
// a wanted name. spawn.ts's exit handler stores a mismatch warning
// SYNCHRONOUSLY on exit, and nothing stops it firing during that await, after
// this tick's `pathStates` already sampled the stub alive. Without the
// identity guard in running.ts, the forEach there reads that stale verdict as
// "the path is back" and deletes the warning in the very tick that created
// it (#961 round 2).
test('a stub exiting while a poll is in flight keeps its genuine warning (#961)', async () => {
  const childHandlers = new Map<string, (...args: unknown[]) => void>()
  const child = {
    pid: 1234,
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      childHandlers.set(event, handler)
      return child
    }),
    unref: vi.fn(),
    kill: vi.fn()
  }
  markExistingPath('C:/Games/StubLauncher.exe')
  const modules = await loadProcessModulesWithStore({
    gamePaths: { ac: 'C:/Games/StubLauncher.exe' },
    appPaths: {},
    profiles: {
      ac: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', trackedProcessPaths: [] }]
      }
    }
  })
  vi.mocked(await import('child_process')).spawn.mockReturnValueOnce(child as never)
  const launchPromise = modules.launchProfileApps(sender, 'ac', ['C:/Games/StubLauncher.exe'])
  childHandlers.get('spawn')?.()
  await launchPromise

  // The stub is alive at its configured path; a poll learns its pid's path.
  registerProcess('C:/Games/StubLauncher.exe', 'stublauncher.exe', '4321')
  processNames.add('stublauncher.exe')
  await modules.getRunningApps()

  // The next poll samples the machine while the stub is still alive, then is
  // slow (in production: findProcessesByName for some other fresh pid).
  let release!: () => void
  tasklistReadBlocker = new Promise<void>((resolve) => {
    release = resolve
  })
  const inFlight = modules.getRunningApps()

  // The stub exits inside the post-launch window: spawn.ts stores the warning.
  processNames.delete('stublauncher.exe')
  processRegistry.delete(normalizeRegistryKey('C:/Games/StubLauncher.exe'))
  childHandlers.get('exit')?.()
  expect(modules.processNameMismatchWarnings.size).toBe(1)

  release()
  await inFlight

  // Nothing came back. The genuine stub warning must be on screen.
  expect(modules.processNameMismatchWarnings.size).toBe(1)
  await expect(modules.getRunningApps()).resolves.toEqual([
    expect.objectContaining({ path: 'C:/Games/StubLauncher.exe', warning: expect.any(String) })
  ])
})

// Against the REAL adoption pipeline (getExternallyAdoptableGameKeys /
// getTrackedRunningApps), complementing the mocked version of this case in
// running.test.ts: deleting the handed-off entry on a bare flicker of the
// stub's own path, rather than deferring to the #978 handoff pass, loses the
// only thing keeping the game counted as launched once the flicker does not
// hold on the next tick (#961 round 2).
test('the stub path flickering back must not drop a handed-off game to idle (#961/#978)', async () => {
  const { getRunningApps, processNameMismatchWarnings } = await launchStubGameThatExits([
    'GameStandIn.exe'
  ])
  processNames.add('gamestandin.exe')
  await getRunningApps()
  expect(processNameMismatchWarnings.size).toBe(1)

  // The stub path is briefly observed running again while the real game runs.
  registerProcess('C:/Games/StubLauncher.exe', 'stublauncher.exe', '4321')
  processNames.add('stublauncher.exe')
  await getRunningApps()

  // It goes away again; the handed-off game is still running.
  processNames.delete('stublauncher.exe')
  processRegistry.delete(normalizeRegistryKey('C:/Games/StubLauncher.exe'))
  await expect(getRunningApps()).resolves.toEqual([
    expect.objectContaining({ path: 'GameStandIn.exe', gameKey: 'ac', tracked: true })
  ])
})

// #867: the debug snapshot's launch-gate and running-apps sections, read
// through the real launch loop and the real poll rather than seeded state.
test('the debug launch gate shows a running sequence, a late handoff outcome and the post-launch block (#867)', async () => {
  vi.useFakeTimers()
  try {
    markExistingPath('C:/Tools/Admin Tool.exe')
    markExistingPath('C:/Tools/App2.exe')
    spawnErrors.set('C:/Tools/Admin Tool.exe', makeAccessDeniedError())
    elevatedLaunchHangs = true
    storeData.launchDelayMs = 5000

    const { launchProfileApps, killLaunchedApps } = await loadProcessModulesWithStore({
      appPaths: { admin: 'C:/Tools/Admin Tool.exe', customapp2: 'C:/Tools/App2.exe' }
    })
    const { ELEVATED_HANDOFF_MAX_WAIT_MS, describeLaunchGate } =
      await import('../../src/main/processes/spawn')

    const launchPromise = launchProfileApps(sender, 'ac', [
      'C:/Tools/Admin Tool.exe',
      'C:/Tools/App2.exe'
    ])
    await vi.advanceTimersByTimeAsync(ELEVATED_HANDOFF_MAX_WAIT_MS)
    expect(describeLaunchGate().sequencesRunning).toEqual(['ac'])

    // Close Apps kills the still-pending host after the grace window, so its
    // true outcome can only travel through `lateElevatedOutcomes`.
    const killPromise = killLaunchedApps('ac')
    await vi.advanceTimersByTimeAsync(0)
    await killPromise
    expect(describeLaunchGate().lateElevatedOutcomes).toEqual([
      expect.objectContaining({ appPath: 'C:/Tools/Admin Tool.exe', outcome: 'cancelled' })
    ])

    await launchPromise
    expect(describeLaunchGate().sequencesRunning).toEqual([])
  } finally {
    vi.useRealTimers()
  }

  // A completed launch blocks the next one; the snapshot reports the remainder.
  const dateNow = vi.spyOn(Date, 'now').mockReturnValue(10_000)
  try {
    markExistingPath('C:/Tools/SimHub.exe')
    const { launchProfileApps } = await loadProcessModules()
    const { describeLaunchGate } = await import('../../src/main/processes/spawn')
    await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
    dateNow.mockReturnValue(12_000)
    expect(describeLaunchGate().postLaunchBlockRemainingMs).toBe(8000)
  } finally {
    dateNow.mockRestore()
  }
})

test('the debug running-apps section holds what the renderer was last sent (#867)', async () => {
  const webContents = createMockWebContents()
  markExistingPath('C:/Games/AssettoCorsa.exe')
  const { subscribeRunningApps, publishRunningApps } = await loadProcessModulesWithStore({
    profiles: {
      ac: { activeProfileId: 'default', profiles: [{ id: 'default', name: 'Default' }] }
    },
    gamePaths: { ac: 'C:/Games/AssettoCorsa.exe' }
  })
  const { describeRunningAppsMonitor } = await import('../../src/main/processes/running')

  const initial = await subscribeRunningApps(asWebContents(webContents))
  expect(describeRunningAppsMonitor()).toMatchObject({ subscribers: 1, lastSent: initial })

  processNames.add('assettocorsa.exe')
  await publishRunningApps('scan')
  const sent = webContents.send.mock.calls.at(-1)?.[1]
  expect(describeRunningAppsMonitor().lastSent).toEqual(sent)
  expect(describeRunningAppsMonitor().lastSent?.apps).toEqual([
    expect.objectContaining({ path: 'C:/Games/AssettoCorsa.exe', role: 'game' })
  ])

  // A scan the change-gate suppresses sent nothing, so the section must not move.
  await publishRunningApps('scan')
  expect(describeRunningAppsMonitor().lastSent).toEqual(sent)

  // A copy: editing what the snapshot returned does not rewrite the record.
  describeRunningAppsMonitor().lastSent?.apps.splice(0)
  expect(describeRunningAppsMonitor().lastSent?.apps).toHaveLength(1)
})

// #840: the scan read the store's active profile, and mid-switch the store
// still names the profile being left until the row commits. A switch from a
// tracked profile to one with tracking off therefore surfaced, as "adopted",
// companions under the tracked profile it was leaving: the incoming profile's
// launched apps are never recorded (#591), so the game looked started outside
// SimLauncher.
//
// While a switch claim is held (#987), the scan now judges the game by the
// INCOMING profile: tracking, the paths it tracks and each entry's role. The
// invariant every test below checks is that mid-switch the strip shows what
// it will show once the switch commits. Adoption itself is untouched, so a
// game started outside SimLauncher stays visible through a switch between two
// tracked profiles, a plain launch and Relaunch missing apps.
//
// Nothing is recorded in `runningProcesses` unless a test says so, which is
// the state of a game started outside SimLauncher: the game and SimHub run,
// and only adoption can surface them.
const SIMHUB = { id: 'simhub', enabled: true }
const CREWCHIEF = { id: 'crewchief', enabled: true }

// A function, not a constant: `storeData` holds the object itself, and a test
// that commits a switch writes its `activeProfileId`.
function adoptionStore(
  activeProfileId = 'tracked',
  acProfiles: Record<string, unknown>[] = [
    { id: 'tracked', name: 'Tracked', utilities: [SIMHUB] },
    { id: 'quiet', name: 'Quiet', trackingEnabled: false, utilities: [SIMHUB] },
    // Tracked like the first, and the only one with CrewChief.
    { id: 'crew', name: 'Crew', utilities: [SIMHUB, CREWCHIEF] }
  ]
) {
  return {
    profiles: {
      ac: { activeProfileId, profiles: acProfiles },
      // No companions, so no other profile asks about CrewChief's path.
      iracing: {
        activeProfileId: 'default',
        profiles: [{ id: 'default', name: 'Default', utilities: [] }]
      }
    },
    appPaths: { simhub: 'C:/Tools/SimHub.exe', crewchief: 'C:/Tools/CrewChief.exe' },
    gamePaths: { ac: 'C:/Games/acs.exe', iracing: 'C:/Games/iRacingUI.exe' }
  }
}

/**
 * The row's commit: the store names the incoming profile, then the claim ends.
 * A new object, as electron-store writes one: a tick that read the store
 * before the commit keeps what it read.
 */
function commitStoredProfile(gameKey: string, profileId: string): void {
  const profiles = structuredClone(storeData.profiles) as Record<
    string,
    { activeProfileId: string }
  >
  profiles[gameKey].activeProfileId = profileId
  storeData.profiles = profiles
}

const switchOwner = { id: 1, once: vi.fn() } as unknown as WebContents

function markRunning(executablePath: string, pid: string): void {
  markExistingPath(executablePath)
  registerProcess(executablePath, path.basename(executablePath), pid)
  processNames.add(path.basename(executablePath).toLowerCase())
}

function startedOutsideSimLauncher(): void {
  markRunning('C:/Games/acs.exe', '1000')
  markRunning('C:/Tools/SimHub.exe', '2000')
}

async function surfacedPaths(getRunningApps: () => Promise<{ path: string }[]>) {
  return (await getRunningApps()).map((app) => app.path)
}

// #840's acceptance. The game and a SimHub both profiles enable were started
// outside SimLauncher; the switch goes to the profile with tracking off. Red on
// the code that only stopped skipping adoption: it adopts the game and draws
// SimHub, tracked, under the profile being left.
test('a switch to a profile with tracking off never surfaces its companions mid-switch (#840)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore(adoptionStore())
  const claim = await import('../../src/main/processes/switchClaim')
  startedOutsideSimLauncher()

  // Control: with no switch, the game is adopted and the stored profile's
  // companion surfaces with it. Without this the assertion below proves nothing.
  expect(await surfacedPaths(getRunningApps)).toEqual(
    expect.arrayContaining(['C:/Games/acs.exe', 'C:/Tools/SimHub.exe'])
  )

  const token = claim.claimProfileSwitch('ac', switchOwner, 'quiet')
  const midSwitch = await surfacedPaths(getRunningApps)
  commitStoredProfile('ac', 'quiet')
  claim.commitProfileSwitch('ac', token)
  const committed = await surfacedPaths(getRunningApps)

  expect(midSwitch).not.toContain('C:/Tools/SimHub.exe')
  // The game loses its dot too, exactly as it does after the commit: a profile
  // with tracking off follows nothing it did not launch (#591).
  expect(midSwitch).not.toContain('C:/Games/acs.exe')
  expect(midSwitch).toEqual(committed)
})

// The cost of the adoption skip this replaced: a switch between two tracked
// profiles took the running game and its companions off the strip until the
// row committed.
test('a switch between tracked profiles keeps a game started outside visible throughout (#840)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore(adoptionStore())
  const claim = await import('../../src/main/processes/switchClaim')
  startedOutsideSimLauncher()

  const token = claim.claimProfileSwitch('ac', switchOwner, 'crew')
  const midSwitch = await surfacedPaths(getRunningApps)
  commitStoredProfile('ac', 'crew')
  claim.commitProfileSwitch('ac', token)

  expect(midSwitch).toEqual(expect.arrayContaining(['C:/Games/acs.exe', 'C:/Tools/SimHub.exe']))
  expect(midSwitch).toEqual(await surfacedPaths(getRunningApps))
})

// The poll answers "not asked" as running (`isTrackedPathRunning`), so a path
// only the incoming profile tracks has to be among the paths the tick
// resolves, or it is drawn whether it runs or not.
test('an app only the incoming profile has is drawn only while it runs (#840)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore(adoptionStore())
  const claim = await import('../../src/main/processes/switchClaim')
  startedOutsideSimLauncher()
  markExistingPath('C:/Tools/CrewChief.exe')

  claim.claimProfileSwitch('ac', switchOwner, 'crew')
  const notRunning = await surfacedPaths(getRunningApps)
  markRunning('C:/Tools/CrewChief.exe', '3000')
  const running = await surfacedPaths(getRunningApps)

  expect(notRunning).not.toContain('C:/Tools/CrewChief.exe')
  expect(running).toContain('C:/Tools/CrewChief.exe')
})

// The other direction. The switch records the incoming tracked profile's
// launches, and the row refreshes the running apps before it commits. That
// refresh pruned them on the authority of the profile being left, whose
// tracking is off (#591's reconcile): 1 record to 0, on main before #987 too.
test("a switch away from a profile with tracking off keeps its records through the row's refresh (#840)", async () => {
  const { getRunningApps, launchProfileApps, runningProcesses } = await loadProcessModulesWithStore(
    adoptionStore('quiet')
  )
  const claim = await import('../../src/main/processes/switchClaim')
  markExistingPath('C:/Tools/SimHub.exe')

  // The switch takes its claim after the close phase, then launches.
  claim.claimProfileSwitch('ac', switchOwner, 'tracked')
  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'], { profileId: 'tracked' })
  markRunning('C:/Tools/SimHub.exe', '2000')
  expect(runningProcesses.size).toBe(1)

  const refreshed = await surfacedPaths(getRunningApps)

  expect(runningProcesses.size).toBe(1)
  expect(refreshed).toContain('C:/Tools/SimHub.exe')
})

// Documented, not fixed: the same switch with its commit refused. The claim
// ends, the abandon publish reconciles against the store, which still names
// the profile with tracking off, and the records the switch just made are
// forgotten. Forgotten, never closed: the apps keep running, untracked, which
// is what a refused switch leaves on main today too, since the outgoing
// profile stays active and follows nothing it did not launch (#591).
test("a refused commit away from a profile with tracking off forgets the switch's records, and closes nothing (#840)", async () => {
  const { launchProfileApps, runningProcesses } = await loadProcessModulesWithStore(
    adoptionStore('quiet')
  )
  const claim = await import('../../src/main/processes/switchClaim')
  markExistingPath('C:/Tools/SimHub.exe')
  const token = claim.claimProfileSwitch('ac', switchOwner, 'tracked')
  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'], { profileId: 'tracked' })
  markRunning('C:/Tools/SimHub.exe', '2000')
  expect(runningProcesses.size).toBe(1)
  const killCallsBefore = execFileCalls.filter((call) => call.command === 'taskkill').length

  // What `set-active-profile` does with a refusal.
  claim.releaseProfileSwitch('ac', token)

  expect(runningProcesses.size).toBe(0)
  expect(execFileCalls.filter((call) => call.command === 'taskkill')).toHaveLength(killCallsBefore)
  expect(processNames.has('simhub.exe')).toBe(true)
})

// Astra on #1176. The commit's publish reconciles synchronously, before its
// first await, and with no window subscribed that is all it does. The reconcile
// skips a game whose claim is held, so it only forgets the records of a switch
// to a profile with tracking off once the claim has ended. `set-active-profile`
// therefore writes, ends the claim, and only then publishes (pinned in
// configProfileSwitchHandoff.test.ts); this pins the half that order relies on.
// No subscriber and no `getRunningApps`, which would reconcile on its own and
// hide the order.
test('a commit to a profile with tracking off forgets the records once its claim ends, with no window subscribed (#840)', async () => {
  const { launchProfileApps, runningProcesses, publishRunningApps } =
    await loadProcessModulesWithStore(adoptionStore('tracked'))
  const claim = await import('../../src/main/processes/switchClaim')
  markExistingPath('C:/Tools/SimHub.exe')
  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'], { profileId: 'tracked' })
  markRunning('C:/Tools/SimHub.exe', '2000')
  expect(runningProcesses.size).toBe(1)
  const token = claim.claimProfileSwitch('ac', switchOwner, 'quiet')

  // Published while the claim still holds the game: skipped, and kept.
  commitStoredProfile('ac', 'quiet')
  const tooEarly = publishRunningApps('config')
  expect(runningProcesses.size).toBe(1)
  await tooEarly

  // The order the commit uses: the claim ends, then the publish.
  claim.commitProfileSwitch('ac', token)
  const published = publishRunningApps('config')

  expect(runningProcesses.size).toBe(0)
  await published
})

// Astra on #1176. The claim changes how the scan VIEWS a game, never what it
// records. The #978 pass rewrites the stub's handoff, so it reads the stored
// profile: judged by an incoming profile that only lists Bootstrap.exe, the
// handoff moving on to RealGame.exe looked like the game closing, the record
// was deleted, and abandoning the switch could not bring it back.
test("a held switch does not rewrite a stub's handoff by the incoming profile (#840)", async () => {
  const { getRunningApps, processNameMismatchWarnings } = await launchStubGameThatExits([
    'Bootstrap.exe',
    'RealGame.exe'
  ])
  const acSet = (storeData.profiles as Record<string, { profiles: unknown[] }>).ac
  acSet.profiles.push({ id: 'lean', name: 'Lean', trackedProcessPaths: ['Bootstrap.exe'] })
  const claim = await import('../../src/main/processes/switchClaim')
  processNames.add('bootstrap.exe')
  await getRunningApps()

  const token = claim.claimProfileSwitch('ac', switchOwner, 'lean')
  processNames.add('realgame.exe')
  processNames.delete('bootstrap.exe')
  await getRunningApps()
  claim.releaseProfileSwitch('ac', token)

  expect(processNameMismatchWarnings.size).toBe(1)
  await expect(getRunningApps()).resolves.toEqual([
    expect.objectContaining({ path: 'RealGame.exe', gameKey: 'ac', tracked: true })
  ])
})

// A switch that never commits (refused, cancelled, failed, or timed out) ends
// its claim and the scan goes back to the stored profile. Nothing would tell
// the renderer: the row's own refresh drew the incoming profile, and the next
// scan compares equal to the last snapshot SENT, which still shows the stored
// one, so the change gate drops it. The end of the claim publishes instead.
test('a switch that ends without its commit republishes the stored profile (#840)', async () => {
  const { getRunningApps, subscribeRunningApps, publishRunningApps } =
    await loadProcessModulesWithStore(adoptionStore())
  const claim = await import('../../src/main/processes/switchClaim')
  startedOutsideSimLauncher()
  const webContents = createMockWebContents()
  await subscribeRunningApps(asWebContents(webContents))

  const token = claim.claimProfileSwitch('ac', switchOwner, 'quiet')
  // The row's refresh: answered, never published.
  expect(await surfacedPaths(getRunningApps)).toEqual([])
  webContents.send.mockClear()
  claim.releaseProfileSwitch('ac', token)
  // Queued behind the publish the release started, so this waits for it.
  await publishRunningApps('scan')

  const sent = webContents.send.mock.calls.map(
    ([, payload]) => payload as { reason: string; apps: { path: string }[] }
  )
  expect(sent).toEqual([
    expect.objectContaining({
      reason: 'config',
      apps: expect.arrayContaining([
        expect.objectContaining({ path: 'C:/Games/acs.exe' }),
        expect.objectContaining({ path: 'C:/Tools/SimHub.exe' })
      ])
    })
  ])
})

// CodeRabbit on #1176. A tick reads the store, then awaits the path
// resolution, then judges. A commit landing in that await used to leave it
// with the store from BEFORE the commit and no claim left to name the incoming
// profile, so it judged by the profile being left and surfaced its companions
// for one publish. The claim's incoming profile is now read in the same step
// as the store, so the tick judges by the incoming profile either way.
test('a commit landing mid-tick does not judge the game by the profile being left (#840)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore(adoptionStore())
  const claim = await import('../../src/main/processes/switchClaim')
  const running = await import('../../src/main/processes/running')
  startedOutsideSimLauncher()
  const token = claim.claimProfileSwitch('ac', switchOwner, 'quiet')

  // Observers run just before the tick reads the store. A microtask queued
  // there runs once the tick reaches its first await after that read, which is
  // the path resolution: exactly where a commit IPC can land.
  let committed = false
  running.registerProcessScanObserver(() => {
    if (committed) return
    committed = true
    queueMicrotask(() => {
      commitStoredProfile('ac', 'quiet')
      claim.commitProfileSwitch('ac', token)
    })
  })
  const acrossTheCommit = await surfacedPaths(getRunningApps)

  expect(committed).toBe(true)
  expect(claim.isProfileSwitchInFlight('ac')).toBe(false)
  expect(acrossTheCommit).not.toContain('C:/Tools/SimHub.exe')
})

// The incoming id is matched exactly. `resolveNamedProfile` would answer a
// deleted one with the FIRST profile, here the one with tracking off, and
// blank a game the stored profile still surfaces.
test('a claim naming a deleted profile is judged by the stored active one, not the first (#840)', async () => {
  const { getRunningApps } = await loadProcessModulesWithStore(
    adoptionStore('tracked', [
      { id: 'quiet', name: 'Quiet', trackingEnabled: false, utilities: [SIMHUB] },
      { id: 'tracked', name: 'Tracked', utilities: [SIMHUB] }
    ])
  )
  const claim = await import('../../src/main/processes/switchClaim')
  startedOutsideSimLauncher()

  claim.claimProfileSwitch('ac', switchOwner, 'deleted')

  expect(await surfacedPaths(getRunningApps)).toEqual(
    expect.arrayContaining(['C:/Games/acs.exe', 'C:/Tools/SimHub.exe'])
  )
})

// A plain launch, and Relaunch missing apps, start the stored active profile
// itself, so the store is right while they run and adoption has nothing to
// wait for. Both register the game's launch controller, which is what is held
// here: an earlier version of this fix skipped adoption for it, and the game
// and its companions left the strip for the whole sequence.
test('a game started outside stays adopted while its own launch or Relaunch missing apps runs (#840)', async () => {
  const { getRunningApps, registerActiveLaunch, unregisterActiveLaunch } =
    await loadProcessModulesWithStore(adoptionStore())
  startedOutsideSimLauncher()

  const controller = registerActiveLaunch('ac')
  const midLaunch = await surfacedPaths(getRunningApps)
  unregisterActiveLaunch('ac', controller)

  expect(midLaunch).toEqual(expect.arrayContaining(['C:/Games/acs.exe', 'C:/Tools/SimHub.exe']))
})

// Documented, not fixed: an app SimLauncher launched under the profile being
// left, which the incoming profile with tracking off also enables, stays in the
// strip through its launch record until the commit, and leaves it then. The
// record is real until the store says otherwise, and deleting it before the
// commit would lose it for good when the switch never commits.
test('a launched app both profiles share stays in the strip until the commit (#840)', async () => {
  const { getRunningApps, launchProfileApps, runningProcesses } =
    await loadProcessModulesWithStore(adoptionStore())
  const claim = await import('../../src/main/processes/switchClaim')
  markExistingPath('C:/Tools/SimHub.exe')
  await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
  markRunning('C:/Tools/SimHub.exe', '2000')

  const token = claim.claimProfileSwitch('ac', switchOwner, 'quiet')
  const midSwitch = await surfacedPaths(getRunningApps)
  const recordsMidSwitch = runningProcesses.size
  commitStoredProfile('ac', 'quiet')
  claim.commitProfileSwitch('ac', token)
  const committed = await surfacedPaths(getRunningApps)

  expect(midSwitch).toEqual(['C:/Tools/SimHub.exe'])
  expect(recordsMidSwitch).toBe(1)
  expect(committed).toEqual([])
  expect(runningProcesses.size).toBe(0)
})

test('a game started outside is still adopted while another game launches or switches (#840)', async () => {
  const { getRunningApps, registerActiveLaunch, unregisterActiveLaunch } =
    await loadProcessModulesWithStore(adoptionStore())
  const claim = await import('../../src/main/processes/switchClaim')
  startedOutsideSimLauncher()

  const controller = registerActiveLaunch('iracing')
  const token = claim.claimProfileSwitch('iracing', switchOwner, 'default')
  const whileOtherGameBusy = await surfacedPaths(getRunningApps)
  claim.releaseProfileSwitch('iracing', token)
  unregisterActiveLaunch('iracing', controller)

  expect(whileOtherGameBusy).toEqual(
    expect.arrayContaining(['C:/Games/acs.exe', 'C:/Tools/SimHub.exe'])
  )
})

// #987: the one question later PRs ask before main starts anything on its own
// (the watcher of PR 4): is any launch, pre-launch handler, settle window or
// held profile switch in the way? Each half alone must answer yes, or a watcher
// start could land in the gap that half covers.
test('isLaunchLockBusy is busy for each of its four halves alone, and idle with none (#987)', async () => {
  const dateNow = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
  try {
    markExistingPath('C:/Tools/SimHub.exe')
    const { launchProfileApps, registerActiveLaunch, unregisterActiveLaunch } =
      await loadProcessModules()
    const { isLaunchLockBusy } = await import('../../src/main/processes/spawn')
    const claim = await import('../../src/main/processes/switchClaim')

    expect(isLaunchLockBusy()).toBe(false)

    // A pre-launch handler: registered, not yet in launchProfileApps.
    const controller = registerActiveLaunch('ac')
    expect(isLaunchLockBusy()).toBe(true)
    unregisterActiveLaunch('ac', controller)
    expect(isLaunchLockBusy()).toBe(false)

    // A sequence inside launchProfileApps, sampled at its spawn.
    let busyDuringSequence: boolean | undefined
    spawnHooks.set('C:/Tools/SimHub.exe', () => {
      busyDuringSequence = isLaunchLockBusy()
    })
    await launchProfileApps(sender, 'ac', ['C:/Tools/SimHub.exe'])
    expect(busyDuringSequence).toBe(true)

    // The settle window the launch armed.
    expect(isLaunchLockBusy()).toBe(true)
    dateNow.mockReturnValue(1_000_000 + 60_000)
    expect(isLaunchLockBusy()).toBe(false)

    // A held profile switch.
    const token = claim.claimProfileSwitch('iracing', switchOwner, 'default')
    expect(isLaunchLockBusy()).toBe(true)
    claim.releaseProfileSwitch('iracing', token)
    expect(isLaunchLockBusy()).toBe(false)
  } finally {
    dateNow.mockRestore()
  }
})

test('the debug launch gate shows a held profile switch (#987)', async () => {
  await loadProcessModules()
  const { describeLaunchGate } = await import('../../src/main/processes/spawn')
  const claim = await import('../../src/main/processes/switchClaim')

  const token = claim.claimProfileSwitch('ac', switchOwner, 'tracked')
  const gate = describeLaunchGate()
  claim.releaseProfileSwitch('ac', token)

  expect(gate.profileSwitchClaims).toEqual([
    expect.objectContaining({ gameKey: 'ac', ownerId: 1, backstopArmed: false })
  ])
  expect(describeLaunchGate().profileSwitchClaims).toEqual([])
})

// #987: auto-close ends the apps that wait for the game through the function the
// profile switch uses. Nobody clicked that close, so it takes less than the
// switch does where taking is wrong, and as much as Close Apps where leaving is.
describe('killProfileApps for an automatic close (#987)', () => {
  const AGENT = 'garage61 telemetry agent.exe'
  const taskkillTargets = () =>
    execFileCalls
      .filter((call) => call.command === 'taskkill')
      .map((call) => call.args[call.args.findIndex((arg) => /^\/(PID|IM)$/.test(arg)) + 1])

  function runAt(appPath: string, pid: string) {
    markExistingPath(appPath)
    processNames.add(path.basename(appPath).toLowerCase())
    registerProcess(appPath, path.basename(appPath).toLowerCase(), pid)
  }

  test.each([
    ["another profile's game", { gamePaths: { acc: 'C:/Games/acc.exe' } }],
    [
      "a game's own process",
      {
        profiles: {
          acc: {
            activeProfileId: 'default',
            // No utilities, spelled out: this file's mock reads a missing list as
            // every app switched on, and ACC, which runs here, would hold App2.
            profiles: [
              { id: 'default', name: 'Default', utilities: [], trackedProcessPaths: ['acc.exe'] }
            ]
          }
        }
      }
    ]
  ])('it never ends %s that a slot points at', async (_what, config) => {
    runAt('C:/Games/acc.exe', '4001')
    runAt('C:/Tools/App2.exe', '4002')
    const { killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'C:/Games/acc.exe', customapp2: 'C:/Tools/App2.exe' },
      ...config
    })

    await killProfileApps('ac', killEntries('C:/Games/acc.exe', 'C:/Tools/App2.exe'), {
      automatic: true
    })

    expect(taskkillTargets()).toEqual(['4002'])
  })

  test('it closes both of two same-named apps at different paths', async () => {
    runAt('C:/Tools/One/Overlay.exe', '4001')
    runAt('C:/Tools/Two/Overlay.exe', '4002')
    const { killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'C:/Tools/One/Overlay.exe', customapp2: 'C:/Tools/Two/Overlay.exe' }
    })

    await killProfileApps(
      'ac',
      killEntries('C:/Tools/One/Overlay.exe', 'C:/Tools/Two/Overlay.exe'),
      { automatic: true }
    )

    expect(taskkillTargets().sort()).toEqual(['4001', '4002'])
  })

  // A bare name gets this far when the file sits in the working directory. The
  // only way to close one that SimLauncher did not start is `/IM`, which ends
  // every process of that name, so it stays open, as Close Apps leaves it (#932,
  // Codex on #1198).
  test('it leaves an app that is set up by its bare name alone', async () => {
    markExistingPath('Overlay.exe')
    runAt('C:/Elsewhere/Overlay.exe', '4001')
    runAt('C:/Tools/App2.exe', '4002')
    const { killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'Overlay.exe', customapp2: 'C:/Tools/App2.exe' }
    })

    const result = await killProfileApps('ac', killEntries('Overlay.exe', 'C:/Tools/App2.exe'), {
      automatic: true
    })

    expect(taskkillTargets()).toEqual(['4002'])
    expect(result).toMatchObject({ success: true, closedCount: 1, failedCount: 0 })
  })

  test('it closes a bare-name app that SimLauncher started, by its process id', async () => {
    markExistingPath('Overlay.exe')
    runAt('C:/Elsewhere/Overlay.exe', '4001')
    const { killProfileApps, launchProfileApps } = await loadProcessModulesWithStore({
      appPaths: { customapp1: 'Overlay.exe' }
    })
    processNames.delete('overlay.exe')
    await launchProfileApps(sender, 'ac', ['Overlay.exe'])
    processNames.add('overlay.exe')

    await killProfileApps('ac', killEntries('Overlay.exe'), { automatic: true })

    expect(taskkillTargets()).toEqual(['1234'])
  })

  // Garage 61 leaves an agent running under another name. Close Apps ends it by
  // that name, and the group it belongs to has to as well.
  test('it closes the background agent of an app in the group', async () => {
    runAt('C:/Tools/Garage61.exe', '4001')
    processNames.add(AGENT)
    const { killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { garage61: 'C:/Tools/Garage61.exe' }
    })

    await killProfileApps('ac', killEntries('C:/Tools/Garage61.exe'), { automatic: true })

    expect(taskkillTargets().sort()).toEqual(['4001', AGENT])
  })

  // The agent has a slot of its own, one that starts with Launch, so it goes on
  // with that group (CodeRabbit).
  test('it leaves an agent that another slot of the profile points at', async () => {
    runAt('C:/Tools/Garage61.exe', '4001')
    runAt(`C:/Tools/${AGENT}`, '4002')
    const { killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { garage61: 'C:/Tools/Garage61.exe', customapp2: `C:/Tools/${AGENT}` },
      profiles: {
        ac: {
          activeProfileId: 'default',
          profiles: [
            {
              id: 'default',
              name: 'Default',
              utilities: [
                { id: 'garage61', enabled: true, startWhen: 'gameRunning' },
                { id: 'customapp2', enabled: true }
              ]
            }
          ]
        }
      }
    })

    await killProfileApps('ac', [{ key: 'garage61', path: 'C:/Tools/Garage61.exe' }], {
      automatic: true
    })

    expect(taskkillTargets()).toEqual(['4001'])
  })

  test('another live game holds that agent as well as the app (#878)', async () => {
    runAt('C:/Tools/Garage61.exe', '4001')
    runAt('C:/Tools/App2.exe', '4002')
    processNames.add(AGENT)
    markExistingPath('C:/Games/acc.exe')
    const { killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { garage61: 'C:/Tools/Garage61.exe', customapp2: 'C:/Tools/App2.exe' },
      gamePaths: { acc: 'C:/Games/acc.exe' },
      profiles: {
        acc: {
          activeProfileId: 'default',
          profiles: [
            { id: 'default', name: 'Default', utilities: [{ id: 'garage61', enabled: true }] }
          ]
        }
      }
    })
    const group = killEntries('C:/Tools/Garage61.exe', 'C:/Tools/App2.exe')

    processNames.add('acc.exe')
    await killProfileApps('ac', group, { automatic: true })
    expect(taskkillTargets()).toEqual(['4002'])

    // The control: with ACC gone, the same call takes both.
    processNames.delete('acc.exe')
    execFileCalls.length = 0
    await killProfileApps('ac', group, { automatic: true })
    expect(taskkillTargets().sort()).toEqual(['4001', AGENT])
  })

  // Two paths are two apps, and an agent is closed by its image name, so a held
  // app is matched by path where both sides have one and by name otherwise.
  test('another live game holds an app by its path, and an agent by its name (#878)', async () => {
    runAt('C:/Tools/One/Overlay.exe', '4001')
    runAt('C:/Tools/Garage61.exe', '4002')
    runAt(`C:/Tools/${AGENT}`, '4003')
    markExistingPath('C:/Tools/Two/Overlay.exe')
    markExistingPath('C:/Games/acc.exe')
    processNames.add('acc.exe')
    const { killProfileApps } = await loadProcessModulesWithStore({
      appPaths: {
        customapp1: 'C:/Tools/One/Overlay.exe',
        garage61: 'C:/Tools/Garage61.exe',
        customapp2: 'C:/Tools/Two/Overlay.exe',
        customapp3: `C:/Tools/${AGENT}`
      },
      gamePaths: { acc: 'C:/Games/acc.exe' },
      profiles: {
        acc: {
          activeProfileId: 'default',
          profiles: [
            {
              id: 'default',
              name: 'Default',
              utilities: [
                { id: 'customapp2', enabled: true },
                { id: 'customapp3', enabled: true }
              ]
            }
          ]
        }
      }
    })

    await killProfileApps(
      'ac',
      [
        { key: 'customapp1', path: 'C:/Tools/One/Overlay.exe' },
        { key: 'garage61', path: 'C:/Tools/Garage61.exe' }
      ],
      { automatic: true }
    )

    expect(taskkillTargets().sort()).toEqual(['4001', '4002'])
  })

  // A switch is the user's own action on this game. What it closes is decided
  // by the plan the user saw (#879), not by what another game is doing.
  test('a profile switch closes what it always did, another live game or not', async () => {
    runAt('C:/Tools/App2.exe', '4002')
    runAt('C:/Games/acc.exe', '4001')
    const { killProfileApps } = await loadProcessModulesWithStore({
      appPaths: { customapp2: 'C:/Tools/App2.exe' },
      gamePaths: { acc: 'C:/Games/acc.exe' },
      profiles: {
        acc: {
          activeProfileId: 'default',
          profiles: [
            { id: 'default', name: 'Default', utilities: [{ id: 'customapp2', enabled: true }] }
          ]
        }
      }
    })

    await killProfileApps('ac', killEntries('C:/Tools/App2.exe'))

    expect(taskkillTargets()).toEqual(['4002'])
  })
})
