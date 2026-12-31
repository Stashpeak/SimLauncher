import path from 'path'
import { performance } from 'perf_hooks'
import type { WebContents } from 'electron'

import { isProfileSet, isRecord } from '../../shared/domain/guards'
import {
  StoredProfile,
  StoredProfileEntry,
  getActiveStoredProfile,
  getProfileTrackablePaths,
  getStoredProfiles,
  isProcessTrackingEnabled,
  isUtilityEnabled
} from '../profiles'
import { getStoredStringRecord } from '../store'
import {
  getExeName,
  isTrackableSecondaryExe,
  isValidExePath,
  normalizePathForComparison,
  pathsEqual
} from '../utils'

import {
  noteCompanionsChanged,
  setCompanionPollRunning,
  trackCompanionRead
} from './closeAppsAvailability'
import { createRoleResolver, type RunningAppRole } from './gameIdentity'
import { getClosableLaunchedAppGameKeys, pruneUnclosedProcesses } from './kill'
import {
  getGamesHeldDuringClose,
  isLaunchActiveForGame,
  processNameMismatchWarnings,
  pruneExpiredProcessNameMismatchWarnings,
  pruneStoppedRunningProcesses,
  pruneUntrackedGames,
  runningProcesses,
  unclosedProcesses
} from './state'
import { hasArmedGameWatchers } from './launchState'
import { isTrackedPathRunning, resolveTrackedPathStates } from './pathResolution'
import {
  getProfileSwitchTargets,
  isProfileSwitchInFlight,
  setProfileSwitchAbandonedHandler
} from './switchClaim'
import { readRunningProcessNames, type RunningProcessNamesResult } from './tasklist'
import { isPathScopedExe } from './win32KillUtils'

/**
 * A main-process consumer of one raw tasklist read.
 *
 * `succeeded === false` means the read failed and `processNames` is an empty
 * Set carrying no information. An observer MUST treat that as "no observation"
 * rather than "nothing is running", or one failed read reads as everything on
 * the machine having stopped at once.
 */
export type ProcessScanObserver = (result: RunningProcessNamesResult) => void

const processScanObservers = new Set<ProcessScanObserver>()

export interface RunningApp {
  path: string
  name: string
  gameKey: string
  /**
   * The game itself or one of its companions, decided here rather than by the
   * renderer (#874, #946). See `RunningAppRole`.
   */
  role: RunningAppRole
  tracked: boolean
  warning?: string
  elevated?: boolean
}
export type RunningAppsChangeReason = 'initial' | 'launch' | 'exit' | 'kill' | 'config' | 'scan'

export interface RunningAppsChangedPayload {
  apps: RunningApp[]
  /**
   * Game keys whose companions `killLaunchedApps` would currently close, which
   * is NOT the same question as which apps are surfaced in `apps` (#673). A
   * profile can have live, closable companions and an empty strip: after a
   * restart, after the process-tracking toggle is cycled, or whenever its game
   * is closed. Those are the rows that used to offer the user nothing at all.
   */
  closableGameKeys: string[]
  reason: RunningAppsChangeReason
  updatedAt: number
}

const RUNNING_APPS_CHANGED_CHANNEL = 'running-apps-changed'
// The process scan used to spawn `tasklist.exe` (plus a `conhost.exe`) every
// tick, which is why the cadence is adaptive (#672): keep the responsive FAST
// poll only while it earns that cost and back off to SLOW when idle in the tray,
// where a stale-by-a-few-seconds list costs the user nothing. Since #975 a tick
// reads the process list in-process and spawns only as a fallback, so FAST is
// cheap on a working install; the cadence stays for the fallback's sake.
const FAST_RUNNING_APPS_SCAN_INTERVAL_MS = 2000
const SLOW_RUNNING_APPS_SCAN_INTERVAL_MS = 12000
// After any launch/exit/kill, stay on FAST for this long so a settling launch
// sequence (spawn → child re-exec → external adoption) is still tracked live
// even once the window is hidden.
const POST_ACTIVITY_FAST_WINDOW_MS = 30000
const runningAppsSubscribers = new Set<WebContents>()
let runningAppsScanTimer: ReturnType<typeof setTimeout> | undefined
let runningAppsMonitorActive = false
// Whether the main window is currently both shown AND un-minimized, recomputed
// from live window state on its 'show'/'hide'/'minimize'/'restore'/'focus'
// events (#708) via setRunningAppsWindowVisible. Starts false because the
// window is created hidden (`show: false`) and only reveals once the renderer
// is ready — a start-minimized-to-tray session therefore begins on the SLOW
// cadence.
let runningAppsWindowVisible = false
// Monotonic (performance.now()) timestamp of the last non-scan publish
// (launch/exit/kill). 0 means "no activity yet this session"; it keeps the poll
// FAST for POST_ACTIVITY_FAST_WINDOW_MS. Monotonic rather than Date.now() (#708)
// so a wall-clock jump (NTP sync, VM host suspend/resume) cannot collapse or
// extend the window — it can only elapse at real wall-clock speed.
let lastRunningAppsActivityAt = 0
let lastRunningAppsSnapshot = ''
// Number of apps in the last published snapshot. Includes externally-ADOPTED
// apps (a configured game started outside SimLauncher) which are surfaced via
// the scan but never populate runningProcesses/unclosedProcesses — so the
// cadence must consult this, not only the launcher-owned maps, or an adopted
// external session would wrongly back off to SLOW. #672
let lastPublishedRunningAppsCount = 0
let publishRunningAppsPromise: Promise<RunningAppsChangedPayload | null> | undefined
// What the renderer was last told, kept only for the debug snapshot (#867). A
// fresh `collectRunningAppsSnapshot` would be more current, but it prunes
// records as it goes, and a debug read must not change what it reports.
let lastSentRunningApps: RunningAppsChangedPayload | undefined

