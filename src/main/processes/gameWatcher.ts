import type { WebContents } from 'electron'

import { writeAppErrorLog } from '../errorLog'
import {
  buildActiveProfileLaunchEntries,
  getActiveProfileForGame,
  hasGameRunningUtilities,
  isProcessTrackingEnabled
} from '../profiles'
import { getStoredStringRecord } from '../store'
import { getExeName } from '../utils'
import type { WatcherOrigin, WatcherPhase } from '../../shared/launchState'

import { getCloseAppsEpoch, isCloseRunning, onCloseAppsRequested } from './closeAppsSignal'
import { getGameOwnProcessNames, getLauncherExeName, hasContestedExeName } from './gameIdentity'
import { setWatcherState } from './launchState'
import { registerProcessScanObserver, type ProcessScanObserver } from './running'
import { isLaunchLockBusy, launchProfileApps } from './spawn'
import {
  processNameMismatchWarnings,
  registerActiveLaunch,
  runningProcesses,
  unregisterActiveLaunch
} from './state'
import {
  invalidateProcessNameCache,
  readRunningProcessNames,
  type RunningProcessNamesResult,
  type TasklistProcess
} from './tasklist'
import type { LaunchResult } from './types'

/**
 * The game watcher (#987): starts a profile's apps that wait for the game once
 * the game's own process appears, and again for every race of one launcher
 * session.
 *
 * Launch starts the apps that start with Launch (the launcher among them, say
 * Content Manager) and arms a watcher for the game, with a baseline of the
 * game's own process IDs taken before anything started. A process ID that is
 * not in the baseline is a new instance of the game: a race. The watcher then
 * queues for main's launch lock and runs a short launch of the waiting apps.
 * When the race ends it waits for the next one, until the launcher closes or
 * the user presses Close Apps.
 *
 * It adds no polling of its own (decision of 2026-10-11): it observes the
 * running-apps poll's raw reads, which hold their fast cadence while any
 * watcher is armed (`hasArmedGameWatchers`). Its one read of its own is the
 * fresh re-check right before a start.
 */

/** The push channel for the result of a watcher's launch. The preload listens on it. */
export const GAME_WATCHER_LAUNCH_RESULT_CHANNEL = 'game-watcher-launch-result'

/**
 * Session 0 runs Windows services, never a game the user plays, so a process
 * there is never an instance of the game.
 *
 * Measured for #857: `acs.exe` started by Content Manager runs in the user's
 * session (1), as any app started from the desktop does. A game in session 0
 * would never be seen as a race.
 */
const SERVICES_SESSION_ID = 0

// User-facing, so no em dashes. Shown as the launch's warning toast when a
// watcher cannot arm.
const NOT_STARTING = 'Apps set to start when the game is running will not start'
const TRACKING_OFF_WARNING =
  'Turn on "Watch what\'s running" to start apps when the game is detected.'

interface WatcherInputs {
  /**
   * Everything the watcher was armed against, compared by value on every scan.
   * It changes with a profile switch, an edit of the waiting apps, of the
   * game's own processes, or of the game path, and any change re-arms the
   * watcher (Decision 8 of 2026-12-08).
   */
  key: string
  ownNames: ReadonlySet<string>
  launcherName: string | undefined
}

type ResolvedInputs =
  { ok: true; inputs: WatcherInputs } | { ok: false; reason: string; warning: string }

interface GameWatcher {
  origin: WatcherOrigin
  phase: WatcherPhase
  inputs: WatcherInputs
  /** Own-process IDs that were running before the watch began, or since the last race. */
  baselinePids: Set<number>
  /** Own-process IDs of the race the waiting apps are queued or started for. */
  sessionPids: Set<number>
  launcherSeen: boolean
  /** Close Apps' epoch when the watcher armed or last re-baselined. */
  closeAppsEpoch: number
  /**
   * Close Apps ran while the apps were starting or the race ran. The next scan
   * takes the running race into the baseline, so the watcher waits for a new
   * one rather than starting again what the user just closed.
   */
  needsRebaseline: boolean
  /** Order of entering `queued`, so queued games start first in, first out. */
  queuedAt: number
}

export type ArmLaunchWatcherResult =
  { armed: true } | { armed: false; reason: string; warning: string }

/** What the watcher needs from the window, injected at boot so this module never imports it. */
export interface GameWatcherHost {
  /** The window's webContents, which a launch reports through; null while no window exists. */
  getSender: () => WebContents | null
  send: (channel: string, payload: unknown) => void
}

