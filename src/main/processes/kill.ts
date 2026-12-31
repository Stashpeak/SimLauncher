import path from 'path'

import {
  getActiveStoredProfile,
  getProfileTrackablePaths,
  getStoredProfiles,
  isProcessTrackingEnabled,
  isUtilityEnabled
} from '../profiles'
import { getCompanionName } from '../launchEntryNames'
import { getStoredBoolean, getStoredStringRecord } from '../store'
import { getExeName, isValidExePath, normalizePathForComparison, pathsEqual } from '../utils'

import {
  abortActiveLaunches,
  adoptedCompanionOwners,
  cancelPendingElevatedHandoffs,
  holdGamesDuringClose,
  processNameMismatchWarnings,
  runningProcesses,
  suppressProcessNameMismatchWarning,
  unclosedProcesses,
  getUnclosedProcessKey
} from './state'
import { isHandoffProfileTracked } from './closeAppsAvailability'
import { beginClose, notifyCloseAppsRequested } from './closeAppsSignal'
import { closeTargets, type CloseTarget } from './closeTargets'
import {
  createLaunchedGameGuard,
  getConfiguredGameExePaths,
  getConfiguredSecondaryMatcher
} from './gameIdentity'
import { getLiveGameKeys } from './liveGames'
import { publishRunningApps } from './running'
import {
  invalidateProcessNameCache,
  readRunningProcessNames,
  type RunningProcessNamesResult
} from './tasklist'
import type {
  KillAttemptResult,
  KillFailure,
  KillFailureReason,
  KillProfileAppsOptions,
  KillResult,
  ProfileLaunchEntry
} from './types'
import {
  type ConfiguredPathState,
  findProcessIdsByExecutablePath,
  isFullExePath,
  isPathScopedExe,
  killProcessByImageName,
  killProcessTree,
  resolveConfiguredPathStates
} from './win32KillUtils'

// Hardcoded list of companion process names for utilities that spawn background
// agents under a name that differs from (or is not derived from) their
// configured exe path, making normal path-based kill lookup insufficient.
// Utilities whose agent name can be derived from `appPaths` at runtime do not
// need an entry here.
const UTILITY_COMPANION_PROCESS_NAMES: Record<string, string[]> = {
  garage61: ['Garage61 telemetry agent.exe']
}

/** The background agents a utility starts under another name, never one that is a game. */
function getUtilityAgents(
  utilityKey: string,
  isConfiguredSecondary: (processPath: string) => boolean
): { processName: string; appPath: string }[] {
  return (UTILITY_COMPANION_PROCESS_NAMES[utilityKey] ?? [])
    .map((agentName) => ({ processName: agentName.toLowerCase(), appPath: agentName }))
    .filter(({ processName }) => !isConfiguredSecondary(processName))
}

function clearUnclosedProcess(
  gameKey: string | undefined,
  appPath: string | undefined,
  processName: string
) {
  unclosedProcesses.delete(getUnclosedProcessKey(gameKey, appPath || processName, processName))
}

function getKillFailureReason(attempt: KillAttemptResult): KillFailureReason {
  if (attempt.accessDenied) return 'access_denied'
  if (attempt.stillRunning) return 'still_running'
  return 'unknown'
}

function registerUnclosedProcess(attempt: KillAttemptResult) {
  const appPath = attempt.appPath || attempt.processName
  const gameKey = attempt.gameKey || ''
  const reason = getKillFailureReason(attempt)
  const error =
    attempt.error ||
    (reason === 'access_denied'
      ? 'Windows denied SimLauncher permission to close this app. It may be running as administrator.'
      : 'The app is still running after the close request.')

  unclosedProcesses.set(getUnclosedProcessKey(gameKey, appPath, attempt.processName), {
    path: appPath,
    name: path.basename(appPath),
    gameKey,
    error,
    reason,
    elevated: reason === 'access_denied'
  })
}

/**
 * Drop every leftover record whose app is no longer running.
 *
 * Takes a PREDICATE rather than the tasklist name set it used to take (#674),
 * and that change is what makes a leftover clearable at all. Pruning by image
 * name meant a record could only ever go away when the NAME left the tasklist,
 * so a leftover created against a same-named stranger was permanent: the user
 * could not dismiss it, closing the app did not clear it, and nothing else
 * would. It also pinned the poll to its FAST cadence for the rest of the
 * session, because `computeRunningAppsScanDelayMs` stays fast while any
 * unclosed record exists.
 *
 * The predicate must answer "yes" when it does not know, so an unobserved tick
 * cannot silently clear a real leftover.
 */
export function pruneUnclosedProcesses(isPathRunning: (appPath: string) => boolean): void {
  unclosedProcesses.forEach((entry, key) => {
    if (!isPathRunning(entry.path)) {
      unclosedProcesses.delete(key)
    }
  })

  // Same predicate, same "yes when unsure" contract, so an unobserved tick
  // cannot drop a live claim. Dropping the claim of an app that has exited is
  // what stops a stale owner surviving until the next launch and swallowing a
  // hand-started copy the other profiles should be able to close (#853).
  //
  // A claim is made before its app is up, so "not running" means "not yet"
  // until the poll has seen it once. Pruning on the first answer instead
  // deleted every claim seconds after it was made: measured on a real machine,
  // the map was empty on every single tick.
  adoptedCompanionOwners.forEach((owner, ownedKey) => {
    if (isPathRunning(owner.path)) {
      owner.seenRunning = true
      return
    }
    if (owner.seenRunning) {
      adoptedCompanionOwners.delete(ownedKey)
    }
  })
}

/**
 * Build the set of app paths the user has actually configured in their
 * profiles. This acts as an allowlist for `killProfileApps`: any path that
 * is not in the stored configuration is rejected outright, preventing a
 * compromised renderer from issuing kill requests against arbitrary executables
 * on the system.
 */
function getStoredAppPathTargets() {
  const storedAppPaths = getStoredStringRecord('appPaths')

  return new Set(
    Object.values(storedAppPaths || {})
      .filter(
        (appPath): appPath is string => typeof appPath === 'string' && appPath.trim().length > 0
      )
      .map(normalizePathForComparison)
  )
}

function hasProcessNameMismatchWarning(gameKey?: string) {
  // A handed-off entry (#978) is one whose child the user already added and
  // SimLauncher is watching, so the advice below would be the same false claim.
  return Array.from(processNameMismatchWarnings.values()).some(
    (warning) =>
      warning.handedOffTo === undefined && (gameKey === undefined || warning.gameKey === gameKey)
  )
}