/**
 * Identify game keys whose configured game exe is running externally (i.e. the
 * user launched the game outside of SimLauncher) so their companion apps can
 * still be surfaced in the UI.
 *
 * Adoption is intentionally restricted to the case where `owners.size === 1`:
 * if two profiles share the same game exe (e.g. two editions of the same game
 * pointing at the same binary) it is ambiguous which profile owns the running
 * process, so we adopt neither rather than guess and surface the wrong profile's
 * companion utilities.
 */
function getExternallyAdoptableGameKeys(
  isPathRunning: (appPath: string) => boolean,
  profiles: Record<string, StoredProfileEntry> | undefined,
  gamePaths: Record<string, string> | undefined,
  launchedGameKeys: Set<string>
) {
  const gameExeOwners = new Map<string, Set<string>>()

  Object.entries(profiles || {}).forEach(([gameKey]) => {
    const gamePath = gamePaths?.[gameKey]

    if (!isValidExePath(gamePath)) {
      return
    }

    const exeName = getExeName(gamePath)
    const owners = gameExeOwners.get(exeName) || new Set<string>()
    owners.add(gameKey)
    gameExeOwners.set(exeName, owners)
  })

  const adoptableGameKeys = new Set<string>()

  Object.entries(profiles || {}).forEach(([gameKey]) => {
    if (launchedGameKeys.has(gameKey)) {
      return
    }

    const gamePath = gamePaths?.[gameKey]

    if (!isValidExePath(gamePath)) {
      return
    }

    const exeName = getExeName(gamePath)
    const owners = gameExeOwners.get(exeName)

    // `isValidExePath` takes `unknown` and returns a plain boolean, so it does
    // not narrow; the query below needs a string.
    if (typeof gamePath !== 'string') {
      return
    }

    // Path-verified (#674). Adopting on the image name alone surfaced a whole
    // profile's companion list because something shared the game exe's name,
    // which is the widest blast radius the collision had: one stranger, and a
    // game the user never started looks like a live session.
    if (owners?.size === 1 && isPathRunning(gamePath)) {
      adoptableGameKeys.add(gameKey)
    }
  })

  return adoptableGameKeys
}

/**
 * The profile the scan judges a game by (#840): while the game's profile switch
 * is held, the INCOMING one, otherwise the stored active one.
 *
 * Mid-switch the store still names the profile being left until the row
 * commits, so reading it there surfaced that profile's companions, tracked and
 * adopted, for a switch to one with tracking off. Judging by the incoming
 * profile makes the strip show, during the switch, what it will show after
 * the commit. Every place the scan reads "the game's profile" goes through
 * here, so tracking, the tracked paths and each entry's role cannot disagree.
 *
 * Matched by exact id. `resolveNamedProfile` answers an unknown id with the
 * first profile, so a profile deleted mid-switch would be judged by one nobody
 * picked; the stored active profile is what stays true if the commit refuses.
 *
 * The claims are read here, with the `profiles` the tick just read, and not
 * live when a question is asked: the tick awaits its path resolution between
 * the two, and a commit landing there ends the claim while the tick still
 * holds the store from before it, which names the profile being left
 * (CodeRabbit on #1176). Read together, the tick sees the switch either held
 * or committed, and judges by the incoming profile both ways.
 */
function createScanProfileResolver(
  profiles: Record<string, StoredProfileEntry> | undefined
): (gameKey: string) => StoredProfile | undefined {
  const incomingIds = getProfileSwitchTargets()
  return (gameKey) => {
    const profileEntry = profiles?.[gameKey]
    const incomingId = incomingIds.get(gameKey)
    const incoming =
      incomingId !== undefined && isProfileSet(profileEntry)
        ? profileEntry.profiles.find((profile) => isRecord(profile) && profile.id === incomingId)
        : undefined
    return incoming ?? getActiveStoredProfile(profileEntry)
  }
}

// A profile's tracked companion utilities are surfaced once that profile has at
// least one app surfaced (its game OR any companion launched by SimLauncher, or
// an unclosed / mismatch entry), or its game exe is detected running externally
// (adoption). NOTE: this is NOT gated on the game itself running — launching only
// a companion still surfaces that profile's companions (same aggregate-vs-game
// distinction as the green dot, #587; the in-session-exe question is #585/#586).
async function getTrackedRunningApps(
  isPathRunning: (appPath: string) => boolean,
  adoptedOrLaunchedGameKeys: Set<string>,
  profiles: Record<string, StoredProfileEntry> | undefined,
  scanProfileOf: (gameKey: string) => StoredProfile | undefined,
  appPaths: Record<string, string> | undefined,
  gamePaths: Record<string, string> | undefined
) {
  const trackedApps: RunningApp[] = []
  const seen = new Set<string>()
  const roleOf = createRoleResolver(scanProfileOf)

  Object.keys(profiles || {}).forEach((gameKey) => {
    if (!adoptedOrLaunchedGameKeys.has(gameKey)) {
      return
    }

    const profile = scanProfileOf(gameKey)

    if (!isProcessTrackingEnabled(profile)) {
      return
    }

    const pathsToTrack = getProfileTrackablePaths(gameKey, profile, appPaths, gamePaths)

    pathsToTrack.forEach((trackedPath) => {
      const dedupeKey = `${gameKey}:${normalizePathForComparison(trackedPath)}`

      // THE phantom icon (#674). This is the line that drew a strip entry for a
      // configured app that was not running, because something unrelated on the
      // system shared its exe name. The icon could not be dismissed either: it
      // is derived here on every tick rather than stored, so `dismissAppIcon`
      // had nothing to delete and it came straight back.
      if (isPathRunning(trackedPath) && !seen.has(dedupeKey)) {
        trackedApps.push({
          path: trackedPath,
          name: path.basename(trackedPath),
          gameKey,
          // Found through the config, so the config is the right authority here:
          // the configured game path, or a secondary executable, is the game.
          role: roleOf(gameKey, trackedPath, pathsEqual(trackedPath, gamePaths?.[gameKey])),
          tracked: true
        })
        seen.add(dedupeKey)
      }
    })
  })

  return trackedApps
}