const watchers = new Map<string, GameWatcher>()
// Why each game's last watcher ended, for the debug snapshot.
const lastDisarmReasons = new Map<string, string>()
let host: GameWatcherHost | null = null
let stopCloseAppsListener: (() => void) | null = null
let observerRegistered = false
// Active profile id of each game whose Launch is live with no watcher, as of
// the last scan. A change between two scans is a profile switch.
const unwatchedLaunchProfiles = new Map<string, unknown>()
// One start at a time across games: main's launch lock admits one sequence.
let startInFlight: string | null = null
let queueCounter = 0

/**
 * The game's own processes in one read: every matching PID, and those of them
 * not in `baselinePids`, which are new instances of the game.
 *
 * `livePids` is what a caller prunes its baseline to, so a PID that left and
 * is later reused by a new instance counts as new. Exported for #625.
 */
export function findNewInstances(
  processes: readonly TasklistProcess[],
  names: ReadonlySet<string>,
  baselinePids: ReadonlySet<number>
): { newPids: number[]; livePids: Set<number> } {
  const livePids = new Set<number>()
  processes.forEach((process) => {
    if (process.sessionId !== SERVICES_SESSION_ID && names.has(process.name.toLowerCase())) {
      livePids.add(process.processId)
    }
  })
  return { newPids: [...livePids].filter((pid) => !baselinePids.has(pid)), livePids }
}

function refuse(reason: string, warning: string): ResolvedInputs {
  return { ok: false, reason, warning }
}

/**
 * What the watcher watches for, from the active profile as it is now, or why
 * it cannot watch at all.
 */
function resolveInputs(gameKey: string): ResolvedInputs {
  const profile = getActiveProfileForGame(gameKey)
  // Tracking off means SimLauncher does not follow this game's processes
  // (#591), and the second group is unavailable with it (decision 2 of
  // 2026-12-21).
  if (!isProcessTrackingEnabled(profile)) {
    return refuse('process tracking is off', TRACKING_OFF_WARNING)
  }
  const ownNames = getGameOwnProcessNames(gameKey, profile)
  if (ownNames.size === 0) {
    return refuse('no game process is set', `${NOT_STARTING}: the game's executable is not set.`)
  }
  // One process would be the game of two profiles at once and start the
  // waiting apps of both, the #674 collision class auto-close refuses on too.
  if (hasContestedExeName(gameKey)) {
    return refuse(
      'another game watches the same exe name',
      `${NOT_STARTING}: another game uses the same executable, so SimLauncher cannot tell which one is running.`
    )
  }
  // A companion under one of the game's own names would start a race by
  // itself, the moment Launch starts it (#357). Refused rather than guessed.
  const sharedName = buildActiveProfileLaunchEntries(gameKey)
    .filter((entry) => entry.key !== gameKey)
    .map((entry) => getExeName(entry.path))
    .find((exeName) => ownNames.has(exeName))
  if (sharedName) {
    return refuse(
      `${sharedName} is both a companion and a game process`,
      `${NOT_STARTING}: ${sharedName} is both a companion app and one of the game's executables.`
    )
  }

  const launcherName = getLauncherExeName(gameKey, ownNames)
  const profileId = profile?.id
  const key = JSON.stringify({
    profileId: typeof profileId === 'string' ? profileId : null,
    gamePath: getStoredStringRecord('gamePaths')[gameKey] ?? null,
    ownNames: [...ownNames].sort(),
    launcherName: launcherName ?? null,
    waiting: buildActiveProfileLaunchEntries(gameKey, 'gameRunning').map((entry) => [
      entry.key,
      entry.path
    ])
  })
  return { ok: true, inputs: { key, ownNames, launcherName } }
}

function setPhase(gameKey: string, watcher: GameWatcher, phase: WatcherPhase): void {
  watcher.phase = phase
  if (phase === 'queued') {
    queueCounter += 1
    watcher.queuedAt = queueCounter
  }
  setWatcherState(gameKey, { origin: watcher.origin, phase })
}

/** Ends a game's watch. A no-op when none is armed, apart from noting the reason. */
export function disarmGameWatcher(gameKey: string, reason: string): void {
  lastDisarmReasons.set(gameKey, reason)
  if (watchers.delete(gameKey)) {
    setWatcherState(gameKey, null)
  }
}