export async function finalizeKillAttempts(
  attempts: KillAttemptResult[],
  gameKey?: string
): Promise<KillResult> {
  if (attempts.length === 0) {
    const hasMismatchWarnings = hasProcessNameMismatchWarning(gameKey)

    return {
      success: true,
      message: hasMismatchWarnings
        ? 'No closable companion apps found. Some apps may be running under a different process name; add the shown process under "Secondary executables to watch" in the profile editor to manage it.'
        : 'No running companion apps to close.',
      closedCount: 0,
      failedCount: 0,
      failures: []
    }
  }

  invalidateProcessNameCache()
  const { processNames: processNamesAfterKill, succeeded: tasklistReadSucceeded } =
    await readRunningProcessNames()

  // Paths this batch positively located a process at, grouped by image name.
  //
  // Scheduling is gated on the tasklist, which knows names and not paths, so
  // once two profiles can configure two same-named executables at different
  // paths (#772) both get scheduled even when only one is running. The absent
  // one then looks exactly like an invisible elevated process (#390): 0 PIDs at
  // its path while the image IS in the tasklist. Inferring a hidden instance
  // there invented a leftover for a profile with nothing running, which is
  // #772's own symptom (Codex P1 on #818).
  //
  // Only a PATH-SCOPED sibling at a DIFFERENT path counts as evidence:
  //
  //   - a bare-name `/IM` confirmation says only that *some* process with this
  //     name exists, which may be the very process this path is tracking, so it
  //     cannot establish that this path was empty (Codex P2 on #818)
  //   - a lookup that errored confirms nothing at all, which is why this reads
  //     `targetConfirmed` rather than the absence of `notFound` (CodeRabbit)
  //   - and the differing path is what stops an attempt vouching for itself,
  //     since `targetConfirmed` and `notFound` can both hold on one attempt when
  //     PIDs are found and taskkill then reports them already gone
  //
  // Deliberately narrow. With no such sibling the ambiguity is real and stays
  // unresolved.
  //
  // #674 has since built the direct answer (`postKillPathStates` below), which
  // needs no sibling at all. This stays as the fallback rather than being
  // replaced, because the enumeration can fail, and a failed enumeration is
  // reported as `unknown` -- indistinguishable here from an enumeration that ran
  // and could not decide. Dropping this would hand those cases back to #818.
  //
  // KNOWN RESIDUAL, unchanged and now confined to this fallback: a sibling that
  // located its target and closed it successfully still counts, even though an
  // image surviving in the tasklist afterwards can only be something else,
  // possibly a genuinely elevated-invisible process at this very path. The trade
  // is deliberate: the false positive suppressed here is far likelier than the
  // false negative left behind.
  // Image names a bare-name `/IM` attempt actually closed. That kill is not
  // path-scoped, so it takes down whatever was running under the name, including
  // whatever a same-named path target was aiming at. Such a path attempt then
  // finds nothing and would otherwise be counted as a second closed app, one
  // process reported as two (Codex P2 on #818).
  //
  // Used ONLY for counting. It cannot decide that the path was empty, since the
  // process it closed may be exactly the one that path tracks.
  const imagesClosedByNameKill = new Set(
    attempts
      .filter((attempt) => !isPathScopedExe(attempt.appPath) && attempt.success)
      .map((attempt) => attempt.processName)
  )

  // What the sibling heuristic above approximates, asked directly (#674).
  //
  // The whole ambiguity is that `processNamesAfterKill` knows names and not
  // paths, so an image surviving the kill cannot say whether it survived at OUR
  // path. A name-scoped enumeration can: it returns each surviving instance with
  // its path and session, and a path with no instance of its own is empty no
  // matter how many strangers share its name. On the field repro that is the
  // difference between "SimHub could not be closed, it may be running as
  // administrator" and the truth, which was 20 unrelated `cmd.exe` processes.
  //
  // Gated on `tasklistReadSucceeded`, and that gate is load-bearing rather than
  // defensive: a failed read yields an EMPTY name set, which this function would
  // otherwise read as "no path can be running" and answer every attempt
  // `not-running` for free — turning a read failure into confident absence, the
  // exact inversion #399 exists to prevent.
  //
  // The cost follows the same rule as the launch filter. A path whose image is
  // absent from the post-kill tasklist is answered without enumerating, so the
  // ordinary close (everything asked for actually died) pays nothing, and a
  // batch that leaves survivors pays one spawn for all of them.
  const fullPathAttemptPaths: string[] = []
  attempts.forEach((attempt) => {
    const appPath = attempt.appPath
    if (isFullExePath(appPath)) {
      fullPathAttemptPaths.push(appPath)
    }
  })
  const postKillPathStates = tasklistReadSucceeded
    ? await resolveConfiguredPathStates(processNamesAfterKill, fullPathAttemptPaths)
    : new Map<string, ConfiguredPathState>()

  const confirmedPathsByImage = new Map<string, Set<string>>()
  attempts.forEach((attempt) => {
    if (!attempt.targetConfirmed || !isPathScopedExe(attempt.appPath)) {
      return
    }
    const confirmedPath = normalizePathForComparison(attempt.appPath)
    if (!confirmedPath) {
      return
    }
    const existing = confirmedPathsByImage.get(attempt.processName)
    if (existing) {
      existing.add(confirmedPath)
    } else {
      confirmedPathsByImage.set(attempt.processName, new Set([confirmedPath]))
    }
  })

  const finalizedAttempts = await Promise.all(
    attempts.map(async (attempt) => {
      // Treat the launched exe's absence from the post-kill tasklist as the
      // authoritative success signal. This covers apps whose actual running
      // process has a different name than the launched exe (e.g. Perplexity
      // and similar Electron wrappers, see #390): the kill effectively
      // succeeded if the image we asked Windows to terminate is gone, even
      // when taskkill reported access-denied/not-found or WMI returns a
      // stale PID on the post-kill recheck.
      //
      // Gate this override on tasklistReadSucceeded so a transient tasklist
      // command failure (which yields an empty Set) doesn't silently turn
      // real taskkill failures into false successes (see #399).
      const imageGoneFromTasklist =
        tasklistReadSucceeded && !processNamesAfterKill.has(attempt.processName)

      // Aliasing appPath to a local const lets the type guard narrow it to
      // string for the WMI lookup below. This is existence-inclusive
      // (isFullExePath -> fs.existsSync) on purpose: WMI ExecutablePath matching
      // needs a real file. Cleanup scoping, by contrast, must NOT depend on
      // existence (see isPathScopedExe at the cleanup loop below).
      const appPath = attempt.appPath
      const isFullPathAttempt = isFullExePath(appPath)

      let stillRunning: boolean
      let isElevatedInconclusive = false
      // This attempt found nothing at its own path, before the kill and after
      // it, while another attempt located the image somewhere else. So this path
      // was never running: not a failure to close, and not a close either.
      //
      // The post-kill half matters for the counting below. Without it, a target
      // absent at lookup time but running by the recheck would be both "failed"
      // and "empty", and closedCount subtracts each once (Codex P2 on #818).
      // Requiring 0 PIDs on the recheck makes the two mutually exclusive by
      // construction rather than by a second filter.
      let isEmptySameNameTarget = false
      let closedNothing = false
      if (isFullPathAttempt) {
        const { processIds, detail: lookupError } = await findProcessIdsByExecutablePath(
          attempt.processName,
          appPath
        )

        // Verifiably nothing at this path: none before the kill, none after, and
        // both lookups actually ran. A lookup that FAILED also returns zero PIDs,
        // so the count alone cannot tell "nothing is there" from "could not
        // look" -- the same mistake as reading confirmation off an absent
        // `notFound`, one lookup later (CodeRabbit on #818).
        const verifiablyEmpty =
          attempt.notFound === true && lookupError === undefined && processIds.length === 0

        // Whether this path was EMPTY is a stronger claim than whether it closed
        // anything, and it needs stronger evidence: a confirmed sibling at a
        // DIFFERENT path. A bare-name `/IM` confirmation cannot serve, because
        // the process it found may be the very one this path tracks (Codex P2).
        //
        // The two are separated because they answer different questions. This
        // one suppresses the elevated-process inference, so being wrong invents
        // or hides a leftover. `closedNothing` only decides whether to count the
        // attempt, and an attempt that found nothing closed nothing no matter
        // what else was running.
        //
        // The enumeration answers the same question outright and without needing
        // a sibling, so it is tried first: `not-running` means no instance of
        // this image is at this path, whoever else is holding the name (#674).
        // The sibling heuristic below stays reachable when it cannot decide,
        // which covers both an undecidable instance (#390's shape: an unreadable
        // path in an interactive session) and an enumeration that failed
        // outright. Its known residual comes along with it, documented above.
        //
        // ONLY `not-running` counts. `unknown` and a missing entry both mean the
        // enumeration could not decide, and neither may weaken a verdict.
        //
        // `!imageGoneFromTasklist` is not redundant with it, and dropping it
        // inverts a whole class of result. An image absent from the post-kill
        // tasklist is `not-running` for free, but that is the SUCCESS case: this
        // attempt closed the last instance. Only a path found empty while its
        // image SURVIVES is the #674 shape, where the survivor is somebody
        // else's process and the attempt was aimed at nothing.
        const pathVerifiedEmpty =
          !imageGoneFromTasklist && postKillPathStates.get(appPath) === 'not-running'
        const ownPath = normalizePathForComparison(appPath)
        const confirmedPaths = confirmedPathsByImage.get(attempt.processName)
        isEmptySameNameTarget =
          verifiablyEmpty &&
          (pathVerifiedEmpty ||
            (!!confirmedPaths &&
              Array.from(confirmedPaths).some((confirmedPath) => confirmedPath !== ownPath)))

        // Either kind of sibling is enough to say this attempt closed nothing.
        // Without one, a lone empty attempt keeps its long-standing treatment
        // rather than having its counting quietly changed here.
        closedNothing =
          isEmptySameNameTarget ||
          (verifiablyEmpty && imagesClosedByNameKill.has(attempt.processName))

        // When the post-kill tasklist read failed, treat any unverified
        // "process gone" signal as inconclusive rather than success: a
        // notFound result from WMI/taskkill could mean either truly exited
        // or elevated-invisible, and the empty processNamesAfterKill Set
        // can't distinguish them. Same for the access-denied recheck.
        isElevatedInconclusive =
          !isEmptySameNameTarget &&
          !imageGoneFromTasklist &&
          attempt.notFound === true &&
          attempt.staleTask !== true &&
          (processNamesAfterKill.has(attempt.processName) || !tasklistReadSucceeded)
        stillRunning =
          !imageGoneFromTasklist &&
          (processIds.length > 0 ||
            isElevatedInconclusive ||
            // Deliberately NOT path-verified, unlike the two branches above
            // (#674, review bot on #845 asked why it has no test). Every
            // producer of `accessDenied` sets it only alongside `success: false`,
            // and `hasFailedToClose` below independently fails any attempt that
            // is unsuccessful, not-notFound and whose image survives -- exactly
            // this branch's own conditions. So a discriminator here could not
            // change a single outcome; it would be a line that reads as
            // load-bearing while doing nothing. If that coupling is ever broken,
            // this is the branch to revisit.
            (attempt.accessDenied === true &&
              !attempt.notFound &&
              (processNamesAfterKill.has(attempt.processName) || !tasklistReadSucceeded)))
      } else {
        stillRunning = processNamesAfterKill.has(attempt.processName)
      }
      return {
        ...attempt,
        stillRunning,
        imageGoneFromTasklist,
        isEmptySameNameTarget,
        closedNothing,
        accessDenied: attempt.accessDenied || isElevatedInconclusive
      }
    })
  )

  const hasFailedToClose = (attempt: (typeof finalizedAttempts)[number]) =>
    attempt.stillRunning ||
    (!attempt.success && !attempt.notFound && !attempt.imageGoneFromTasklist)

  finalizedAttempts.forEach((attempt) => {
    if (hasFailedToClose(attempt)) {
      registerUnclosedProcess(attempt)
      return
    }

    clearUnclosedProcess(attempt.gameKey, attempt.appPath, attempt.processName)
    const attemptKey = attempt.appPath ? normalizePathForComparison(attempt.appPath) : ''
    // The name fallback is eligible ONLY for bare-name attempts (no full path to
    // scope by). For a full-path attempt the normalized-path match below already
    // deletes exactly its own entry; matching by name as well would also delete
    // a DIFFERENT game's same-named companion at another path (#677). Judge by
    // path SHAPE, not isFullExePath: a full-path attempt whose exe is missing at
    // finalize time must still stay path-scoped, or the #677 bug reappears.
    const nameFallbackEligible = !isPathScopedExe(attempt.appPath)
    runningProcesses.forEach((appProcess, runningKey) => {
      if (
        (attemptKey && runningKey === attemptKey) ||
        (nameFallbackEligible && getExeName(appProcess.path) === attempt.processName)
      ) {
        runningProcesses.delete(runningKey)
      }
    })
  })

  const failedAttempts = finalizedAttempts.filter(hasFailedToClose)
  // Counted by filtering rather than by subtracting two overlapping tallies. An
  // attempt that verifiably found nothing at its path closed nothing, so it is
  // neither a success nor a failure: counting it reported one process as two
  // whenever a sibling had already covered it, and subtracting it separately
  // could deduct the same attempt twice (Codex P2 on #818).
  const closedAttempts = finalizedAttempts.filter(
    (attempt) => !hasFailedToClose(attempt) && !attempt.closedNothing
  )
  const closedCount = closedAttempts.length
  const failures: KillFailure[] = failedAttempts.map((attempt) => {
    const appPath = attempt.appPath || attempt.processName
    return {
      // The slot's name, as the profile switch says it (#1168).
      appName: getCompanionName(appPath, attempt.gameKey),
      appPath,
      reason: getKillFailureReason(attempt)
    }
  })

  return {
    success: failedAttempts.length === 0,
    message:
      closedCount > 0
        ? `Closed ${closedCount} companion app${closedCount === 1 ? '' : 's'}.`
        : undefined,
    closedCount,
    // By path, for the profile switch, which names what it closed (#879). Not
    // an attempt that found its app already gone: `closedCount` counts it,
    // since the image is gone either way, but this kill did not close it
    // (CodeRabbit on #1137).
    closedPaths: closedAttempts.flatMap((attempt) =>
      attempt.appPath && !attempt.notFound ? [attempt.appPath] : []
    ),
    failedCount: failedAttempts.length,
    failures
  }
}