/**
 * Register a main-process observer of the RAW tasklist result (#204).
 *
 * Deliberately raw rather than the published `RunningApp[]`: the #399 guard
 * below protects PRUNING only, so on a failed read the empty `processNames`
 * still flows into `unclosedApps`, `getExternallyAdoptableGameKeys` and
 * `getTrackedRunningApps`, and an externally adopted game plus every tracked
 * companion drop out of the published snapshot for that tick. Anything deciding
 * "the game exited" from that list would read one failed read as an exit. An
 * observer gets `succeeded` and can treat false as "no observation" instead.
 *
 * A registration hook rather than a direct import so this module never has to
 * know about auto-close, which reaches `killLaunchedApps` and would otherwise
 * deepen the existing running/kill import cycle.
 */
export function registerProcessScanObserver(observer: ProcessScanObserver): void {
  processScanObservers.add(observer)
}

/**
 * Drop every surfaced record belonging to a game whose active profile has
 * process tracking off (#591).
 *
 * Turning tracking off has to take effect on apps that are ALREADY recorded,
 * not just on the next launch. `runningProcesses` is written at launch time and
 * nothing removes an entry until its exe exits, so a profile launched while
 * tracked would otherwise keep its strip icons, its dot and its Close Apps
 * entry for the rest of the session, contradicting the setting the user just
 * saved. Forget, never kill: those apps were started deliberately, and
 * fire-and-forget means they outlive our interest in them.
 *
 * Deliberately SYNCHRONOUS, and called from two places for that reason
 * (CodeRabbit on #834). Doing it only inside `getRunningApps` puts it behind
 * that function's `tasklist` await, leaving a window after the profile is saved
 * in which `killLaunchedApps` still finds the stale entries and closes apps the
 * user just opted out of. `publishRunningApps` runs it at call time instead, so
 * a save reconciles before it returns; `getRunningApps` keeps its own call for
 * the paths that reach it without a publish (the `get-running-apps` handler).
 * Idempotent, so running it twice per publish costs one store read.
 *
 * Games with a launch in flight are skipped, and that is load-bearing rather
 * than an optimisation. This reads the store's ACTIVE profile, which during a
 * profile switch still names the OUTGOING one: the renderer launches the
 * incoming profile's apps before saving the new `activeProfileId`. Reconciling
 * in that window would prune the entries the incoming TRACKED profile just
 * correctly recorded, on the authority of the outgoing untracked one. It is the
 * same staleness `LaunchProfileAppsOptions.profileId` exists to defeat, and the
 * same reason auto-close consults this primitive before reading an absence as
 * an exit (#204). A toggle saved mid-launch is simply applied by the next
 * publish, once the sequence has ended and the store agrees with itself.
 *
 * A held switch claim is skipped for the same reason (#840): the sequence has
 * ended, but the store names the outgoing profile until the row commits, and
 * the row refreshes the running apps first. The commit publishes again, by
 * which time the store does agree.
 */
function reconcileUntrackedGames(): void {
  pruneUntrackedGames(
    new Set(
      Object.entries(getStoredProfiles())
        .filter(
          ([gameKey, profileEntry]) =>
            !isLaunchActiveForGame(gameKey) &&
            !isProfileSwitchInFlight(gameKey) &&
            !isProcessTrackingEnabled(getActiveStoredProfile(profileEntry))
        )
        .map(([gameKey]) => gameKey)
    )
  )
}

/**
 * One tick's worth of answers. `apps` is what the strip renders; the closable
 * set is deliberately NOT derived from it, because the whole point of #673 is
 * the profile whose companions are alive and absent from that list.
 */
interface RunningAppsSnapshot {
  apps: RunningApp[]
  closableGameKeys: Set<string>
}

// Exported for tests, which assert the closable set through the real tick
// rather than against a hand-built resolver: the #674 precision this relies on
// lives in how `isPathRunning` is assembled below, so a test that supplied its
// own would be asserting against a copy of the logic under test.
//
// Every read goes through `trackCompanionRead`, which is how the tray's Close
// Apps item learns whether there is anything to close (#883): the item asks for
// no read of its own, and it has to know when one began, failed or threw.
export function collectRunningAppsSnapshot(): Promise<RunningAppsSnapshot> {
  return trackCompanionRead(readRunningAppsSnapshot)
}