export function isGameWatcherArmed(gameKey: string): boolean {
  return watchers.has(gameKey)
}

/**
 * Whether the waiting apps were started for a race that still runs. Only then
 * do Relaunch missing apps and a profile switch start them as well; outside a
 * race they belong to the watcher (#987).
 */
export function isGameWatcherInSession(gameKey: string): boolean {
  return watchers.get(gameKey)?.phase === 'inSession'
}

/**
 * Arms the watch Launch asks for, against `baseline`: the process list read
 * before Launch started anything, so a game Launch itself starts (Game position
 * First, game path `acs.exe`) is a new instance.
 *
 * Launch during a race keeps that race: its waiting apps are queued, starting
 * or running already.
 */
export function armLaunchWatcher(
  gameKey: string,
  baseline: readonly TasklistProcess[]
): ArmLaunchWatcherResult {
  const resolved = resolveInputs(gameKey)
  if (!resolved.ok) {
    disarmGameWatcher(gameKey, resolved.reason)
    return { armed: false, reason: resolved.reason, warning: resolved.warning }
  }
  const existing = watchers.get(gameKey)
  if (existing && existing.phase !== 'waiting') {
    return { armed: true }
  }
  const { ownNames, launcherName } = resolved.inputs
  watchers.set(gameKey, {
    origin: 'launch',
    phase: 'waiting',
    inputs: resolved.inputs,
    baselinePids: findNewInstances(baseline, ownNames, new Set()).livePids,
    sessionPids: new Set(),
    // A launcher open before Launch counts as seen: it can close while the
    // with-Launch apps start, before any scan (CodeRabbit on #1189).
    launcherSeen: baseline.some((process) => process.name.toLowerCase() === launcherName),
    closeAppsEpoch: getCloseAppsEpoch(gameKey),
    needsRebaseline: false,
    queuedAt: 0
  })
  lastDisarmReasons.delete(gameKey)
  setWatcherState(gameKey, { origin: 'launch', phase: 'waiting' })
  return { armed: true }
}

/**
 * A changed configuration re-arms rather than cancels (Decision 8): a fresh
 * baseline of the game's processes running now, under the new names. A race
 * that is running under the new names stays the race; anything else waits for
 * the next one.
 */
function rearm(
  gameKey: string,
  watcher: GameWatcher,
  inputs: WatcherInputs,
  processes: readonly TasklistProcess[]
): void {
  const { livePids } = findNewInstances(processes, inputs.ownNames, new Set())
  const surviving = [...watcher.sessionPids].filter((pid) => livePids.has(pid))
  if (inputs.launcherName !== watcher.inputs.launcherName) {
    watcher.launcherSeen = false
  }
  watcher.inputs = inputs
  watcher.baselinePids = livePids
  if (watcher.phase !== 'waiting' && surviving.length > 0) {
    watcher.sessionPids = new Set(surviving)
    return
  }
  watcher.sessionPids = new Set()
  setPhase(gameKey, watcher, 'waiting')
}

/**
 * A launch-origin watch of a game started directly, with no launcher in front
 * of it, lasts one race: there is no next one without the user starting the
 * game again.
 */
function lastsOneRace(watcher: GameWatcher): boolean {
  return watcher.origin === 'launch' && watcher.inputs.launcherName === undefined
}

/**
 * The race is over, or Close Apps ended the watcher's part in it. A watch that
 * lasts one race ends with it; anything else waits for the next race.
 */
function endSession(gameKey: string, watcher: GameWatcher, reason = 'the game exited'): void {
  watcher.sessionPids = new Set()
  if (lastsOneRace(watcher)) {
    disarmGameWatcher(gameKey, reason)
    return
  }
  setPhase(gameKey, watcher, 'waiting')
}

// A launcher stub that handed off to the game exits seconds after Launch, and
// spawn.ts records exactly that as a name-mismatch warning on the game's entry.
// While one stands, the launcher's absence is the hand-off, not the user
// closing it.
function hasStubHandoff(gameKey: string): boolean {
  return [...processNameMismatchWarnings.values()].some(
    (warning) => warning.isGame && warning.gameKey === gameKey
  )
}

/**
 * Noted in every phase (Codex on #1189). The first scan after Launch can
 * already hold the race, and a launcher only seen then would otherwise never
 * count as seen: its closing during that race would not end the wait.
 */