export interface CompanionTarget {
  processName: string
  appPath: string
  /** Whether this target closes by image name (`/IM`) or scoped to its path. */
  scope: 'name' | 'path'
  /**
   * Every profile that configures this target, in enumeration order. Usually
   * one. More than one is the case #772 is about: a utility shared across
   * profiles (Oculus Tray Tool, SimHub, CrewChief) has no single owner, and the
   * map used to silently keep whichever profile was enumerated last.
   */
  gameKeys: string[]
}

/**
 * Map key for a companion killed by IMAGE NAME (the curated utility list). The
 * name is the whole identity: one `taskkill /IM` covers every profile that
 * enabled it, so the same name from two profiles is one target, not two.
 */
function companionTargetNameKey(processName: string): string {
  return `name:${processName.toLowerCase()}`
}

/**
 * Map key for a companion killed by PATH (a tracked companion path). The path
 * is the identity, not the basename: two profiles pointing at two different
 * `Overlay.exe` files are two separate processes and both need closing. Keying
 * by basename collapsed them and closed only one (#772).
 */
function companionTargetPathKey(processPath: string): string {
  return `path:${normalizePathForComparison(processPath)}`
}

/**
 * The game a failed close should be filed under, or `undefined` when the target
 * is configured in more than one profile.
 *
 * Undefined is the honest answer, not a fallback. For a companion SimLauncher
 * launched itself the owner is known and comes from `runningProcesses`, which
 * never reaches this function. What reaches it is a configured companion that is
 * merely *running*, and when several profiles configure it there is nothing that
 * makes one of them its owner. Naming one anyway is exactly the defect: it made
 * a game the user never started surface as having leftover apps, which is why
 * the tray Close Apps item was pulled before 1.0.0 (#772, blocks #519).
 *
 * The failure is still reported either way. `finalizeKillAttempts` builds
 * `failures` from the attempts alone, so the toast names the app regardless of
 * whether anything can be attributed.
 */