async function readRunningAppsSnapshot(
  reportClosable: (closable: boolean) => void
): Promise<RunningAppsSnapshot> {
  // Captured by IDENTITY, before the first await below, so the #961 delete
  // further down can tell a pre-existing entry from one spawn.ts's exit
  // handler stores WHILE this tick is still in flight (Codex P1 on #961
  // round 2): `pathStates`, resolved later in this same tick, can only ever
  // describe the machine as of THIS read, so a warning that did not exist yet
  // when it started is not something this tick's `pathStates` has any
  // business judging. A relaunch that exits again overwrites the same key
  // with a new object, which is why this checks object identity, not keys.
  const warningsBeforeSnapshot = new Set(processNameMismatchWarnings.values())
  const readResult = await readRunningProcessNames()
  // `processNames` survives for exactly one job (see `isPathRunning`): a record
  // whose "path" is a bare image name, which is not a path and must not be
  // resolved as one. Every other question this function asks is about a PATH.
  const { processNames, succeeded: tasklistReadSucceeded } = readResult
  // Observers run before any derivation below, on every read rather than only
  // on scan ticks, and never get to break the caller: a throwing observer must
  // not take the running-apps list down with it.
  processScanObservers.forEach((observer) => {
    try {
      observer(readResult)
    } catch (err) {
      console.error('Process scan observer error:', err)
    }
  })
  const profiles = getStoredProfiles()
  const scanProfileOf = createScanProfileResolver(profiles)
  const appPaths = getStoredStringRecord('appPaths')
  const gamePaths = getStoredStringRecord('gamePaths')

  // Every path this tick could ask about, gathered before anything is decided
  // so the whole tick costs ONE resolution rather than one per question (#674).
  //
  // Deliberately a superset: it spans all profiles, not just the ones that turn
  // out to be adopted or launched, because adoption is itself one of the
  // questions being answered. That costs nothing, since a path whose image name
  // is absent from the snapshot is resolved for free and never reaches an
  // enumeration.
  //
  // Collected BEFORE the pruning below, which is what makes pruning by path
  // possible at all: a record about to be dropped still needs its own question
  // answered.
  const candidatePaths = new Set<string>()
  // Bare image names are filtered out rather than resolved: they are not paths,
  // and `isPathRunning` answers them from the name set instead. That includes a
  // secondary executable configured by name (#929), which the profile list can
  // now carry: resolving one would spend an enumeration per tick on a name
  // whose path the poll never asks about.
  const addCandidate = (appPath: string) => {
    if (isPathScopedExe(appPath)) {
      candidatePaths.add(appPath)
    }
  }
  // Mid-switch the incoming profile's paths as well as the stored one's (#840):
  // the scan judges the game by the incoming profile, and a path the tick never
  // resolved answers "running", so one only the incoming profile tracks would
  // be drawn whether it runs or not.
  Object.entries(profiles || {}).forEach(([gameKey, profileEntry]) => {
    new Set([getActiveStoredProfile(profileEntry), scanProfileOf(gameKey)]).forEach((profile) =>
      getProfileTrackablePaths(gameKey, profile, appPaths, gamePaths).forEach(addCandidate)
    )
  })
  Object.values(gamePaths || {}).forEach((gamePath) => {
    if (isValidExePath(gamePath)) {
      candidatePaths.add(gamePath)
    }
  })
  runningProcesses.forEach((entry) => addCandidate(entry.path))
  unclosedProcesses.forEach((entry) => addCandidate(entry.path))
  processNameMismatchWarnings.forEach((entry) => addCandidate(entry.path))

  const pathStates = await resolveTrackedPathStates(readResult, Array.from(candidatePaths))
  // Folds `unknown` and "not asked" into "running", the same conservative
  // reading the launch and kill paths use: a path that MIGHT be running must
  // not have its record deleted or its icon pulled.
  //
  // The `tasklistReadSucceeded` term keeps a failed read behaving exactly as it
  // did before #674, deliberately rather than by omission. A failed read used to
  // yield an empty `processNames`, so every derivation below answered "not
  // running" and the tick published an empty list; folding it to "running"
  // instead would be a real behaviour change (the strip would freeze rather than
  // blank) and it is not this issue's to make. Pruning is unaffected either way,
  // being already gated on the same flag.
  const isPathRunning = (appPath: string) => {
    if (!tasklistReadSucceeded) {
      return false
    }

    // A bare image name is NOT a path, and answering it as one silently
    // destroys a record (Codex P2 on #846). An unclosed entry for a name-scoped
    // companion stores the image name where a path would go
    // (`registerUnclosedProcess` falls back to `attempt.processName`), and
    // `normalizePathForComparison` resolves a bare name against the CURRENT
    // WORKING DIRECTORY. So the comparison is against a path under SimLauncher's
    // own install, never matches any real process, and the record gets pruned
    // while its app is still running: the Garage61 telemetry agent, which is
    // closed by `/IM` precisely because it has no configured path.
    //
    // Judged by SHAPE, matching how the kill path scopes its own cleanup and
    // for the same reason (#677): whether an exe currently exists on disk must
    // not decide whether a record is name-scoped.
    if (!isPathScopedExe(appPath)) {
      return processNames.has(getExeName(appPath))
    }

    return isTrackedPathRunning(pathStates.get(appPath))
  }

  // When the tasklist read failed, processNames is an empty Set with no
  // signal value — skip pruning so we don't silently clear running/unclosed
  // state based on bogus "everything is gone" data (see #399).
  if (tasklistReadSucceeded) {
    pruneStoppedRunningProcesses(isPathRunning)
    pruneUnclosedProcesses(isPathRunning)
  }
  pruneExpiredProcessNameMismatchWarnings()
  reconcileUntrackedGames()

  // The stub-game warning says tracking is lost and asks for a secondary
  // executable. Once one of the game's configured secondaries is running, the
  // user has done exactly that and SimLauncher does see the game again, so the
  // warning is false and must go (#978). Game entries only: the secondaries
  // belong to the game, and a companion's own re-exec warning would otherwise
  // be silenced by an unrelated process.
  //
  // Hidden rather than deleted while the secondary runs, because this entry is
  // what keeps the game counted as launched (`launchedGameKeys` below), and
  // that is what surfaces the secondary's chip at all: dropping it would take
  // the row from "running" to idle while the game is still up. Deleted once
  // the secondary stops, which is the game closing, observed; leaving it would
  // bring the ring back with the same false claim. Gated on a good read like
  // the prunes above, since a failed one says every secondary has stopped.
  if (tasklistReadSucceeded) {
    processNameMismatchWarnings.forEach((entry, key) => {
      // #961: the entry's OWN configured path is observed running again,
      // which is positive evidence tracking is restored. Delete outright
      // rather than fold through `isPathRunning`/`isTrackedPathRunning`:
      // those deliberately read `unknown` as running everywhere else,
      // because for every OTHER caller an absence of proof must not delete
      // or skip something the user can see (#390, #674). Here it is the
      // opposite risk: `unknown` means a same-named process the poll could
      // not resolve to THIS path (resolveTrackedPathStates downgrades an
      // unaccounted match to `unknown`, mirroring
      // resolveConfiguredPathState's undecidable branch in
      // win32KillUtils.ts), which is exactly the ambiguous case this
      // warning exists to describe, not evidence tracking is restored. The
      // issue's own suggested `if (isPathRunning(entry.path)) delete` would
      // delete on that no-evidence state, clearing "SimLauncher can no
      // longer detect this" while it still cannot. Only the bare `running`
      // verdict, read straight off `pathStates`, counts as the positive
      // evidence #961 asks for.
      //
      // Ahead of the game-only `pathsEqual` scoping below, so a companion's
      // own re-exec warning clears the exact same way a game's does (Codex
      // P2 on #961 round 2): the pre-#961 resurrection this fix exists to
      // stop has the identical shape for either one, and leaving the
      // guard where it was would have fixed the warning this issue was
      // filed about while reintroducing the same bug, unannounced, for
      // every companion.
      //
      // Gated on `warningsBeforeSnapshot` (identity, not key) so an entry
      // spawn.ts stores WHILE this tick's snapshot is still resolving is
      // never judged by it: that snapshot was sampled before the exit it is
      // reporting, so it still reads the exe as running and would otherwise
      // delete the warning in the very tick that created it. This is not an
      // edge case: `resolveTrackedPathStates` awaits a PowerShell
      // enumeration for any unfamiliar pid, which on a real machine runs
      // for seconds, and the default launch order starts utilities after
      // the game, so a poll holding a pre-exit snapshot is routinely still
      // in flight during a stub's first few seconds of life (Codex P1 on
      // #961 round 2).
      //
      // Skipped while `handedOffTo` is set (Codex P2 on #961 round 2): that
      // entry is what keeps the game counted as launched while only its
      // secondary is visible proof of life (the #978 pass below), and
      // deleting it the instant the configured path merely flickers back
      // loses that bookkeeping if the flicker does not hold. The #978 pass
      // below already deletes a handed-off entry once its secondary stops,
      // and reaches this exact same "the original path is back" signal
      // itself via `isPathRunning(entry.handedOffTo)` once the secondary
      // IS that path.
      if (
        entry.handedOffTo === undefined &&
        warningsBeforeSnapshot.has(entry) &&
        pathStates.get(entry.path) === 'running'
      ) {
        processNameMismatchWarnings.delete(key)
        return
      }

      // Game entries only, judged by what was launched as the game rather than
      // by the game path configured now (#874): repointing the path while the
      // stub's warning stands must not turn it into a companion's warning.
      if (!entry.isGame) {
        return
      }

      // The STORED profile, not the scan's view of a held switch (Astra on
      // #1176): this pass rewrites the handoff, and judged by an incoming
      // profile that lists fewer secondaries, a handoff moving on looked like
      // the game closing. The record was deleted, and abandoning the switch
      // could not bring it back.
      const profile = getActiveStoredProfile(profiles[entry.gameKey])
      const secondaries = Array.isArray(profile?.trackedProcessPaths)
        ? profile.trackedProcessPaths.filter((candidate) => isTrackableSecondaryExe(candidate))
        : []

      let observedExited = false
      if (entry.handedOffTo !== undefined) {
        // Taken out of the profile, the observed secondary proves nothing any
        // more and SimLauncher really has lost the game again, so the warning
        // comes back instead of the row going idle for good (Codex P2 on #984).
        if (!secondaries.includes(entry.handedOffTo)) {
          entry.handedOffTo = undefined
        } else if (isPathRunning(entry.handedOffTo)) {
          return
        } else {
          // Its exit ends the game only if no other new secondary took over:
          // a bootstrap can hand off again (Codex P2 on #984, round 3).
          observedExited = true
        }
      }

      // Only a secondary that was not running when the game was spawned counts
      // (Codex P2 on #984): one already up, such as a companion also listed as
      // a secondary, says nothing about where the stub handed off. No baseline
      // (its read failed) means nothing counts, and the warning stays true.
      // Nor does one that is also an enabled utility of this profile: the
      // launch starts those itself, after the game by default, so they come up
      // after the baseline without being the stub's child (round 4).
      const baseline = entry.namesRunningAtLaunch
      const utilityNames = new Set(
        Object.entries(appPaths)
          .filter(([utilityKey]) => isUtilityEnabled(profile, utilityKey))
          .map(([, utilityPath]) => getExeName(utilityPath))
      )
      entry.handedOffTo = baseline
        ? secondaries.find(
            (secondary) =>
              !baseline.has(getExeName(secondary)) &&
              !utilityNames.has(getExeName(secondary)) &&
              isPathRunning(secondary)
          )
        : undefined
      if (observedExited && entry.handedOffTo === undefined) {
        processNameMismatchWarnings.delete(key)
      }
    })
  }

  // Each entry's role, decided once here so the renderer never has to work it
  // out from a path comparison against config that may have changed since the
  // launch (#874). A launched entry is the game when it was launched as the game;
  // that record does not move when the game path is edited mid-session. Any
  // entry is also the game when its profile lists it under "Secondary
  // executables to watch" (#932, #946).
  const roleOf = createRoleResolver(scanProfileOf)

  const launchedApps: RunningApp[] = Array.from(runningProcesses.values()).map((appProcess) => ({
    path: appProcess.path,
    name: appProcess.name,
    gameKey: appProcess.gameKey,
    role: roleOf(appProcess.gameKey, appProcess.path, appProcess.isGame),
    tracked: false
  }))
  // Unclosed entries come from a Close Apps that failed, and Close Apps never
  // targets the game, so these are companions unless the list changed since.
  const unclosedApps: RunningApp[] = Array.from(unclosedProcesses.values())
    .filter((appProcess) => isPathRunning(appProcess.path))
    .map((appProcess) => ({
      path: appProcess.path,
      name: appProcess.name,
      gameKey: appProcess.gameKey,
      role: roleOf(appProcess.gameKey, appProcess.path, false),
      tracked: true,
      warning: appProcess.error,
      elevated: appProcess.elevated ?? appProcess.reason === 'access_denied'
    }))
  const surfacedApps = [...launchedApps, ...unclosedApps]
  // Mismatch-warning entries are shown only when the ORIGINAL exe is NOT
  // running (i.e. only the child process survives). If the original were still
  // running it would appear in `surfacedApps` and no warning is needed — the
  // user can see and track it normally.
  //
  // Path-verified like the rest (#674), and here the collision SUPPRESSED a
  // real warning rather than inventing one: a stranger holding the name made
  // the original look alive, so the user was told nothing about a companion
  // that had re-execed under a name SimLauncher cannot track.
  const mismatchEntries = Array.from(processNameMismatchWarnings.values())
  const mismatchWarnings: RunningApp[] = mismatchEntries
    .filter((entry) => entry.handedOffTo === undefined && !isPathRunning(entry.path))
    .map((entry) => ({
      path: entry.path,
      name: entry.name,
      gameKey: entry.gameKey,
      role: roleOf(entry.gameKey, entry.path, entry.isGame),
      tracked: false,
      warning: entry.warning
    }))
  const warningKeys = new Set(
    mismatchWarnings.map(
      (appProcess) => `${appProcess.gameKey}:${normalizePathForComparison(appProcess.path)}`
    )
  )
  const launchedKeys = new Set(
    surfacedApps.map(
      (appProcess) => `${appProcess.gameKey}:${normalizePathForComparison(appProcess.path)}`
    )
  )
  const launchedExeNames = new Set(surfacedApps.map((appProcess) => getExeName(appProcess.path)))
  const launchedGameKeys = new Set([
    ...[...surfacedApps, ...mismatchWarnings].map((appProcess) => appProcess.gameKey),
    // A handed-off entry is hidden from the strip but still means "launched",
    // see the #978 pass above.
    ...mismatchEntries
      .filter((entry) => entry.handedOffTo !== undefined)
      .map((entry) => entry.gameKey)
  ])
  const adoptedGameKeys = getExternallyAdoptableGameKeys(
    isPathRunning,
    profiles,
    gamePaths,
    launchedGameKeys
  )
  const adoptedOrLaunchedGameKeys = new Set([
    ...launchedGameKeys,
    ...adoptedGameKeys,
    // A Close Apps in flight keeps its games launched while their companions
    // exit one by one (#976).
    ...getGamesHeldDuringClose()
  ])
  const trackedApps = (
    await getTrackedRunningApps(
      isPathRunning,
      adoptedOrLaunchedGameKeys,
      profiles,
      scanProfileOf,
      appPaths,
      gamePaths
    )
  ).filter(
    (appProcess) =>
      !launchedKeys.has(`${appProcess.gameKey}:${normalizePathForComparison(appProcess.path)}`) &&
      !launchedExeNames.has(getExeName(appProcess.path))
  )

  const apps = [
    ...surfacedApps,
    ...mismatchWarnings.filter(
      (appProcess) =>
        !launchedKeys.has(`${appProcess.gameKey}:${normalizePathForComparison(appProcess.path)}`)
    ),
    ...trackedApps.filter(
      (appProcess) =>
        !warningKeys.has(`${appProcess.gameKey}:${normalizePathForComparison(appProcess.path)}`)
    )
  ]

  // Answered from THIS tick's resolver, so it costs no spawn of its own (#673).
  // A failed read makes `isPathRunning` answer false for everything, so the
  // control blanks exactly as the strip does rather than freezing on a stale
  // yes: same conservative reading, and it recovers on the next good tick.
  const closableGameKeys = getClosableLaunchedAppGameKeys(processNames, isPathRunning)
  // Not for the tray, though: "could not look" must not dim its Close Apps (#883).
  if (tasklistReadSucceeded) reportClosable(closableGameKeys.size > 0)
  return { apps, closableGameKeys }
}