function noteLauncher(watcher: GameWatcher, processNames: ReadonlySet<string>): void {
  const { launcherName } = watcher.inputs
  if (launcherName !== undefined && processNames.has(launcherName)) {
    watcher.launcherSeen = true
  }
}

/**
 * A launch-origin wait ends when the launcher closes outside a race, for
 * example Content Manager opened only to change mods. "Closed" needs it seen
 * first, so a launcher that never started does not end a wait it never
 * joined, and needs the game's own processes gone too, which a launcher
 * closing during a race never satisfies.
 */
function checkLauncherClosed(
  gameKey: string,
  watcher: GameWatcher,
  processNames: ReadonlySet<string>
): void {
  const { launcherName } = watcher.inputs
  if (
    launcherName !== undefined &&
    watcher.launcherSeen &&
    !processNames.has(launcherName) &&
    ![...watcher.inputs.ownNames].some((exeName) => processNames.has(exeName)) &&
    !hasStubHandoff(gameKey)
  ) {
    disarmGameWatcher(gameKey, 'the launcher closed')
  }
}

function observeWatcher(
  gameKey: string,
  watcher: GameWatcher,
  { processes, processNames }: RunningProcessNamesResult
): void {
  // Its own launch is running. What the race did meanwhile is read once the
  // launch returns.
  if (watcher.phase === 'starting') {
    noteLauncher(watcher, processNames)
    return
  }
  const resolved = resolveInputs(gameKey)
  if (!resolved.ok) {
    disarmGameWatcher(gameKey, resolved.reason)
    return
  }
  if (resolved.inputs.key !== watcher.inputs.key) {
    rearm(gameKey, watcher, resolved.inputs, processes)
  }
  noteLauncher(watcher, processNames)

  const { ownNames } = watcher.inputs
  const { newPids, livePids } = findNewInstances(processes, ownNames, watcher.baselinePids)
  watcher.baselinePids = new Set([...watcher.baselinePids].filter((pid) => livePids.has(pid)))

  if (watcher.needsRebaseline) {
    watcher.needsRebaseline = false
    watcher.closeAppsEpoch = getCloseAppsEpoch(gameKey)
    const closedRaceGone =
      watcher.sessionPids.size > 0 && ![...watcher.sessionPids].some((pid) => livePids.has(pid))
    if (closedRaceGone && newPids.length > 0 && !lastsOneRace(watcher)) {
      // The closed race ended and the next one began before this scan. Close
      // Apps was about the closed one (CodeRabbit on #1189).
      watcher.sessionPids = new Set(newPids)
      setPhase(gameKey, watcher, 'queued')
    } else {
      watcher.baselinePids = livePids
      endSession(gameKey, watcher, 'Close Apps during a game started directly')
    }
  } else if (watcher.phase === 'waiting') {
    if (newPids.length > 0) {
      watcher.sessionPids = new Set(newPids)
      setPhase(gameKey, watcher, 'queued')
    }
  } else {
    const alive = [...watcher.sessionPids].filter((pid) => livePids.has(pid))
    const unknown = newPids.filter((pid) => !watcher.sessionPids.has(pid))
    if (alive.length > 0) {
      // A second process of the same race, or one that restarted while
      // another kept running, belongs to the race.
      watcher.sessionPids = new Set([...alive, ...unknown])
    } else if (unknown.length > 0) {
      // The race ended and the next one began between two scans.
      watcher.sessionPids = new Set(unknown)
      setPhase(gameKey, watcher, 'queued')
    } else {
      endSession(gameKey, watcher)
    }
  }

  // Only a wait Launch armed ends with the launcher. During a race the
  // launcher may close and the race goes on (2026-12-21).
  if (
    watchers.get(gameKey) === watcher &&
    watcher.phase === 'waiting' &&
    watcher.origin === 'launch'
  ) {
    checkLauncherClosed(gameKey, watcher, processNames)
  }
}

/**
 * A switch into a profile with apps that wait for the game, while the game's
 * Launch is live and nothing watches it, arms the watch that Launch would have
 * (Codex on #1189): a Launch of a profile without such apps arms none, so
 * Decision 8's re-arm has nothing to act on. Against this read, so a race
 * already running does not count, as a stale process at Launch does not.
 *
 * "Live" is a launcher SimLauncher started as the game path and that still
 * runs: `runningProcesses` keeps it until a scan sees it stop. A game started
 * directly has only the race running now, which does not count, and no
 * launcher whose closing would end the wait. A game started outside
 * SimLauncher is PR 7's. Any change of the active profile counts, the
 * editor's save of another profile as much as the row's switch.
 */