function resolveCompanionTargetGameKey(target: CompanionTarget): string | undefined {
  return target.gameKeys.length === 1 ? target.gameKeys[0] : undefined
}

/**
 * The configured companions a Close Apps of `gameKey` (or of every game) would
 * target, resolved from the stored profiles as they are now.
 *
 * Exported for auto-close, which takes this resolution when it arms and hands
 * it back to `killLaunchedApps` 15 seconds later, so the close acts on the
 * session that ended rather than on the profile as edited since (#827).
 *
 * `includeUntracked` is for the opposite question, which apps to keep away from
 * (`createHeldAppMatcher`), and never for a list of what to close.
 */
export function getProfileCompanionTargets(
  gameKey?: string,
  { includeUntracked = false } = {}
): Map<string, CompanionTarget> {
  const profiles = getStoredProfiles()
  const gamePaths = getStoredStringRecord('gamePaths')
  const appPaths = getStoredStringRecord('appPaths')
  const companionTargets = new Map<string, CompanionTarget>()

  const gameExePaths = getConfiguredGameExePaths()
  const isConfiguredSecondary = getConfiguredSecondaryMatcher()

  // Record `profileGameKey` as an owner of `key`, creating the target on first
  // sight. Never overwrites: a repeated key means another profile configures the
  // same target, which is information, not a collision to resolve by last write.
  const addOwner = (key: string, target: Omit<CompanionTarget, 'gameKeys'>, owner: string) => {
    const existing = companionTargets.get(key)
    if (!existing) {
      companionTargets.set(key, { ...target, gameKeys: [owner] })
      return
    }
    if (!existing.gameKeys.includes(owner)) {
      existing.gameKeys.push(owner)
    }
  }

  Object.entries(profiles || {}).forEach(([profileGameKey, profileEntry]) => {
    if (gameKey && profileGameKey !== gameKey) {
      return
    }

    const profile = getActiveStoredProfile(profileEntry)

    // Tracking off means SimLauncher does not manage this profile's apps at all
    // (#591, desired behavior 2). Skipping the recording in spawn.ts is not
    // enough on its own: this function rebuilds targets from the stored profile
    // rather than from what was launched, so without this guard the tray's
    // Close Apps would still find and kill apps the user explicitly opted out
    // of us touching. `getClosableLaunchedAppGameKeys` reads the same map, so
    // this also stops the action being OFFERED for that profile. Gating here
    // rather than storing the toggle's effect is what lets turning tracking back
    // on restore the affordance with no relaunch (#591).
    if (!includeUntracked && !isProcessTrackingEnabled(profile)) {
      return
    }

    // The hardcoded list is curated utility process names, never a configured
    // game path, so it needs no game-path filtering. It does need the secondary
    // rule: a `/IM` kill reaches every process with that image name, including
    // one a profile lists under "Secondary executables to watch", which is the
    // game (#932).
    Object.keys(UTILITY_COMPANION_PROCESS_NAMES).forEach((utilityKey) => {
      if (isUtilityEnabled(profile, utilityKey)) {
        getUtilityAgents(utilityKey, isConfiguredSecondary).forEach((agent) =>
          addOwner(
            companionTargetNameKey(agent.processName),
            { ...agent, scope: 'name' },
            profileGameKey
          )
        )
      }
    })

    getProfileTrackablePaths(profileGameKey, profile, appPaths, gamePaths).forEach(
      (processPath) => {
        // A bare image name is tracked and awaited, never closed. Two kinds reach
        // here. A secondary typed by name is the game (the secondary check below
        // would refuse it anyway). The other is a companion typed into Apps as a
        // bare name (`Overlay.exe`), which only gets this far when the file
        // happens to sit in SimLauncher's working directory.
        //
        // Decided on #932 (2026-10-11, point 2): no change, it stays tracked and
        // is never closed. The options that were rejected, so a later change
        // starts from the reasons:
        // - A, close it by name: `/IM` reaches every same-named process on the
        //   machine, which is why #677 confined name kills to the curated list.
        // - B, decide by origin for utilities too: two rules for one shape.
        // - C, refuse the shape at save: breaks the rare setup that works today
        //   by accident. Browse always stores a full path, so a bare name only
        //   ever comes from typing.
        if (!isPathScopedExe(processPath)) {
          return
        }
        // Everything under "Secondary executables to watch" is the game, so it
        // is never a target, path or name (#932, point 1). Before this, a
        // secondary stored as a full path was closed unless it equalled a
        // configured game path, and that is exactly what Browse stores.
        if (isConfiguredSecondary(processPath)) {
          return
        }
        if (gameExePaths.has(normalizePathForComparison(processPath))) {
          return
        }
        addOwner(
          companionTargetPathKey(processPath),
          { processName: getExeName(processPath), appPath: processPath, scope: 'path' },
          profileGameKey
        )
      }
    )
  })

  // A curated utility whose executable path is ALSO configured yields both a
  // name-keyed and a path-keyed target for the same process. Issuing both would
  // close one app twice and count it twice, so the image-name entry is dropped
  // in favour of the path-scoped one, which is strictly more precise and hits
  // the same process.
  //
  // The old basename keying collapsed these too, but by accident: both landed on
  // the same Map key and the path branch happened to be enumerated second.
  // Keying by identity separated them, so the collapse has to be deliberate --
  // and, unlike the accident, it has to be narrow.
  //
  // Matching on the process name alone is NOT enough. `getProfileTrackablePaths`
  // pulls `appPaths[key]` exactly when that utility is enabled, so a genuine
  // duplicate always carries the SAME owners on both scopes. A basename shared
  // by coincidence does not: another profile's freeform `trackedProcessPaths`
  // entry can happen to be called the same thing. Collapsing that would delete a
  // target this profile really configured, leaving the survivor looking uniquely
  // owned by a profile that never enabled the utility -- #772 reintroduced --
  // and dropping the `/IM` coverage along with it.
  //
  // So a name target is only a duplicate if every profile that owns it also
  // owns a path target for the same process. Merging the owners instead would
  // fix the attribution but still lose that coverage.
  const pathTargetsByName = new Map<string, CompanionTarget[]>()
  companionTargets.forEach((target) => {
    if (target.scope !== 'path') {
      return
    }
    const existing = pathTargetsByName.get(target.processName)
    if (existing) {
      existing.push(target)
    } else {
      pathTargetsByName.set(target.processName, [target])
    }
  })
  companionTargets.forEach((target, key) => {
    if (target.scope !== 'name') {
      return
    }
    const pathTargets = pathTargetsByName.get(target.processName)
    if (!pathTargets) {
      return
    }
    const everyOwnerReachableByPath = target.gameKeys.every((owner) =>
      pathTargets.some((pathTarget) => pathTarget.gameKeys.includes(owner))
    )
    if (everyOwnerReachableByPath) {
      companionTargets.delete(key)
    }
  })

  return companionTargets
}