export async function getRunningApps(): Promise<RunningApp[]> {
  return (await collectRunningAppsSnapshot()).apps
}

// The change-gate below suppresses a 'scan' publish whose snapshot is identical
// to the last one, so anything the renderer RENDERS has to be in here. The
// closable set qualifies and the app list cannot stand in for it: the state
// #673 is about is precisely one where companions are closable and the list is
// empty, so a companion appearing or exiting moves the set while leaving `apps`
// byte-identical. Sorted because set iteration order follows insertion, and an
// unsorted join would publish a spurious change whenever a profile happened to
// be visited in a different order.
function normalizeRunningAppsSnapshot({ apps, closableGameKeys }: RunningAppsSnapshot) {
  return JSON.stringify({
    apps: apps.map((app) => ({
      elevated: app.elevated ?? false,
      gameKey: app.gameKey,
      name: app.name,
      path: app.path,
      role: app.role,
      tracked: app.tracked ?? false,
      warning: app.warning ?? ''
    })),
    closableGameKeys: Array.from(closableGameKeys).sort()
  })
}

function removeRunningAppsSubscriber(webContents: WebContents) {
  runningAppsSubscribers.delete(webContents)

  if (runningAppsSubscribers.size === 0 && runningAppsMonitorActive) {
    stopRunningAppsMonitor()
    // Reset the snapshot so the first emission after the next subscriber
    // re-subscribes is always sent regardless of whether the app list changed
    // while there were no subscribers.
    lastRunningAppsSnapshot = ''
  }
}