function armAfterSwitch({ processes, processNames }: RunningProcessNamesResult): void {
  const launchedLaunchers = new Map<string, Set<string>>()
  runningProcesses.forEach(({ gameKey, isGame, path }) => {
    if (isGame && !watchers.has(gameKey)) {
      const exeNames = launchedLaunchers.get(gameKey) ?? new Set<string>()
      launchedLaunchers.set(gameKey, exeNames.add(getExeName(path)))
    }
  })
  Array.from(unwatchedLaunchProfiles.keys())
    .filter((gameKey) => !launchedLaunchers.has(gameKey))
    .forEach((gameKey) => unwatchedLaunchProfiles.delete(gameKey))
  launchedLaunchers.forEach((exeNames, gameKey) => {
    const profile = getActiveProfileForGame(gameKey)
    const switched =
      unwatchedLaunchProfiles.has(gameKey) && unwatchedLaunchProfiles.get(gameKey) !== profile?.id
    unwatchedLaunchProfiles.set(gameKey, profile?.id)
    if (!switched || !profile || !hasGameRunningUtilities(profile)) {
      return
    }
    const resolved = resolveInputs(gameKey)
    const launcherName = resolved.ok ? resolved.inputs.launcherName : undefined
    if (launcherName && exeNames.has(launcherName) && processNames.has(launcherName)) {
      armLaunchWatcher(gameKey, processes)
    }
  })
}

/**
 * Observes one raw read of the running-apps poll. Synchronous: it never awaits
 * inside the scan, and a start it decides on runs after it.
 */
export const observeForWatchers: ProcessScanObserver = (read: RunningProcessNamesResult): void => {
  // A failed read is no observation (criterion 5). Its list is empty because
  // nothing could be read, not because everything exited, so nothing below may
  // run on it: no race ending, no launcher closing, no new process.
  if (!read.succeeded) {
    return
  }
  armAfterSwitch(read)
  Array.from(watchers).forEach(([gameKey, watcher]) => observeWatcher(gameKey, watcher, read))
  startNextQueued()
}

function startNextQueued(): void {
  if (startInFlight !== null) {
    return
  }
  // A game whose apps are still being closed keeps its place and lets the games
  // behind it go first. The scan that follows every close starts it.
  const next = Array.from(watchers)
    .filter(([gameKey, watcher]) => watcher.phase === 'queued' && !isCloseRunning(gameKey))
    .sort(([, a], [, b]) => a.queuedAt - b.queuedAt)[0]
  if (next) {
    void tryStartWaitingApps(next[0])
  }
}

/**
 * Starts a queued game's waiting apps, or leaves it queued for the next scan.
 * Never throws: it runs detached from the scan that queued it.
 */
async function tryStartWaitingApps(gameKey: string): Promise<void> {
  const watcher = watchers.get(gameKey)
  // Main's lock is taken (a launch, its settle window, a profile switch): stay
  // queued. Every scan retries, which is how the watcher queues for the lock
  // rather than failing (decision of 2026-10-11).
  if (!watcher || watcher.phase !== 'queued' || startInFlight !== null || isLaunchLockBusy()) {
    return
  }
  startInFlight = gameKey
  try {
    await startWaitingApps(gameKey, watcher)
  } catch (err) {
    // A throw before the launch leaves the game queued for the next scan; the
    // launch's own `finally` has already moved it on from `starting`.
    const detail = err instanceof Error ? err.message : String(err)
    console.error(`Starting the apps that wait for ${gameKey} failed:`, err)
    writeAppErrorLog('gameWatcher', `[${gameKey}] Starting the waiting apps failed: ${detail}`)
  } finally {
    startInFlight = null
  }
}

/**
 * The re-check right before the start (criterion 5), on a fresh read rather
 * than the scan that queued it: the game may have exited, the profile may
 * have changed, and the user may have pressed Close Apps since. Anything that
 * fails here is left for the next scan, which sees the same change.
 */