type HeldAppMatcher = (target: { processName: string; appPath: string }) => boolean

/**
 * Which apps another game holds (#878): that game is running or starting, and
 * its profile has the app switched on, or SimLauncher started the app for it. An
 * automatic close leaves those alone, so the end of one game never takes an
 * overlay from under the next.
 *
 * Only automatic closes ask. Close Apps is the user saying what to close.
 */
function createHeldAppMatcher(gameKey: string, read: RunningProcessNamesResult): HeldAppMatcher {
  const otherLiveGames = getLiveGameKeys(read).filter((liveGameKey) => liveGameKey !== gameKey)
  const heldApps = [
    ...otherLiveGames.flatMap((liveGameKey) =>
      Array.from(getProfileCompanionTargets(liveGameKey, { includeUntracked: true }).values())
    ),
    ...Array.from(runningProcesses.values())
      .filter((appProcess) => otherLiveGames.includes(appProcess.gameKey))
      .map(({ path: appPath }) => ({ processName: getExeName(appPath), appPath }))
  ]
  // Two paths are two apps, however alike their names. An agent known only by
  // its image name closes, and is held, under that name wherever it runs.
  return ({ processName, appPath }) =>
    heldApps.some(
      (held) =>
        held.processName === processName &&
        (!isPathScopedExe(held.appPath) ||
          !isPathScopedExe(appPath) ||
          pathsEqual(held.appPath, appPath))
    )
}

/**
 * Closes what of `targets` runs, politely first when that is on. An automatic
 * close names its game, and then nothing another game holds is closed: judged on
 * `read`, which chose the targets, and again after the polite request.
 */
function closeRunningTargets(
  targets: CloseTarget[],
  read: RunningProcessNamesResult,
  automaticFor?: string
): Promise<KillAttemptResult[]> {
  const running = targets.filter((target) => read.processNames.has(target.processName))
  const askFirst = getStoredBoolean('gracefulCloseEnabled')
  if (automaticFor === undefined) {
    return closeTargets(running, { askFirst })
  }
  const isHeld = createHeldAppMatcher(automaticFor, read)
  return closeTargets(
    running.filter((target) => !isHeld(target)),
    {
      askFirst,
      findHeldNow: async () => {
        invalidateProcessNameCache()
        return createHeldAppMatcher(automaticFor, await readRunningProcessNames())
      }
    }
  )
}

/**
 * Attach the stranded-consent-prompt count to a kill result (#809).
 *
 * A COUNT, not a sentence. Pre-baking the copy into `message` looked simpler
 * and was wrong: the profile-switch flow discards `message` entirely and the
 * renderer ignores it on a failed kill, so the explanation was produced
 * correctly and never shown. The renderer composes the wording, next to
 * `formatKillFailures` and `formatSkippedLaunchEntries`.
 *
 * Taken in each entry point's PROLOGUE, from what its own
 * `cancelPendingElevatedHandoffs` call returned: that runs synchronously before
 * any await and reports only the hosts it killed itself, so the count belongs
 * to the kill that caused it even when a second kill overlaps this one's async
 * work (#873).
 */
function withStrandedConsentPrompts(result: KillResult, strandedPromptCount: number): KillResult {
  return strandedPromptCount > 0
    ? { ...result, strandedConsentPrompts: strandedPromptCount }
    : result
}

/**
 * A copy of targets resolved earlier, without any the resolver would rule out
 * now.
 *
 * The resolver never returns three things: a secondary, which is the game
 * (#932), a configured game path, and a path whose file does not exist. A
 * snapshot taken 15 seconds earlier must not get past those because something
 * changed inside the window. The last one matters most: `killProcessByImageName`
 * falls back to `taskkill /IM` for a path that is no longer a file, so a
 * companion renamed or removed in the window would close every same-named
 * process on the machine (CodeRabbit on #1133). Filters that can only remove a
 * target cannot add an app the session never had, which is what the snapshot
 * is for (#827).
 */
function withoutRuledOutTargets(
  targets: ReadonlyMap<string, CompanionTarget>
): Map<string, CompanionTarget> {
  const gameExePaths = getConfiguredGameExePaths()
  const isConfiguredSecondary = getConfiguredSecondaryMatcher()
  return new Map(
    Array.from(targets).filter(([, target]) =>
      target.scope === 'name'
        ? !isConfiguredSecondary(target.processName)
        : isValidExePath(target.appPath) &&
          !isConfiguredSecondary(target.appPath) &&
          !gameExePaths.has(normalizePathForComparison(target.appPath))
    )
  )
}

export interface KillLaunchedAppsOptions {
  /**
   * Close these configured companions instead of resolving them now. Auto-close
   * passes the targets it resolved when it armed: a profile edited inside its
   * window must neither add an app the session never had nor spare one it had
   * (#827, decision 8). Copied before use, because the close deletes the
   * targets a tracked child already covers, and anything the resolver would
   * rule out now is dropped (`withoutRuledOutTargets`).
   *
   * Only the configured companions. What SimLauncher launched itself for this
   * game is still read from `runningProcesses`, which a profile edit does not
   * change, and anything launched after arming moved the launch generation,
   * which cancels the close before it gets here.
   */
  companionTargets?: ReadonlyMap<string, CompanionTarget>
  /** Nobody pressed anything: leave alone what another game holds (#878). */
  automatic?: boolean
}