function emitRunningAppsChanged(payload: RunningAppsChangedPayload) {
  runningAppsSubscribers.forEach((webContents) => {
    if (webContents.isDestroyed()) {
      removeRunningAppsSubscriber(webContents)
      return
    }

    webContents.send(RUNNING_APPS_CHANGED_CHANNEL, payload)
  })
}

async function publishRunningAppsInternal(
  reason: RunningAppsChangeReason
): Promise<RunningAppsChangedPayload | null> {
  if (runningAppsSubscribers.size === 0) {
    return null
  }

  const { apps, closableGameKeys } = await collectRunningAppsSnapshot()
  // Refresh on every scan (before the change-gate below) so the cadence always
  // reflects what's actually surfaced, including adopted external apps.
  //
  // Deliberately still the SURFACED count, not widened by the closable set: a
  // closable-but-unsurfaced companion is the chronic, ambient state this feature
  // exists to report, and holding the FAST 2s tasklist poll open for it would
  // reverse #672 for every profile that has SimHub enabled.
  lastPublishedRunningAppsCount = apps.length
  const snapshot = normalizeRunningAppsSnapshot({ apps, closableGameKeys })

  if (snapshot === lastRunningAppsSnapshot && reason === 'scan') {
    return null
  }

  lastRunningAppsSnapshot = snapshot
  const payload = {
    apps,
    closableGameKeys: Array.from(closableGameKeys),
    reason,
    updatedAt: Date.now()
  }
  lastSentRunningApps = payload
  emitRunningAppsChanged(payload)
  return payload
}