async function startWaitingApps(gameKey: string, watcher: GameWatcher): Promise<void> {
  const { key } = watcher.inputs
  const { closeAppsEpoch } = watcher
  invalidateProcessNameCache()
  const read = await readRunningProcessNames()

  // Disarmed by Close Apps or the launcher closing, or sent back by a scan.
  if (watchers.get(gameKey) !== watcher || watcher.phase !== 'queued') {
    return
  }
  // Could not look: stay queued.
  if (!read.succeeded) {
    return
  }
  const { livePids } = findNewInstances(read.processes, watcher.inputs.ownNames, new Set())
  if (![...watcher.sessionPids].some((pid) => livePids.has(pid))) {
    endSession(gameKey, watcher)
    return
  }
  const resolved = resolveInputs(gameKey)
  if (
    !resolved.ok ||
    resolved.inputs.key !== key ||
    getCloseAppsEpoch(gameKey) !== closeAppsEpoch
  ) {
    return
  }
  const sender = host?.getSender()
  if (!sender || sender.isDestroyed()) {
    return
  }
  // No await from this check to the registration, so nothing can take the lock
  // in between. That is also why `launchProfileApps` cannot refuse below: its
  // gate excepts this controller and the settle window is part of the check.
  // A close can have begun during the read above, for the same reason it holds
  // the start back in `startNextQueued`.
  if (isLaunchLockBusy() || isCloseRunning(gameKey)) {
    return
  }
  const controller = registerActiveLaunch(gameKey, 'watcher')
  setPhase(gameKey, watcher, 'starting')
  let result: LaunchResult | undefined
  try {
    const entries = buildActiveProfileLaunchEntries(gameKey, 'gameRunning')
    if (entries.length > 0) {
      result = await launchProfileApps(sender, gameKey, entries, { controller })
    }
  } finally {
    unregisterActiveLaunch(gameKey, controller)
    // Cancelled or not, these apps belong to this race now. Close Apps during
    // the launch already set `needsRebaseline`, which the next scan applies.
    if (watchers.get(gameKey) === watcher) {
      setPhase(gameKey, watcher, 'inSession')
    }
  }
  if (result) {
    host?.send(GAME_WATCHER_LAUNCH_RESULT_CHANNEL, { gameKey, result })
  }
}

/**
 * Close Apps for a game, or for every game. A wait Launch armed ends there.
 * Once a race started its apps, the watcher instead waits for the next race,
 * so it never starts again what the user just closed (2026-12-21, 13:24).
 */
function onCloseApps(closedGameKey: string | undefined): void {
  Array.from(watchers).forEach(([gameKey, watcher]) => {
    if (closedGameKey !== undefined && closedGameKey !== gameKey) {
      return
    }
    if (
      watcher.origin === 'launch' &&
      (watcher.phase === 'waiting' || watcher.phase === 'queued')
    ) {
      disarmGameWatcher(gameKey, 'cancelled by Close Apps')
      return
    }
    watcher.needsRebaseline = true
  })
}

/** The armed watchers and why the last ones ended, for the debug snapshot. */
export function describeGameWatchers() {
  return {
    startInFlight,
    armed: Array.from(watchers, ([gameKey, watcher]) => ({
      gameKey,
      origin: watcher.origin,
      phase: watcher.phase,
      ownNames: [...watcher.inputs.ownNames],
      launcherName: watcher.inputs.launcherName,
      launcherSeen: watcher.launcherSeen,
      baselinePids: [...watcher.baselinePids],
      sessionPids: [...watcher.sessionPids],
      needsRebaseline: watcher.needsRebaseline,
      closeAppsSinceArmed: getCloseAppsEpoch(gameKey) !== watcher.closeAppsEpoch
    })),
    lastDisarmReasons: Object.fromEntries(lastDisarmReasons)
  }
}

/**
 * Subscribes the watcher to the process scan and to Close Apps. Call after
 * `initAutoClose()`, once the profile migration has settled the shape both
 * read.
 *
 * Returns the stop: it ends every watch and unsubscribes from Close Apps. The
 * scan observer stays registered, since the poll has no way to remove one, and
 * does nothing without a watch.
 */
export function initGameWatcher(nextHost: GameWatcherHost): () => void {
  host = nextHost
  if (!observerRegistered) {
    registerProcessScanObserver(observeForWatchers)
    observerRegistered = true
  }
  stopCloseAppsListener?.()
  stopCloseAppsListener = onCloseAppsRequested(onCloseApps)
  return () => {
    stopCloseAppsListener?.()
    stopCloseAppsListener = null
    host = null
    unwatchedLaunchProfiles.clear()
    Array.from(watchers.keys()).forEach((gameKey) => disarmGameWatcher(gameKey, 'stopped'))
  }
}