export async function killLaunchedApps(
  gameKey?: string,
  options: KillLaunchedAppsOptions = {}
): Promise<KillResult> {
  // First, before any await: the game watcher ends a wait Launch armed, and
  // during a race it stops itself from starting again what this closes (#987).
  notifyCloseAppsRequested(gameKey)
  // Cancel any in-flight launchProfileApps sequence for this gameKey (or all
  // of them, for the gameKey-less tray/global kill) before touching the
  // process list — otherwise the launch loop can spawn its next queued app
  // during or after this kill (#670).
  abortActiveLaunches(gameKey)
  // The abort only stops the sequence. Pending UAC handoffs are killed here,
  // whatever their age (#873), or approving a prompt afterwards starts an app
  // the user just closed (Codex P1 on #779). The game's own pending launch is
  // part of "the launch in progress" this action stops, so it is included.
  //
  // Tracked handoffs only. This is the "close everything I manage" action, and a
  // fire-and-forget profile (#591) has opted its apps out of being managed, so
  // killing the host would strand a prompt the user was still entitled to
  // answer. The exclusion is HERE rather than at registration because the other
  // consumers, the profile switch and the config import, want the opposite:
  // those are profile-departure events, and fire-and-forget protects a running
  // app from being closed, not a departed profile from being finished with
  // (Codex P2 on #842).
  //
  // Read LIVE from the active profile, not from anything stored on the handoff.
  // A prompt can sit unanswered across any number of toggles in both directions,
  // and a recorded flag only gets refreshed by whatever pass thinks to refresh
  // it -- the version that stored it was updated by the untracked reconcile,
  // which only ever sees the untracked set, so turning tracking back ON never
  // restored it and Close Apps ignored the handoff forever. The current profile
  // is the answer to "does the user manage this?" by definition.
  //
  // This predicate is the WHOLE rule now. It used to be bypassed whenever the
  // game's sequence was still registered, because the abort above killed every
  // pending host of the sequence first, untracked ones included, and the tray
  // aborts every game at once (#873).
  const strandedPromptCount = cancelPendingElevatedHandoffs(gameKey, (handoff) =>
    isHandoffProfileTracked(handoff.gameKey)
  )

  // Before the first await (Codex P2 on #985): a companion can exit while the
  // initial scan below is pending, and its `exit` publish would then land with
  // nothing holding the game. Held until every leftover is registered as
  // unclosed, see holdGamesDuringClose (#976).
  const endClose = markClosing(gameKey)
  try {
    return await closeLaunchedApps(gameKey, strandedPromptCount, endClose, options)
  } finally {
    endClose()
  }
}

async function closeLaunchedApps(
  gameKey: string | undefined,
  strandedPromptCount: number,
  endClose: () => void,
  options: KillLaunchedAppsOptions
): Promise<KillResult> {
  const read = await readRunningProcessNames()
  const isGameProcess = createLaunchedGameGuard()
  const companionTargets = options.companionTargets
    ? withoutRuledOutTargets(options.companionTargets)
    : getProfileCompanionTargets(gameKey)
  const targets: CloseTarget[] = []

  runningProcesses.forEach((appProcess, runningKey) => {
    const { process: child, path: appPath } = appProcess
    if (gameKey && appProcess.gameKey !== gameKey) {
      return
    }
    // Never terminate a configured game. The isGame flag alone is not enough:
    // the same exe launched under a non-owning profile is recorded isGame=false,
    // so the all-profiles close would otherwise kill it (#519).
    if (isGameProcess(appProcess)) {
      return
    }

    const processName = getExeName(appPath)
    // This process is about to be tree-killed, so drop the companion targets that
    // would hit it again: its own path, and the curated image-name entry, whose
    // `taskkill /IM` would cover it by name. A same-named companion at a
    // DIFFERENT path is deliberately left alone now that paths are keyed by path
    // rather than by basename — it is a separate process and still needs closing.
    companionTargets.delete(companionTargetPathKey(appPath))
    companionTargets.delete(companionTargetNameKey(processName))

    if (read.processNames.has(processName)) {
      targets.push({ processName, appPath, child, gameKey: appProcess.gameKey })
    } else {
      runningProcesses.delete(runningKey)
    }
  })

  companionTargets.forEach((target) => {
    targets.push({
      processName: target.processName,
      appPath: target.appPath,
      gameKey: resolveCompanionTargetGameKey(target)
    })
  })

  const result = await finalizeKillAttempts(
    await closeRunningTargets(targets, read, options.automatic ? gameKey : undefined),
    gameKey
  )
  // Released BEFORE the publish (Codex P2 on #985): by now every leftover is
  // registered as unclosed and keeps its game launched on its own, so the hold
  // has nothing left to cover, and a snapshot taken under it would keep a
  // tracked app Close Apps never targets (a bare-name secondary) on the row
  // until the next scan. The close is over for the watcher as well, and the
  // publish's own scan is what starts a race it kept waiting (#987). The
  // caller's `finally` does both on the error path.
  endClose()
  await publishRunningApps('kill')
  return withStrandedConsentPrompts(result, strandedPromptCount)
}

/**
 * Marks a close as running for the two that must know: the running poll holds
 * its games as launched (#976), and the watcher starts no race of theirs into it
 * (#987). Returns the end of both, which may be called more than once.
 */
function markClosing(gameKey?: string): () => void {
  const releaseHeldGames = holdGamesDuringClose(getLaunchedGameKeys(gameKey))
  const endClose = beginClose(gameKey)
  return () => {
    releaseHeldGames()
    endClose()
  }
}

/**
 * The games the running poll currently counts as launched from SimLauncher's
 * own records, within a Close Apps' scope. Only these are held: holding a game
 * that was not already launched would surface its tracked apps for the length
 * of the close, a flash of its own.
 */
function getLaunchedGameKeys(gameKey?: string): string[] {
  return [
    ...runningProcesses.values(),
    ...unclosedProcesses.values(),
    ...processNameMismatchWarnings.values()
  ]
    .map((entry) => entry.gameKey)
    .filter((entryKey) => !!entryKey && (gameKey === undefined || entryKey === gameKey))
}