/**
 * Schedule a running-apps broadcast, serializing calls so that concurrent
 * triggers (e.g. a spawn 'spawn' event races the periodic scanner) do not
 * issue parallel tasklist reads that could produce out-of-order snapshots on
 * the renderer. Each call chains its own invocation (with its own reason)
 * onto the previous promise, so every trigger still publishes — just in
 * arrival order.
 */
export function publishRunningApps(
  reason: RunningAppsChangeReason = 'scan'
): Promise<RunningAppsChangedPayload | null> {
  // Any non-scan publish is real activity (launch/exit/kill) — pull the poll
  // back to FAST and hold it there for POST_ACTIVITY_FAST_WINDOW_MS so the
  // settling process set is tracked live even if the window is hidden.
  if (reason !== 'scan') {
    noteRunningAppsActivity()
    noteCompanionsChanged()
  }
  // Before the chain, not inside it: a `'config'` publish follows the profile
  // write synchronously, so reconciling here is what makes the tracking toggle
  // take effect by the time the save handler returns rather than one tasklist
  // read later (#591).
  //
  // Guarded, because running it synchronously moved it onto the CALLER's stack:
  // `save-profile` calls this right after writing the store, so an exception in
  // here would now fail the save itself, where the same exception inside the
  // promise chain below was contained by the caller's `.catch`. Reconciling the
  // running-apps view must never be able to take down a settings write.
  try {
    reconcileUntrackedGames()
  } catch (err) {
    console.error('Failed to reconcile untracked games before publishing:', err)
  }

  const next = (publishRunningAppsPromise || Promise.resolve(null))
    .catch(() => null)
    .then(() => publishRunningAppsInternal(reason))
    .finally(() => {
      if (publishRunningAppsPromise === next) {
        publishRunningAppsPromise = undefined
      }
    })

  publishRunningAppsPromise = next
  return publishRunningAppsPromise
}

// A switch that ends without its commit sends the scan back to the stored
// profile, while the renderer may still draw the incoming one from its own
// refresh (#840). The next 'scan' would compare equal to the last snapshot
// sent and be dropped, so this one is not a scan. Registered here, at load,
// because `switchClaim.ts` is a leaf and cannot import this module.
setProfileSwitchAbandonedHandler(() => {
  publishRunningApps('config').catch((err) => {
    console.error('Failed to publish running apps after an abandoned profile switch:', err)
  })
})

/**
 * Pick the delay until the next process scan. FAST while the poll is earning its
 * cost — recent launch activity, a visible window, or any app
 * currently running (launcher-owned OR externally adopted, via the last
 * published count) — and SLOW only when the window is hidden AND nothing is
 * running (the idle-in-tray case #672 targets). The poll never stops, so a
 * first external launch is still adopted within one slow tick, then held FAST.
 *
 * An armed game watcher holds it FAST too (#987): the watcher sees a race start
 * only through these scans, so on the slow cadence the waiting apps would start
 * up to twelve seconds into the race. One native snapshot per tick since #975.
 */
function computeRunningAppsScanDelayMs(): number {
  // lastRunningAppsActivityAt === 0 means "no activity yet this session"; guard
  // that sentinel. performance.now() is monotonic, so a backward delta can only
  // come from that sentinel (never a real wall-clock jump), but the guard is
  // kept as defense in depth.
  const activityDelta = performance.now() - lastRunningAppsActivityAt
  const withinPostActivityWindow =
    lastRunningAppsActivityAt !== 0 &&
    activityDelta >= 0 &&
    activityDelta < POST_ACTIVITY_FAST_WINDOW_MS
  const hasTrackedProcesses = runningProcesses.size > 0 || unclosedProcesses.size > 0

  if (
    withinPostActivityWindow ||
    runningAppsWindowVisible ||
    hasTrackedProcesses ||
    lastPublishedRunningAppsCount > 0 ||
    hasArmedGameWatchers()
  ) {
    return FAST_RUNNING_APPS_SCAN_INTERVAL_MS
  }

  return SLOW_RUNNING_APPS_SCAN_INTERVAL_MS
}

// Self-rescheduling scan: each tick re-evaluates the cadence, so the poll can
// move between FAST and SLOW as visibility/activity/tracking change without ever
// stopping. A one-shot setTimeout (not setInterval) is what lets the delay vary.
function scheduleNextRunningAppsScan() {
  if (!runningAppsMonitorActive) {
    return
  }

  if (runningAppsScanTimer) {
    clearTimeout(runningAppsScanTimer)
  }

  runningAppsScanTimer = setTimeout(() => {
    publishRunningApps('scan')
      .catch((err) => {
        console.error('Running apps monitor error:', err)
      })
      .finally(scheduleNextRunningAppsScan)
  }, computeRunningAppsScanDelayMs())
}

function startRunningAppsMonitor() {
  if (runningAppsMonitorActive) {
    return
  }

  runningAppsMonitorActive = true
  setCompanionPollRunning(true)
  scheduleNextRunningAppsScan()
}

function stopRunningAppsMonitor() {
  runningAppsMonitorActive = false
  setCompanionPollRunning(false)
  if (runningAppsScanTimer) {
    clearTimeout(runningAppsScanTimer)
    runningAppsScanTimer = undefined
  }
}

// Recompute the cadence now instead of waiting out a pending SLOW timer. Called
// when something should pull the poll back to FAST (launch activity, the window
// becoming visible); a no-op when the monitor isn't running.
function resetRunningAppsCadence() {
  if (runningAppsMonitorActive) {
    scheduleNextRunningAppsScan()
  }
}

function noteRunningAppsActivity() {
  lastRunningAppsActivityAt = performance.now()
  resetRunningAppsCadence()
}

/**
 * Signal from the main window's visibility state (show/hide AND minimize/restore,
 * see the #708 comment in window.ts). A visible, non-minimized window pulls the
 * poll back to FAST; anything else lets it fall back to SLOW once nothing is
 * tracked. Safe to call before any subscriber exists — it only records state.
 */
export function setRunningAppsWindowVisible(visible: boolean): void {
  runningAppsWindowVisible = visible
  if (visible) {
    resetRunningAppsCadence()
  }
}

export async function subscribeRunningApps(
  webContents: WebContents
): Promise<RunningAppsChangedPayload> {
  runningAppsSubscribers.add(webContents)
  webContents.once('destroyed', () => removeRunningAppsSubscriber(webContents))

  const { apps, closableGameKeys } = await collectRunningAppsSnapshot()
  // Seed the cadence-gating count from this bootstrap read BEFORE starting the
  // monitor (#708). Previously the monitor started first and scheduled its
  // first scan off the pre-subscription (stale, often 0) count, so a
  // start-minimized launch with an already-running adopted game would
  // bootstrap on the SLOW cadence for one tick (<=12s) before the first scan
  // self-corrected it. One-time and self-healing, but avoidable.
  lastPublishedRunningAppsCount = apps.length
  lastRunningAppsSnapshot = normalizeRunningAppsSnapshot({ apps, closableGameKeys })
  // The subscriber can have left during the read. A poll with nobody to publish
  // to reads nothing, yet it would vouch for this read's answer to the tray (#883).
  if (runningAppsSubscribers.size > 0) startRunningAppsMonitor()

  // This bootstrap answer is the one that matters most for #673: after a
  // restart it is the FIRST thing the row learns, and before this change it
  // could only ever say "nothing here".
  lastSentRunningApps = {
    apps,
    closableGameKeys: Array.from(closableGameKeys),
    reason: 'initial',
    updatedAt: Date.now()
  } satisfies RunningAppsChangedPayload
  return lastSentRunningApps
}

export function unsubscribeRunningApps(webContents: WebContents): void {
  removeRunningAppsSubscriber(webContents)
}

/** The poll's cadence inputs and the last list sent to the renderer, for the debug snapshot (#867). */
export function describeRunningAppsMonitor() {
  return {
    monitorActive: runningAppsMonitorActive,
    windowVisible: runningAppsWindowVisible,
    subscribers: runningAppsSubscribers.size,
    lastActivityAt: lastRunningAppsActivityAt,
    // A copy, so a caller editing the snapshot cannot rewrite the record of what was sent.
    lastSent: lastSentRunningApps && structuredClone(lastSentRunningApps)
  }
}