/**
 * Which game keys killLaunchedApps(gameKey) currently has at least one target
 * for: a tracked non-game process whose exe is running, or a configured /
 * hardcoded companion whose process is running.
 *
 * This drives the secondary Close Apps control (#673), the affordance that is
 * otherwise lost when the in-memory maps do not survive a restart. Its
 * predecessor answered one game key at a time and ran its own enumeration, and
 * its JSDoc forbade calling it from a timer for that reason: one PowerShell
 * spawn is fine for a click and is not fine once per poll, let alone once per
 * ROW per poll. The affordance has to appear and clear on its own as processes
 * come and go, so an on-demand shape could not drive it. Hence the inversion:
 * answer every key at once, from a resolver the caller already paid for, which
 * is zero extra spawns in the steady state (#846).
 *
 * KEEP IN SYNC with killLaunchedApps above — the two membership conditions here
 * mirror its two kill-task branches. Deliberately NOT derived from
 * getRunningApps(): that list gates companions on the owning game being launched
 * or adopted, while killLaunchedApps closes configured companions regardless, so
 * the surfaced list would under-report closable targets. That difference is the
 * whole point here, because the profile whose companions are invisible is
 * exactly the one this control exists for.
 *
 * One deliberate asymmetry with killLaunchedApps, and it is not drift: this
 * verifies a candidate against its PATH (#674) where the scheduling there stays
 * name-gated. The two answer different questions. Scheduling a kill for a path
 * nothing is running at costs a lookup and nothing else, because the kill is
 * path-scoped and finalizeKillAttempts now judges the empty result correctly.
 * Telling the user there is something to close when there is not is the defect
 * this would otherwise ship to #673.
 *
 * A target owned by SEVERAL profiles marks all of them. That is honest rather
 * than convenient: one SimHub configured in three profiles genuinely is closable
 * from any of the three, and a click on any one of them closes the same process.
 * The strip is what distinguishes "this profile's session" from "this profile
 * could close it", and the strip is deliberately untouched here (#794 owns it).
 */
export function getClosableLaunchedAppGameKeys(
  processNames: Set<string>,
  isPathRunning: (appPath: string) => boolean
): Set<string> {
  const closableGameKeys = new Set<string>()
  const isGameProcess = createLaunchedGameGuard()
  // What a launch of ours already accounts for. A companion SimLauncher started
  // as part of one profile belongs to THAT profile, so the configured-target
  // pass below must not hand it to every other profile that merely lists the
  // same app: launching one game otherwise put a close control on every other
  // row sharing a companion, and each of those clicks would have closed the
  // running game's own companion (#853). This is not inventing attribution, it
  // is keeping the attribution the launch already recorded. Ownership is
  // genuinely unknown only for companions nobody started through us, which is
  // the cohort #851 is about; those still fall through to every owner below.
  const launchOwnedPaths = new Set<string>()
  const launchOwnedNames = new Set<string>()
  const companionTargets = Array.from(getProfileCompanionTargets().values())

  for (const appProcess of runningProcesses.values()) {
    if (isGameProcess(appProcess)) {
      continue
    }
    if (!isPathRunning(appProcess.path)) {
      continue
    }
    launchOwnedPaths.add(normalizePathForComparison(appProcess.path))
    launchOwnedNames.add(appProcess.name.toLowerCase())
    closableGameKeys.add(appProcess.gameKey)
  }

  // The other way a launch establishes ownership: it handled the app but holds
  // no child handle for it, because the app was already running, was handed off
  // elevated, or replaced the process we started (`adoptedCompanionOwners`).
  //
  // Re-derived from the store on every read rather than trusted from record
  // time, and the claim is worth nothing unless the profile STILL configures
  // that path. Close Apps builds its targets from the store too, so a claim on
  // an app the profile has since dropped would offer a close that targets
  // nothing. That check also subsumes #591: `getProfileCompanionTargets` omits
  // profiles with tracking off, so a claim made while tracking was on goes
  // quiet while it is off and comes back after, with nothing deleted.
  for (const [ownedKey, owner] of adoptedCompanionOwners) {
    const configuredTarget = companionTargets.find(
      (target) =>
        target.scope === 'path' &&
        normalizePathForComparison(target.appPath) === ownedKey &&
        target.gameKeys.includes(owner.gameKey)
    )
    if (!configuredTarget) {
      continue
    }
    // Ask about the path AS CONFIGURED NOW, not as it was spelled when the
    // claim was made (Codex on #853). The two match after normalization but the
    // tick keys its answers by the raw string, so a re-saved path in a
    // different case or slash style would go unanswered, and an unanswered path
    // reads as running: the claim would outlive its process forever. Healing
    // the record here also fixes the prune, which has no targets of its own.
    owner.path = configuredTarget.appPath
    if (!isPathRunning(owner.path)) {
      continue
    }
    launchOwnedPaths.add(ownedKey)
    launchOwnedNames.add(getExeName(owner.path).toLowerCase())
    closableGameKeys.add(owner.gameKey)
  }

  for (const target of companionTargets) {
    // A curated name-scoped target has no path to verify against, so it keeps
    // the name-only answer. That is not a gap being tolerated: `/IM` is how such
    // a target would be closed too, so name membership is exactly the condition
    // under which closing it would do something.
    const isRunning =
      target.scope === 'name' ? processNames.has(target.processName) : isPathRunning(target.appPath)

    if (!isRunning) {
      continue
    }
    // Already owned by a launch of ours, so it is not up for adoption by the
    // other profiles that configure it. See `launchOwnedPaths` above.
    const isLaunchOwned =
      target.scope === 'name'
        ? launchOwnedNames.has(target.processName)
        : launchOwnedPaths.has(normalizePathForComparison(target.appPath))
    if (isLaunchOwned) {
      continue
    }

    target.gameKeys.forEach((owner) => closableGameKeys.add(owner))
  }

  return closableGameKeys
}

/**
 * Closes the apps that wait for the game once it has ended (#987), the way
 * auto-close ends the launcher's session: politely first when that is on, and
 * never a game, nor an app another game holds. By path throughout, so of two
 * same-named apps each one closes.
 */
async function closeAppsAfterGame(
  gameKey: string,
  entries: ProfileLaunchEntry[]
): Promise<KillAttemptResult[]> {
  const read = await readRunningProcessNames()
  const isGameProcess = createLaunchedGameGuard()
  const isConfiguredSecondary = getConfiguredSecondaryMatcher()
  // By path, or an agent's name, so an exe two slots share closes once.
  const targets = new Map<string, CloseTarget>()

  entries.forEach(({ path: appPath }) => {
    const recorded = runningProcesses.get(normalizePathForComparison(appPath))
    const child = recorded?.gameKey === gameKey ? recorded.process : undefined
    // A bare name closes only as the child we started. Without one, `/IM` would
    // end every process of that name on the machine, so Close Apps leaves such an
    // app alone too (#932, see `getProfileCompanionTargets`; Codex on #1198).
    if (
      (child || isPathScopedExe(appPath)) &&
      !isGameProcess({ isGame: recorded?.isGame === true, path: appPath })
    ) {
      targets.set(companionTargetPathKey(appPath), {
        processName: getExeName(appPath),
        appPath,
        child,
        gameKey
      })
    }
  })
  // An agent that a slot points at is that slot's app: closed by its path above
  // when the slot waits for the game, and left alone when it starts with Launch.
  const appsWithASlot = [...targets.values(), ...getProfileCompanionTargets(gameKey).values()]
    .filter((target) => isPathScopedExe(target.appPath))
    .map((target) => target.processName)
  entries
    .flatMap((entry) => getUtilityAgents(entry.key, isConfiguredSecondary))
    .filter((agent) => !appsWithASlot.includes(agent.processName))
    .forEach((agent) =>
      targets.set(companionTargetNameKey(agent.processName), { ...agent, gameKey })
    )

  return closeRunningTargets(Array.from(targets.values()), read, gameKey)
}

/**
 * Stops the apps a profile switch is leaving behind, or, when `automatic`, the
 * apps that wait for the game once it has ended (#987).
 *
 * Takes ENTRIES rather than paths, and that is load-bearing rather than
 * cosmetic. The kill itself only ever needs paths: two slots pointing at one exe
 * (#357) are a single target to a process killer, and stopping the exe stops it
 * for both. But this call also cancels pending elevated handoffs, and a pending
 * handoff has never started, so it is not a process at all -- it is a registry
 * entry that knows exactly which slot it belongs to. Narrowing that by path
 * cancels the retained slot's consent prompt alongside the leaving one, which is
 * the same over-cancel #782 exists to remove (Codex P2 on #842).
 *
 * The caller is the only party that knows which SLOTS are stopping, so the
 * signature takes what it has instead of letting it flatten the identity away
 * and leaving this function to guess.
 */
export async function killProfileApps(
  gameKey: string,
  entriesToKill: ProfileLaunchEntry[],
  options?: KillProfileAppsOptions
): Promise<KillResult> {
  const appPathsToKill = entriesToKill.map((entry) => entry.path)
  const gamePaths = getStoredStringRecord('gamePaths')
  const gamePath = gamePaths?.[gameKey]
  const storedAppPathTargets = getStoredAppPathTargets()
  const validAppPathsToKill: string[] = []
  const killTasks: Promise<KillAttemptResult>[] = []
  const killedExeNames = new Set<string>()

  // Validate the entire list before acting on any of it. An all-or-nothing
  // check avoids a partial kill where some apps close and others are rejected,
  // which would leave the profile in an inconsistent half-closed state.
  for (const appPath of appPathsToKill) {
    if (
      !isValidExePath(appPath) ||
      !storedAppPathTargets.has(normalizePathForComparison(appPath))
    ) {
      return {
        success: false,
        error: 'Kill request includes an app path that is not configured.',
        closedCount: 0,
        failedCount: 0,
        failures: []
      }
    }

    validAppPathsToKill.push(appPath)
  }

  // Cancel any in-flight launchProfileApps sequence for this gameKey before
  // doing kill work, same reasoning as killLaunchedApps above (#670). Placed
  // after the synchronous validation so a rejected (not-configured-path)
  // request doesn't cancel a legitimate in-flight launch as a side effect —
  // but BEFORE the tasklist scan below: that await can be slow, and a launch
  // loop sitting in a short inter-app wait could otherwise spawn its next app
  // before the abort lands, leaving it running past this kill's snapshot.
  //
  // `options.except` is set by switch-profile-apps (#716): that handler
  // registers its own controller before calling this to kill the outgoing
  // profile's apps, and must not have that same call self-abort the switch
  // it is in the middle of performing. A real Close Apps click never passes
  // `except`, so it still cancels a switch's launch as before.
  abortActiveLaunches(gameKey, options)
  // Same reason as killLaunchedApps: the abort only stops the sequence, so a
  // pending handoff's host is killed here or not at all (#779 Codex P1, #873).
  // And the same consequence: each one killed leaves its consent prompt behind
  // (#809).
  //
  // Scoped to what this call is actually stopping, unlike killLaunchedApps which
  // really does mean the whole game. This one is a SUBSET operation: a profile
  // switch stopping one app was cancelling every pending handoff for the game,
  // including one for an app both profiles enable and that the switch was never
  // going to touch (#782).
  //
  // Matched by SLOT KEY, and only entries that survived validation are eligible:
  // a path this call refused to kill has no business cancelling anything.
  //
  // The key alone, not key plus path. Two slots can share an exe with different
  // args (#357), so a path match kills the retained slot's prompt alongside the
  // leaving one, and the key is what tells them apart. Adding the path on top
  // then breaks it the other way: the registry's path is a launch-time snapshot
  // while these entries carry the CURRENT `appPaths`, so editing that slot's exe
  // in Settings while a prompt is unanswered makes the two disagree and the
  // handoff survives the switch away from it (Codex P2 on #842). The key does
  // not move.
  const validPaths = new Set(validAppPathsToKill.map(normalizePathForComparison))
  const keysBeingKilled = new Set(
    entriesToKill
      .filter((entry) => validPaths.has(normalizePathForComparison(entry.path)))
      .map((entry) => entry.key)
  )
  const strandedPromptCount = cancelPendingElevatedHandoffs(
    gameKey,
    (handoff) => handoff.appKey !== undefined && keysBeingKilled.has(handoff.appKey)
  )

  if (options?.automatic) {
    // As killLaunchedApps does. A switch needs no mark: it holds the launch
    // lock, and a race waits for that anyway.
    const endClose = markClosing(gameKey)
    try {
      const attempts = await closeAppsAfterGame(gameKey, entriesToKill)
      const result = await finalizeKillAttempts(attempts, gameKey)
      endClose()
      await publishRunningApps('kill')
      return withStrandedConsentPrompts(result, strandedPromptCount)
    } finally {
      endClose()
    }
  }

  const { processNames } = await readRunningProcessNames()

  // First pass: prefer killing via the ChildProcess handle (PID-based /T /F
  // tree kill) for apps that SimLauncher itself spawned and still owns. This
  // is more precise than image-name matching and correctly terminates child
  // processes the app may have spawned.
  validAppPathsToKill.forEach((appPath) => {
    if (gamePath && pathsEqual(appPath, gamePath)) {
      return
    }
    if (!processNames.has(getExeName(appPath))) {
      return
    }

    const runningApp = runningProcesses.get(normalizePathForComparison(appPath))

    if (runningApp && runningApp.gameKey === gameKey && !runningApp.isGame) {
      suppressProcessNameMismatchWarning(appPath)
      killTasks.push(killProcessTree(runningApp.process, appPath, runningApp.gameKey))
      killedExeNames.add(getExeName(appPath))
      return
    }
  })

  // Second pass: fall back to WMI path-scoped image-name kill for apps that
  // are running but were not launched by this SimLauncher session (externally
  // started or session-restored). `killedExeNames` prevents double-killing an
  // exe that was already handled in the first pass.
  validAppPathsToKill.forEach((appPath) => {
    if (gamePath && pathsEqual(appPath, gamePath)) {
      return
    }

    const processName = getExeName(appPath)

    if (!killedExeNames.has(processName) && processNames.has(processName)) {
      killTasks.push(killProcessByImageName(processName, appPath, gameKey))
      killedExeNames.add(processName)
    }
  })

  const result = await finalizeKillAttempts(await Promise.all(killTasks), gameKey)
  await publishRunningApps('kill')
  return withStrandedConsentPrompts(result, strandedPromptCount)
}
