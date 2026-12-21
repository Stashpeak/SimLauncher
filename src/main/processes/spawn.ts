import type { WebContents } from 'electron'
import fs from 'fs'
import path from 'path'

import { formatLaunchSettleRefusal } from '../../shared/launchSettle'
import { writeAppErrorLog } from '../errorLog'
import {
  getActiveProfileForGame,
  getStoredProfiles,
  isProcessTrackingEnabled,
  resolveNamedProfile
} from '../profiles'
import { getStoredStringRecord, store } from '../store'
import {
  getErrorCode,
  getErrorMessage,
  isValidExePath,
  normalizePathForComparison,
  pathsEqual,
  wait
} from '../utils'

import { execFileUnlessAborted, spawnUnlessAborted } from './guardedStart'
import {
  buildLaunchSummaryMessage,
  buildNothingToLaunchMessage,
  buildStoppedLaunchMessage,
  getGameDisplayName
} from './launchSummary'
import { buildLaunchFailureSentence, classifyLaunchFailure } from './launchFailures'
import { armLaunchSettle, getLaunchSettleUntil } from './launchState'
import { describeLaunchOutcomes } from './launchOutcomes'
import {
  adoptedCompanionOwners,
  confirmClaimedStart,
  consumeProcessNameMismatchWarningSuppression,
  hasOtherActiveLaunchControllers,
  hasPendingElevatedHandoffForPath,
  isElevatedHandoffPending,
  isLaunchAwaitingElevation,
  processNameMismatchWarnings,
  registerActiveLaunch,
  registerPendingElevatedHandoff,
  runningProcesses,
  unregisterActiveLaunch,
  unregisterPendingElevatedHandoff
} from './state'
import { isConsoleExecutable } from './subsystem'
import { describeProfileSwitchClaims, isProfileSwitchInFlight } from './switchClaim'
import { invalidateProcessNameCache, readRunningProcessNames } from './tasklist'
import { resolveRunningConfiguredPaths } from './win32KillUtils'
import { buildWindowsArgumentLine } from './windowsCommandLine'
import type {
  AppLaunchResult,
  LateElevatedOutcome,
  LaunchFailureReason,
  LaunchProfileAppsOptions,
  LaunchResult,
  ProfileLaunchEntry,
  ProfileLaunchInput,
  SkippedLaunchEntry
} from './types'
import { publishRunningApps } from './running'

const activeLaunches = new Set<string>()
// After a launch completes, block further launches process-wide (across all
// windows: the deadline is a single module-level value in launchState.ts, not
// per-window) for this duration. Apps that self-relaunch under a different
// process name (the mismatch-warning scenario) can trigger a second fast-exit
// within a few seconds; the block prevents a race where the user clicks Launch
// again before the UI reflects the real state.
const POST_LAUNCH_BLOCK_MS = 10000
const PROCESS_NAME_MISMATCH_WARNING_CHANNEL = 'process-name-mismatch-warning'

// How long the ordered launch loop will wait on a single elevated (UAC) handoff
// before continuing without it. The elevated fallback is awaited inside the
// sequential loop while the global single-flight guard (activeLaunches) is held,
// so an unanswered consent prompt would otherwise park the game + remaining
// companions — and reject every other window's Launch — for the whole ~120s
// Windows consent timeout (#675). This is the grace window; see launchElevated.
// Exported for unit tests only — not part of the processes barrel surface.
export const ELEVATED_HANDOFF_MAX_WAIT_MS = 10000

// True outcomes of elevated handoffs that settled AFTER the sequence stopped
// waiting and resolved the promise as `elevated`: the grace timer (#675), an
// abort or a cancel (#873). The awaited value cannot be corrected once it is
// out, so without this the sequence summary would keep telling the user an app
// "started with administrator permission and cannot be closed" even when a
// cancel killed the host and nothing survived, or when the user denied the
// prompt (Codex P2 on #779).
//
// Keyed by a per-handoff id, NOT by appPath, for two independent reasons
// (both CodeRabbit Majors on #779):
//   1. ACROSS runs — a host left alive by an earlier timed-out handoff keeps
//      waiting on its prompt for the full consent timeout, so its callback can
//      fire DURING a later sequence, i.e. after this map was cleared.
//   2. WITHIN a run — two profile slots may point at the SAME exe (supported:
//      per-slot args, #357), so one sequence can have two live handoffs for one
//      path. With one slot per path the later callback would overwrite the
//      other, and its outcome would then be applied to BOTH results.
// A unique id per handoff plus the owning run id closes both.
let launchRunId = 0
let elevatedHandoffSeq = 0
const lateElevatedOutcomes = new Map<number, LateElevatedOutcome>()
// Normalized path -> the run that last set out to START it, i.e. the start a
// claim on that path rests on (#853, #873). See retireLateOutcome.
const claimRunByPath = new Map<string, number>()

function nextElevatedHandoffId(): number {
  elevatedHandoffSeq += 1
  return elevatedHandoffSeq
}

/**
 * Drop this profile's claim on an app that turned out never to have started.
 *
 * Only an UNOBSERVED claim, and only this profile's: one the poll has already
 * confirmed, or whose elevated start Windows reported as done, is a fact about
 * a live process, not a prediction that turned out wrong, and another
 * profile's is not ours to withdraw.
 *
 * A pending claim never expires by design (`adoptedCompanionOwners`), so every
 * way a launch can end without starting something has to say so, or the claim
 * outlives the attempt and attributes a later hand-started copy to this game
 * while the profiles that share it lose their close control.
 */
function withdrawUnobservedClaim(appPath: string, gameKey: string | undefined): void {
  if (!gameKey) {
    return
  }
  // Another slot may still be waiting on its own prompt for the same exe
  // (#357). Ownership is per path, so this one settling says nothing about
  // that one, and withdrawing here would throw away the claim it is about to
  // need.
  if (hasPendingElevatedHandoffForPath(appPath)) {
    return
  }
  const claimKey = normalizePathForComparison(appPath)
  const claim = adoptedCompanionOwners.get(claimKey)
  if (claim?.gameKey === gameKey && !claim.seenRunning && !claim.startConfirmed) {
    adoptedCompanionOwners.delete(claimKey)
  }
}

function recordLateElevatedOutcome(
  runId: number,
  handoffId: number,
  outcome: LateElevatedOutcome
): boolean {
  if (runId !== launchRunId) {
    return false
  }
  lateElevatedOutcomes.set(handoffId, outcome)
  return true
}

/**
 * A handoff that settled after its sequence stopped waiting started nothing:
 * record that for its own run's summary, and retire the claim it backed.
 *
 * Two different gates, because they protect two different things. The summary
 * write keeps the run-id check (#779): a later sequence's summary must never be
 * coloured by an older prompt. The claim asks which run set out to START this
 * path. It used to be the same run-id check, which was right while a later run
 * always started its own copy: an old denial must not delete the claim a newer
 * start depends on (#853). Since #873 a later launch can instead leave the
 * slot to the prompt still open, and then that prompt's denial is the only
 * thing that can ever retire the claim, which otherwise never expires.
 */
function retireLateOutcome(
  runId: number,
  handoffId: number,
  outcome: LateElevatedOutcome,
  gameKey: string | undefined
): void {
  recordLateElevatedOutcome(runId, handoffId, outcome)
  if (claimRunByPath.get(normalizePathForComparison(outcome.appPath)) === runId) {
    withdrawUnobservedClaim(outcome.appPath, gameKey)
  }
}

/**
 * Whether ANY launch sequence is currently in flight — the same condition as
 * launchProfileApps' own entry gate below. Exposed for the IPC handlers that
 * register their own cancellation controller BEFORE calling launchProfileApps
 * (#716): they must mirror this gate before registering, because
 * registerActiveLaunch overwrites per gameKey — registering while a sequence
 * for the same gameKey is mid-flight would EVICT that sequence's controller
 * from the registry, leaving its still-running loop unreachable by Close Apps
 * (the #670 bug class, via a new path).
 */
export function isAnyLaunchActive(): boolean {
  return activeLaunches.size > 0
}

/**
 * How long the post-launch settle window still runs, in ms, or 0 once it has
 * passed. The launch IPC handlers put it on every reply, so the renderer's
 * launch lock mirrors this window instead of keeping a copy of its own (#875).
 */
export function getLaunchSettleRemainingMs(now = Date.now()): number {
  return Math.max(0, getLaunchSettleUntil() - now)
}

/**
 * The refusal a launch gets while the post-launch settle window runs, or
 * undefined once it has passed. Exported for the profile-switch handler, which
 * has to ask BEFORE its kill phase: asked only inside launchProfileApps, the
 * refusal came after the outgoing profile's apps were already closed (#875).
 */
export function getLaunchSettleRefusal(now = Date.now()): string | undefined {
  const remainingMs = getLaunchSettleRemainingMs(now)
  return remainingMs > 0 ? formatLaunchSettleRefusal(remainingMs) : undefined
}

/**
 * Whether main's launch lock is held by anything: a sequence inside
 * `launchProfileApps`, a handler registered before it (#716), the settle window
 * after one (#875), or a profile switch past its close phase and not yet
 * committed (#987 criterion 3). The question for anything main starts on its
 * own (#987's watcher): starting into any of these breaks what that half
 * protects, the last one by making the row's commit refuse and leaving a half
 * switch. The user's own launches keep their own gates and refusals.
 */
export function isLaunchLockBusy(now = Date.now()): boolean {
  return (
    isAnyLaunchActive() ||
    hasOtherActiveLaunchControllers() ||
    getLaunchSettleRemainingMs(now) > 0 ||
    isProfileSwitchInFlight()
  )
}

/** The launch gate as the next Launch click would find it, for the debug snapshot (#867). */
export function describeLaunchGate(now = Date.now()) {
  return {
    sequencesRunning: Array.from(activeLaunches),
    postLaunchBlockRemainingMs: getLaunchSettleRemainingMs(now),
    // A Launch click on a game with a claim here is refused (#840), and any
    // claim makes `isLaunchLockBusy` busy.
    profileSwitchClaims: describeProfileSwitchClaims(now),
    launchRunId,
    lateElevatedOutcomes: Array.from(lateElevatedOutcomes, ([handoffId, outcome]) => ({
      handoffId,
      ...outcome
    }))
  }
}

// Mirrors the per-app wording built in `launchElevated`. Kept in step with it
// deliberately: the plural branch REPLACES those warnings rather than joining
// them, so an unconditional plural string puts the promise back the moment a
// second app needs elevation (Codex on #834).
function buildPluralElevatedWarning(count: number, tracked: boolean): string {
  return tracked
    ? `${count} apps requested administrator permission. SimLauncher will detect when they're running but cannot close them from here.`
    : `${count} apps requested administrator permission. Process tracking is off for this profile, so SimLauncher will not detect or close them.`
}

export async function launchProfileApps(
  sender: WebContents,
  gameKey: string,
  profileApps: ProfileLaunchInput[],
  options?: LaunchProfileAppsOptions
): Promise<LaunchResult> {
  // Two-part gate (#716 review finding). `activeLaunches` alone misses two
  // windows where a relaunch/switch handler has REGISTERED its controller but
  // not yet reached this function (its pre-launch scans / kill phase run
  // first, and only this function fills `activeLaunches`):
  //   (a) a plain launch-profile call landing in that window would pass an
  //       activeLaunches-only gate and self-register below — evicting the
  //       handler's controller from the registry, and
  //   (b) the two handlers' own mirror of this gate has the same blind spot,
  //       covered by the same registry check on their side.
  // `options?.controller` as the `except` keeps a handler's own pre-registered
  // controller from blocking the very launch it was registered for.
  if (activeLaunches.size > 0 || hasOtherActiveLaunchControllers(options?.controller)) {
    return { success: false, error: 'Another profile is already launching.' }
  }

  const settleRefusal = getLaunchSettleRefusal()
  if (settleRefusal) {
    return { success: false, error: settleRefusal }
  }

  activeLaunches.add(gameKey)
  // Use the caller's pre-registered controller when one is supplied — the
  // two IPC flows with async work BEFORE this call (relaunch-missing-profile,
  // switch-profile-apps) register early so a Close Apps click during that
  // pre-launch window has something to abort (#716). Every other caller falls
  // back to self-registration here, unchanged from #670.
  const launchController = options?.controller ?? registerActiveLaunch(gameKey)
  let launchedAny = false
  // Never let a previous sequence's late handoff colour this one (#779). The
  // clear drops what already landed; the run id drops what lands from here on.
  lateElevatedOutcomes.clear()
  launchRunId += 1

  // Everything from here runs under the finally — a throw anywhere below
  // (store read, tasklist scan, path checks) must still release the launch
  // guard and the abort registration, or every future launch stays blocked
  // behind the stale `activeLaunches` entry.
  try {
    const launchDelayMs = getLaunchDelayMs()
    const gamePaths = getStoredStringRecord('gamePaths')
    const gamePath = gamePaths?.[gameKey]
    // Resolved from the profile these entries came FROM, which during a profile
    // switch is not the one the store calls active: the renderer launches the
    // incoming profile's apps and saves the new activeProfileId afterwards
    // (GameRow). Reading the store here would apply the OUTGOING profile's
    // tracking setting, so switching to a fire-and-forget profile would still
    // record its apps, and switching away from one would leave the incoming
    // tracked profile with no running strip at all.
    const trackingEnabled = isProcessTrackingEnabled(
      options?.profileId
        ? resolveNamedProfile(getStoredProfiles()[gameKey], options.profileId)
        : getActiveProfileForGame(gameKey)
    )
    const { processNames } = await readRunningProcessNames()
    const normalizedEntries = profileApps.map((input) => normalizeLaunchInput(input, gameKey))
    // Entries filtered out below never reach spawn — tracked here (not just
    // console.error'd) so the caller can tell "some apps launched, one was
    // silently skipped" apart from a plain success (#639).
    const skipped: SkippedLaunchEntry[] = []
    const validApps = normalizedEntries.filter((entry) => {
      if (!isValidExePath(entry.path)) {
        // isValidExePath also checks the resolved path's existence, so a
        // well-formed .exe path that simply no longer exists fails here too —
        // attribute those as 'missing' (not 'invalid') so the reason AND the
        // log text reflect the actual problem (moved/uninstalled exe, #639)
        // rather than a malformed path.
        const trimmedPath = entry.path.trim()
        const looksLikeExePath = trimmedPath.length > 0 && /\.exe$/i.test(trimmedPath)
        const skipLogText = looksLikeExePath
          ? `Skipping missing executable: ${entry.path}`
          : `Skipping invalid path: ${entry.path}`
        console.error(skipLogText)
        writeAppErrorLog('launch', `[${gameKey}] ${skipLogText}`)
        skipped.push({
          key: entry.key,
          path: entry.path,
          reason: looksLikeExePath ? 'missing' : 'invalid'
        })
        return false
      }
      if (!fs.existsSync(entry.path.trim())) {
        console.error(`Skipping missing executable: ${entry.path}`)
        writeAppErrorLog('launch', `[${gameKey}] Skipping missing executable: ${entry.path}`)
        skipped.push({ key: entry.key, path: entry.path, reason: 'missing' })
        return false
      }
      return true
    })

    // REPORTING, not prevention (#715). Nothing has been started yet and the
    // guarded start would refuse to start anything now anyway — but the early
    // returns below would otherwise answer a Close Apps with a plain
    // success/error that contradicts it, so the cancellation is named here.
    const cancelledBeforeAnyStart = (): LaunchResult => ({
      success: false,
      cancelled: true,
      message: 'Launch cancelled: closed apps instead.',
      launchedCount: 0,
      skipped
    })
    if (launchController.signal.aborted) {
      return cancelledBeforeAnyStart()
    }

    if (validApps.length === 0) {
      return { success: false, error: 'No valid executable paths configured.', skipped }
    }

    // Verified against the PATH, not just the image name. `processNames` comes
    // from `tasklist`, which reports names with no path, so a same-named process
    // from anywhere on the system used to make this filter drop a configured app
    // that was not running at all: it never started, was counted as "already
    // running", and later got blamed on elevation when it could not be closed
    // (#674). The collider need not be related to anything the user configured;
    // on a real machine it was ambient `cmd.exe` instances.
    //
    // Costs nothing when nothing collides. `resolveRunningConfiguredPaths`
    // answers every path whose name is absent from `processNames` for free, so a
    // launch with no name collisions never reaches the enumeration.
    //
    // `unknown` still skips, which keeps #390: a process running at higher
    // integrity than SimLauncher hides its path, and starting a second copy of
    // an app that IS running is worse than the skip this is fixing.
    const runningPaths = await resolveRunningConfiguredPaths(
      processNames,
      validApps.map((entry) => entry.path)
    )
    const notRunning = validApps.filter((entry) => !runningPaths.has(entry.path))
    // An app behind an unanswered prompt is in no tasklist, so it reads as not
    // running, and starting it again raised a second consent prompt for the
    // same launch (#873). Launch, Relaunch missing and the switch all pass
    // through here. Still claimed below: the first prompt may yet start it.
    const awaitingEarlierPrompt = (entry: ProfileLaunchEntry) =>
      isLaunchAwaitingElevation(gameKey, entry.key, entry.path)
    const appsToLaunch = notRunning.filter((entry) => !awaitingEarlierPrompt(entry))
    const awaitingEntries = notRunning.filter(awaitingEarlierPrompt)
    const skippedCount = validApps.length - notRunning.length
    // The run that will START each of these, which is what backs its claim
    // below. Entries left to an earlier prompt are not recorded: that prompt's
    // own outcome is what decides their claim (see retireLateOutcome).
    appsToLaunch.forEach((entry) =>
      claimRunByPath.set(normalizePathForComparison(entry.path), launchRunId)
    )
    // The game is among those entries whenever the profile launches it, and it
    // used to be counted as one more app in the summary (#897). Identified by
    // key, the identity the renderer's skip warning resolves names by, which
    // normalizeLaunchInput assigns to a plain path matching the configured game.
    const skippedGameName = validApps.some(
      (entry) => entry.key === gameKey && runningPaths.has(entry.path)
    )
      ? getGameDisplayName(gameKey)
      : undefined

    // Every companion this launch handles belongs to this profile, and the
    // claim has to survive losing the child handle (#853). `runningProcesses`
    // can only own what we still hold a handle for, which excludes three cases
    // that all reach the same wrong end: an app that was already running (never
    // spawned), an app handed off elevated (spawned by a PowerShell host we do
    // not own, the case the "cannot close it from here" warning is about), and
    // an app whose own process replaced the one we started. Each of those left
    // one running companion unowned, and an unowned companion is claimed by
    // EVERY profile that configures it, which is what put a close control on
    // rows the user never touched.
    //
    // Attribution only: `runningProcesses` stays the authority for the strip
    // and for killing, this map only answers "whose is it". Gated on tracking
    // for the same reason the spawn recording is (#591): a profile that opted
    // out is not claiming anything.
    if (trackingEnabled) {
      validApps.forEach((entry) => {
        if (gamePath && pathsEqual(entry.path, gamePath)) return
        const claimKey = normalizePathForComparison(entry.path)
        // A launch claims what it handles even when another profile already
        // owns the same running app, and the resulting overlap is deliberate
        // (CodeRabbit on #853 argued the opposite; see the test).
        //
        // Refusing the claim looks safer and is worse for the sequence people
        // actually perform: finish one sim, close the game, leave the
        // companions up, start another. The first profile still holds the
        // handle, so the close control would stay on the row of the game that
        // is over and the game now being played would have none. The overlap
        // costs a second control on a row that also legitimately configures the
        // app; the alternative costs the control on the only row the user is
        // looking at.
        adoptedCompanionOwners.set(claimKey, {
          path: entry.path,
          gameKey,
          // Pending until the poll sees it. The app may be seconds away (the
          // launch is sequential) or minutes away (an elevated one waits on a
          // consent prompt), and the tick runs throughout.
          //
          // Except when this launch has just seen it itself: an app in
          // `runningPaths` was observed running a moment ago, and recording
          // that as still-pending would make the claim unprunable if the app
          // exits before the next successful scan (Codex on #853). A pending
          // claim never expires by design, so it must only ever mean "we have
          // not looked yet".
          seenRunning:
            runningPaths.has(entry.path) ||
            (adoptedCompanionOwners.get(claimKey)?.seenRunning ?? false),
          // The evidence that the running copy started through a consent
          // prompt outlives a re-claim of that same live app, since no new
          // handoff will restore it. The switch reads it to hedge a close
          // (#879, CodeRabbit on #1137). An app not running now is a new copy.
          ...(runningPaths.has(entry.path) && adoptedCompanionOwners.get(claimKey)?.startConfirmed
            ? { startConfirmed: true }
            : {})
        })
      })
    }

    if (appsToLaunch.length === 0) {
      // Asked again, because the path scan above awaits. A Close Apps landing
      // in it used to be reported by the loop, which a slot still behind its
      // prompt reached; that slot is filtered out now, so nothing else would
      // say this launch was cancelled (CodeRabbit on #1128).
      if (launchController.signal.aborted) {
        return cancelledBeforeAnyStart()
      }
      return {
        success: true,
        // Two different meanings of "skipped" meet here (see LaunchResult):
        // `skippedCount` is "already running", `skipped` is "missing or invalid
        // path". Saying "All" while `skipped` is non-empty contradicts the skip
        // warning the renderer concatenates onto this very string (#739) — one
        // sentence names an app that could not be found, the next claims they
        // are all running.
        message: buildNothingToLaunchMessage(
          skippedCount,
          skipped.length,
          skippedGameName,
          awaitingEntries.length
        ),
        launchedCount: 0,
        skippedCount,
        skipped
      }
    }

    const launchResults: AppLaunchResult[] = []

    for (let index = 0; index < appsToLaunch.length; index += 1) {
      // PROMPTNESS, not prevention (#715). Whichever suspension point a kill
      // lands in — the wait below, the probe inside spawnDetachedApp, or one a
      // later feature adds (#625, #626) — spawnUnlessAborted starts nothing and
      // spawnDetachedApp answers 'cancelled'. Deleting this check cannot make a
      // cancelled launch spawn something; it can only make it slower to admit
      // it, by entering spawnDetachedApp for an app it will never start and
      // paying that app's PE-subsystem probe first (Codex P2 on #828). That
      // probe has no timeout, and the process-wide launch guard is held until
      // this whole sequence returns, so every window's Launch waits on it.
      //
      // Which is why it is a check about latency, not correctness, and why the
      // features queued behind this refactor must not copy it as protection.
      // The difference is visible in the tests: remove this and one test slows
      // down and asserts an extra probe; remove the guarded start and eleven
      // fail.
      if (launchController.signal.aborted) {
        break
      }

      const launchResult = await spawnDetachedApp(
        sender,
        gameKey,
        appsToLaunch[index],
        gamePath,
        launchController.signal,
        trackingEnabled
      )
      // Nothing was started, so don't count it (and don't arm the post-launch
      // cooldown for an attempt that never happened).
      if (launchResult.status === 'cancelled') {
        break
      }
      launchedAny = true
      launchResults.push(launchResult)

      if (index < appsToLaunch.length - 1 && launchDelayMs > 0) {
        await wait(launchDelayMs, launchController.signal)
      }
    }

    const elevatedResults = launchResults.filter(
      (result): result is Extract<AppLaunchResult, { status: 'elevated' }> =>
        result.status === 'elevated'
    )
    const spawnFailedResults = launchResults.filter(
      (result): result is Extract<AppLaunchResult, { status: 'failed' }> =>
        result.status === 'failed'
    )

    // The claim above was made for everything this launch INTENDED to handle,
    // because a claim has to exist before its app does. Now that the outcomes
    // are known, take back the ones the launch did not earn: an app that failed
    // to start, and one the loop never reached because a kill aborted it. Left
    // standing, such a claim would attach this profile to a copy somebody else
    // started, and silently take the close control away from the profiles that
    // legitimately share it. Only a claim this launch made and that has never
    // been seen running is withdrawn: one the poll has already confirmed is a
    // fact about a live process, not a prediction that turned out wrong.
    if (trackingEnabled) {
      const reached = new Set(
        launchResults.map((result) => normalizePathForComparison(result.appPath))
      )
      const failed = new Set(
        spawnFailedResults.map((result) => normalizePathForComparison(result.appPath))
      )
      appsToLaunch.forEach((entry) => {
        const claimKey = normalizePathForComparison(entry.path)
        if (reached.has(claimKey) && !failed.has(claimKey)) {
          return
        }
        withdrawUnobservedClaim(entry.path, gameKey)
      })
      // And the other side of the same invariant (Codex on #853): a child that
      // emitted `spawn` was positively observed, by us, so its claim is not
      // pending. Leaving it pending made it unprunable, and an app that then
      // exited before the first successful scan left a claim that outlived it
      // and would attribute a later hand-started copy to this profile.
      //
      // Deliberately not the elevated results: a handoff whose grace window
      // expired is exactly the case where we do NOT know, and saying we looked
      // would let the prune delete a claim for an app still behind a prompt.
      launchResults.forEach((result) => {
        if (result.status !== 'launched') {
          return
        }
        const claim = adoptedCompanionOwners.get(normalizePathForComparison(result.appPath))
        if (claim?.gameKey === gameKey) {
          claim.seenRunning = true
        }
      })
    }

    // An elevated result is only trustworthy if the handoff was OBSERVED. When
    // the grace window expired first (#675) the promise said `elevated` on spec,
    // and the truth may have arrived afterwards through lateElevatedOutcomes
    // (#779). Resolve each one before it reaches the user:
    //   survived  — the app is running elevated and we cannot close it
    //   failed    — Windows refused it, or the user denied the prompt
    //   cancelled — we killed the host ourselves, so nothing started
    //   unknown   — the prompt is still unanswered; say "may have"
    const elevatedFate = (result: Extract<AppLaunchResult, { status: 'elevated' }>) => {
      if (result.confirmed) {
        return 'survived' as const
      }
      const late = lateElevatedOutcomes.get(result.handoffId)
      if (!late) {
        return 'unknown' as const
      }
      if (late.outcome === 'elevated') {
        return 'survived' as const
      }
      return late.outcome
    }

    // A denial that arrives while the loop is still running is a real failure
    // and must be reported as one, not merely subtracted from the counts
    // (Codex P2 on #779). `spawnFailedResults` only holds the synchronous spawn
    // failures, so late ones are folded in here.
    const lateFailedResults = elevatedResults.flatMap((result) => {
      const late = lateElevatedOutcomes.get(result.handoffId)
      return !result.confirmed && late?.outcome === 'failed'
        ? [
            {
              status: 'failed' as const,
              appPath: result.appPath,
              error: late.error,
              reason: late.reason
            }
          ]
        : []
    })
    const failedResults = [...spawnFailedResults, ...lateFailedResults]
    const cancelledElevatedCount = elevatedResults.filter(
      (result) => elevatedFate(result) === 'cancelled'
    ).length
    // Neither a failed nor a cancelled handoff started anything.
    const launchedCount = launchResults.length - failedResults.length - cancelledElevatedCount

    // REPORTING, not prevention (#715): the loop has already ended and the
    // guarded start decided what did and did not start. A kill (Close Apps)
    // mid-sequence aborts launchController before doing its own work (#670) —
    // report that as neither success nor failure, and stop before the
    // failure/success branches below account for apps deliberately never
    // started.
    if (launchController.signal.aborted) {
      // What became of each elevated handoff, for the sentence that follows
      // "closed apps instead" (#670 Codex P2, #779). Resolved here rather than
      // with the other fates because only a STOPPED launch can tell an
      // unanswered prompt apart from a host gone without a report: every abort
      // comes with its canceller's decision, made synchronously before this
      // sequence resumes, so a handoff still registered was spared on purpose
      // (an untracked profile's Close Apps, a slot the switch keeps) and is
      // waiting, not "may have started" (#1168).
      const fates = elevatedResults.map((result) => {
        const fate = elevatedFate(result)
        return fate === 'unknown' && isElevatedHandoffPending(result.handoffId) ? 'waiting' : fate
      })
      return {
        success: false,
        cancelled: true,
        message: buildStoppedLaunchMessage(fates),
        launchedCount,
        skippedCount,
        elevatedCount: fates.filter((fate) => fate !== 'cancelled' && fate !== 'failed').length,
        failedCount: failedResults.length,
        skipped
      }
    }

    // Same rule as the cancelled branch: a handoff we know started nothing is
    // not something to warn the user about (#779).
    const standingElevated = elevatedResults.filter((result) => {
      const fate = elevatedFate(result)
      return fate === 'survived' || fate === 'unknown'
    })
    // By entry, for the profile switch, whose toast names the apps (#879).
    const outcomes = describeLaunchOutcomes(appsToLaunch, launchResults, elevatedFate, (id) =>
      lateElevatedOutcomes.get(id)
    )

    if (failedResults.length > 0) {
      const firstFailure = failedResults[0]
      const failedAppName = path.basename(firstFailure.appPath)

      return {
        success: false,
        error:
          failedResults.length === 1
            ? `Failed to launch ${failedAppName}: ${firstFailure.error}`
            : `Failed to launch ${failedResults.length} apps. First error: ${failedAppName}: ${firstFailure.error}`,
        launchedCount,
        skippedCount,
        elevatedCount: standingElevated.length,
        failedCount: failedResults.length,
        skipped,
        outcomes
      }
    }

    const elevatedWarning =
      standingElevated.length === 1
        ? standingElevated[0].warning
        : standingElevated.length > 1
          ? buildPluralElevatedWarning(standingElevated.length, trackingEnabled)
          : undefined

    // A handoff still waiting on its prompt is in `launchedCount`, which counts
    // every handoff, and it is in the hedged warning above. It must not be in "Started N apps" beside them: the
    // smoke run read "Started 4 apps" next to a prompt nobody had answered (#897).
    const awaitingElevationCount = elevatedResults.filter(
      (result) => elevatedFate(result) === 'unknown'
    ).length

    // The mirror of skippedGameName: a game this sequence STARTED was folded
    // into "Started N apps" (#952). launchResults[i] is appsToLaunch[i], because
    // every iteration that is not cancelled pushes exactly one result. Only a
    // start we know happened is named: a game behind an unanswered prompt is
    // already in awaitingElevationCount, and a failed or cancelled one started
    // nothing.
    const gameIndex = appsToLaunch.findIndex((entry) => entry.key === gameKey)
    const gameResult = gameIndex >= 0 ? launchResults[gameIndex] : undefined
    const startedGameName =
      gameResult?.status === 'launched' ||
      (gameResult?.status === 'elevated' && elevatedFate(gameResult) === 'survived')
        ? getGameDisplayName(gameKey)
        : undefined

    return {
      success: true,
      message: buildLaunchSummaryMessage(launchedCount, skippedCount, skipped.length, {
        skippedGameName,
        startedGameName,
        awaitingElevationCount,
        // Recounted, not carried over: the user may have answered that earlier
        // prompt while this sequence ran (CodeRabbit on #1128).
        alreadyAwaitingCount: awaitingEntries.filter(awaitingEarlierPrompt).length
      }),
      warning: elevatedWarning,
      launchedCount,
      skippedCount,
      elevatedCount: standingElevated.length,
      skipped,
      outcomes
    }
  } finally {
    // Armed before the unregister below, so the push that ends the launch
    // already carries the window and no renderer sees idle in between (#987).
    if (launchedAny) {
      armLaunchSettle(gameKey, Date.now() + POST_LAUNCH_BLOCK_MS)
    }
    activeLaunches.delete(gameKey)
    unregisterActiveLaunch(gameKey, launchController)
    // A tracking toggle saved DURING this sequence was skipped by the reconcile,
    // which refuses to judge a game mid-launch because the store's active
    // profile is unreliable then (#591). Nothing else publishes when a sequence
    // ENDS: every per-app publish above runs before this unregister, and the
    // poll stops outright once the last subscriber goes, so the stale records
    // and any pending elevated handoff could otherwise outlive the toggle
    // indefinitely and still be closed by a tray Close Apps (Codex on #834).
    //
    // Only when no `profileId` was passed, which is the exact condition: the
    // caller supplies it precisely when the profile being launched is NOT the
    // persisted active one, i.e. a switch whose new `activeProfileId` the
    // renderer has not saved yet. Reconciling there would prune the incoming
    // profile's records on the authority of the outgoing one, and the switch's
    // own commit (`set-active-profile`, #843) publishes with a store that
    // agrees with itself by then. Gating on `options.controller` instead is NOT equivalent and the
    // switch regression test says so: it passes a profileId without one.
    if (!options?.profileId) {
      publishRunningApps('config').catch((err) => {
        console.error('Failed to publish running apps after a launch sequence:', err)
      })
    }
  }
}

// Exported for unit tests only — not part of the processes barrel surface.
export function getLaunchDelayMs(): number {
  const value = store.get('launchDelayMs')

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 1000
  }

  return Math.min(Math.max(Math.round(value), 0), 30000)
}

/**
 * Parse a Windows-style command-line argument string into an argv array.
 *
 * We do not delegate to the shell (`shell: true`) because that would spawn an
 * intermediate cmd.exe and break `detached` process-tree ownership — the child
 * would become a grandchild of cmd.exe rather than a direct child, preventing
 * reliable PID-based kill.
 *
 * Backslashes follow the Windows argv convention (CommandLineToArgvW): they
 * are literal unless they precede a double quote, in which case each pair
 * collapses to one backslash and an odd remainder escapes the quote. One
 * deliberate deviation: inside a quoted group whose accumulated content looks
 * like a Windows path, an odd trailing backslash whose quote is followed by
 * whitespace/end closes the group instead of producing a literal quote — so
 * `"C:\My Path\" --flag` parses the way users mean it (a path plus a flag)
 * rather than swallowing the rest of the line (#504). The path test is what
 * keeps escaped quotes in non-path arguments (e.g. `"Lap \" time"`) on the
 * strict Windows behaviour — a literal `"` cannot occur in a Windows path, so
 * the two intents never genuinely collide.
 *
 * Exported for unit tests only — not part of the processes barrel surface.
 */
export function parseCommandLineArgs(input: string): string[] {
  const args: string[] = []
  let current = ''
  let inQuotes = false

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]

    if (char === '\\') {
      let backslashCount = 0
      while (input[index + backslashCount] === '\\') {
        backslashCount += 1
      }

      if (input[index + backslashCount] !== '"') {
        current += '\\'.repeat(backslashCount)
        index += backslashCount - 1
        continue
      }

      current += '\\'.repeat(Math.floor(backslashCount / 2))

      if (backslashCount % 2 === 0) {
        // Even run: backslashes consumed, the quote toggles on the next pass.
        index += backslashCount - 1
        continue
      }

      const charAfterQuote = input[index + backslashCount + 1]
      const quoteEndsToken = charAfterQuote === undefined || /\s/.test(charAfterQuote)
      // The token itself must BE a path (optionally as a --key=value payload):
      // drive-letter or UNC prefix at the token start. Anchoring matters — a
      // sentence merely containing a path (e.g. "Saved under C:\Logs\" today")
      // must keep the strict literal-quote behaviour. Quotes are invalid
      // characters in Windows paths, so an actual path token cannot
      // legitimately want a literal quote here.
      const looksLikeWindowsPath = /^(?:[^\s"]*=)?(?:[A-Za-z]:[\\/]|\\\\)/.test(current)

      if (inQuotes && quoteEndsToken && looksLikeWindowsPath) {
        // The path-friendly deviation described above: `...\" ` closes the
        // quoted group and keeps the backslash.
        current += '\\'
        inQuotes = false
      } else {
        current += '"'
      }
      index += backslashCount // also consumes the quote
      continue
    }

    if (char === '"') {
      inQuotes = !inQuotes
      continue
    }

    if (/\s/.test(char) && !inQuotes) {
      if (current.length > 0) {
        args.push(current)
        current = ''
      }
      continue
    }

    current += char
  }

  if (current.length > 0) {
    args.push(current)
  }

  return args
}

/**
 * The argv for one launch entry. The game's arguments travel on its entry, from
 * the profile being launched (#861); a utility's are per slot in `appArgs`
 * (#357). Re-checked as a string here because the entry crossed a module
 * boundary on its way from the profile.
 */
function getLaunchEntryArgs(entry: ProfileLaunchEntry) {
  const args = entry.args !== undefined ? entry.args : getStoredStringRecord('appArgs')[entry.key]
  return typeof args === 'string' && args.trim().length > 0 ? parseCommandLineArgs(args) : []
}

function resolveAppKeyFromPath(appPath: string): string | undefined {
  const appPaths = getStoredStringRecord('appPaths')
  const appEntry = Object.entries(appPaths).find(([, value]) => pathsEqual(value, appPath))
  return appEntry?.[0]
}

// Exported for unit tests only — not part of the processes barrel surface.
export function normalizeLaunchInput(
  input: ProfileLaunchInput,
  gameKey: string
): ProfileLaunchEntry {
  if (typeof input !== 'string') {
    // Rebuilt rather than passed through, so `args` has to be carried on
    // explicitly or the game's arguments are lost here (#861).
    return {
      key: input.key,
      path: input.path,
      ...(typeof input.args === 'string' ? { args: input.args } : {})
    }
  }

  const gamePaths = getStoredStringRecord('gamePaths')
  const matchingGamePath = gamePaths?.[gameKey]
  if (typeof matchingGamePath === 'string' && pathsEqual(matchingGamePath, input)) {
    return { key: gameKey, path: input }
  }

  // Legacy callers that supply plain paths fall back to a reverse lookup against
  // `appPaths`. New callers should pass {key, path} so the lookup is unambiguous
  // when two slots share an exe (#357).
  const resolvedKey = resolveAppKeyFromPath(input)
  return { key: resolvedKey ?? input, path: input }
}

function sendLaunchError(sender: WebContents, appPath: string, error: string) {
  if (!sender.isDestroyed()) {
    sender.send('app-launch-error', { app: appPath, error })
  }
}

function sendProcessNameMismatchWarning(sender: WebContents, appPath: string, warning: string) {
  if (!sender.isDestroyed()) {
    sender.send(PROCESS_NAME_MISMATCH_WARNING_CHANNEL, { app: appPath, warning })
  }
}

function isElevatedLaunchError(err: unknown) {
  return process.platform === 'win32' && getErrorCode(err) === 'EACCES'
}

function encodePowerShellCommand(command: string) {
  return Buffer.from(command, 'utf16le').toString('base64')
}

function createElevatedLaunchCommand(appPath: string, args: string[]) {
  // -WorkingDirectory mirrors the non-elevated cwd fix (#483). Best effort:
  // Windows may not propagate it across the elevation boundary, but stating
  // the intent is harmless and covers configurations where it does.
  //
  // The arguments go in as one finished, quoted string, never as the array:
  // Start-Process joins an array with spaces and quotes nothing, so an
  // argument containing a space or a quote reached the app split (#1098).
  const argumentLine = buildWindowsArgumentLine(args)
  const payload = JSON.stringify({
    filePath: appPath,
    argumentLine,
    workingDirectory: path.dirname(appPath)
  })
  // No -ArgumentList at all without arguments: Start-Process rejects an empty one.
  const startProcessCommand =
    argumentLine.length > 0
      ? 'Start-Process -FilePath $payload.filePath -ArgumentList $payload.argumentLine -WorkingDirectory $payload.workingDirectory -Verb RunAs'
      : 'Start-Process -FilePath $payload.filePath -WorkingDirectory $payload.workingDirectory -Verb RunAs'

  return encodePowerShellCommand(
    [
      "$ErrorActionPreference = 'Stop'",
      "$payload = ConvertFrom-Json @'",
      payload,
      "'@",
      startProcessCommand
    ].join('\n')
  )
}

function launchElevated(
  appPath: string,
  args: string[] = [],
  gameKey?: string,
  signal?: AbortSignal,
  tracked = true,
  appKey?: string
) {
  return new Promise<AppLaunchResult>((resolve) => {
    // Two sentences because the second one is a promise, and it is only true
    // when we are tracking (CodeRabbit on #834). Telling a fire-and-forget
    // profile that SimLauncher "will detect when it's running" is exactly the
    // lie #591 exists to stop: it will not, deliberately, because the user
    // asked it not to.
    const elevatedWarning = tracked
      ? `${path.basename(appPath)} requested administrator permission. SimLauncher will detect when it's running but cannot close it from here.`
      : `${path.basename(appPath)} requested administrator permission. Process tracking is off for this profile, so SimLauncher will not detect or close it.`

    // Cleared by the execFile callback, i.e. once the host has exited. Until
    // then the consent prompt may still be on screen and answering it Yes
    // still starts the app.
    let handoffPending = true
    // Captured at handoff creation, not read at callback time: by the time a
    // stalled host finally answers, launchRunId may already belong to a later
    // sequence, and that is precisely the write we must drop.
    const handoffRunId = launchRunId
    const handoffId = nextElevatedHandoffId()
    /**
     * The sequence stopped waiting for this prompt and was told `elevated`,
     * unconfirmed. What the host does afterwards is recorded in
     * lateElevatedOutcomes so the summary can correct what it says (#779).
     */
    let stoppedWaiting = false
    // Set by the registry's cancel, the only thing that kills the host (#873).
    let cancelledByKill = false
    /**
     * Record the cancellation at KILL-REQUEST time, not from the execFile
     * callback. `child.kill()` only signals the PowerShell host; its callback
     * fires on process exit, which in production is asynchronous. The launch
     * loop resumes on the abort that usually comes with a kill and can build its
     * summary before the callback ever runs, and a summary built without this
     * record sees `unknown`, so it hedges that an app SimLauncher itself just
     * killed "may have started with administrator permission" (#779 Codex P2).
     * The test mock fired its callback synchronously from kill(), which hid the
     * race.
     */
    const noteHandoffCancelled = (): void => {
      if (stoppedWaiting) {
        // The sequence's own withdrawal pass has already run by now: it happens
        // when the summary is built, and `stoppedWaiting` means the promise
        // settled before this truth arrived (#853).
        retireLateOutcome(handoffRunId, handoffId, { appPath, outcome: 'cancelled' }, gameKey)
      }
    }
    /**
     * Stop holding the launch loop, and with it the global single-flight
     * guard, on this prompt. Three things end the wait and all three end it the
     * same way, so no caller has to abort and cancel in a particular order:
     *  - the grace window (#675), because an unanswered prompt must not park the
     *    chain for the full ~120s consent timeout;
     *  - an abort, because the sequence is being stopped, which is not a
     *    decision about this host (#873);
     *  - a cancel, because the host is gone and the late outcome says so.
     * The host is left alone, so a late approval still starts the app unless
     * something cancels it. resolve() is idempotent, so the eventual callback
     * cannot un-settle the promise.
     */
    const stopWaiting = (): void => {
      stoppedWaiting = true
      clearTimeout(handoffTimer)
      resolve({
        status: 'elevated',
        appPath,
        warning: elevatedWarning,
        confirmed: false,
        handoffId
      })
    }
    // Only while the host is pending: once its callback ran, the promise holds
    // the real outcome. Attached below, after the host exists.
    const onAbort = () => {
      if (handoffPending) {
        stopWaiting()
      }
    }
    const handoffTimer = setTimeout(stopWaiting, ELEVATED_HANDOFF_MAX_WAIT_MS)

    const child = execFileUnlessAborted(
      signal,
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        createElevatedLaunchCommand(appPath, args)
      ],
      { windowsHide: true },
      (error) => {
        handoffPending = false
        clearTimeout(handoffTimer)
        unregisterPendingElevatedHandoff(handoffId)
        signal?.removeEventListener('abort', onAbort)
        if (error) {
          // Our own kill. The cancel already settled the promise and recorded
          // the outcome at kill-request time, so this is the host's exit
          // catching up. A denial after an ABORT is not this: the abort only
          // stopped waiting, the prompt was still live, and the user answering
          // No to it is reported below as what it is (#873).
          if (cancelledByKill) {
            return
          }
          // Never claim a declined UAC prompt (#953 measured error.code === 1
          // for every elevated failure, decline or genuine Windows error
          // alike) and never forward getErrorMessage(error): its message
          // embeds the whole command line, including the base64
          // -EncodedCommand payload (which carries the user's own appArgs)
          // and PowerShell's CLIXML stderr (#877). One generic, redacted
          // sentence covers every elevated failure until #953 gives this a
          // real signal to branch on.
          const reason: LaunchFailureReason = 'elevation_failed'
          const sentence = buildLaunchFailureSentence(reason)
          console.error(`Error launching ${appPath} as administrator: ${getErrorMessage(error)}`)
          // The raw detail (including the error code) still goes to the
          // on-disk log only, which the user already has to open deliberately
          // ("Open logs folder"), never the message, for the same reason.
          const code = getErrorCode(error)
          writeAppErrorLog(
            'launch',
            `${gameKey ? `[${gameKey}] ` : ''}Error launching ${appPath} as administrator${code ? ` (${code})` : ''}`
          )
          if (stoppedWaiting) {
            retireLateOutcome(
              handoffRunId,
              handoffId,
              { appPath, outcome: 'failed', error: sentence, reason },
              gameKey
            )
          }
          resolve({ status: 'failed', appPath, error: sentence, reason })
          return
        }

        // Success is reported truthfully even when an abort landed mid-handoff
        // (the user accepted the prompt, or no cancel reached the host): the
        // elevated app IS running and the kill cannot close it. The sequence's
        // cancellation message names it rather than implying it was closed.
        if (stoppedWaiting) {
          recordLateElevatedOutcome(handoffRunId, handoffId, { appPath, outcome: 'elevated' })
        }
        confirmClaimedStart(appPath, gameKey)
        resolve({
          status: 'elevated',
          appPath,
          warning: elevatedWarning,
          confirmed: true,
          handoffId
        })
      }
    )

    if (!child) {
      // The launch was cancelled before the elevation host started. No consent
      // prompt was ever raised, so there is no host to kill and nothing
      // stranded on screen for the caller to explain (#809) — unlike every
      // later cancellation point in this function.
      handoffPending = false
      clearTimeout(handoffTimer)
      resolve({ status: 'cancelled', appPath })
      return
    }

    // Registered the moment the host exists, not when the grace window expires,
    // so Close Apps and a profile switch reach a prompt of any age by their own
    // rule (#873). Skipped when the callback already ran, which it can do
    // synchronously: a settled host must leave no entry behind.
    //
    // A fire-and-forget profile (#591) is registered too, and used NOT to be.
    // The old reasoning was that this registry had exactly one consumer, the
    // kill paths, so registering here would let a global Close Apps kill the
    // host of an app the user opted out of us managing. #782 gave it two more
    // consumers, the profile switch and the config import, and those want the
    // opposite: leaving a profile should cancel its pending prompt whether or
    // not its apps were going to be tracked (Codex P2 on #842). The exclusion
    // lives in `killLaunchedApps`, the only consumer that needs it, and it reads
    // the CURRENT profile rather than anything recorded here: tracking can be
    // toggled either way while a prompt sits unanswered.
    if (handoffPending) {
      registerPendingElevatedHandoff(handoffId, {
        gameKey,
        // A pending handoff has never started, so it has no image name in any
        // tasklist snapshot: this is the only handle anything downstream gets on
        // which app it belongs to (#782). The SLOT key, because two slots can
        // share an exe (#357) and because the path recorded here is a launch-time
        // snapshot the caller's current `appPaths` may no longer agree with.
        appKey,
        appPath,
        cancel: () => {
          // False when the host already exited and its callback has not run
          // yet: nothing was killed, so nothing is stranded or cancelled, and
          // the callback will report what really happened.
          cancelledByKill = child.kill()
          if (cancelledByKill) {
            stopWaiting()
            noteHandoffCancelled()
          }
          return cancelledByKill
        }
      })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Starts one profile entry and reports how it settled.
 *
 * @param trackingEnabled Whether SimLauncher manages what it starts. `false`
 * means fire-and-forget (#591): the process is never recorded, so it cannot
 * afterwards be surfaced in the running strip, counted, closed by Close Apps,
 * or auto-closed with the game. Omit it to resolve the setting from the active
 * profile in the store; pass it explicitly whenever the caller knows which
 * profile these entries came from, because mid profile-switch the store still
 * names the OUTGOING one (see `LaunchProfileAppsOptions.profileId`).
 */
export async function spawnDetachedApp(
  sender: WebContents,
  gameKey: string,
  entry: ProfileLaunchEntry,
  gamePath?: string,
  signal?: AbortSignal,
  trackingEnabled?: boolean
): Promise<AppLaunchResult> {
  const { path: appPath, key: appKey } = entry
  // Console-subsystem exes must NOT get DETACHED_PROCESS: without a console
  // they can exit before doing anything (powershell.exe exits 0 without
  // executing, #486). Spawned non-detached they allocate their own console,
  // and children outlive the parent on Windows either way. GUI apps keep the
  // long-standing detached behavior.
  //
  // A kill (Close Apps) can land while this PE-subsystem probe is in flight —
  // and while anything else the launch sequence awaits before reaching here is
  // in flight. None of those windows needs its own check: spawnUnlessAborted
  // re-reads the signal in the same synchronous block as spawn() (#715).
  const consoleApp = await isConsoleExecutable(appPath)
  // Resolved once per app rather than at each use below, so one launch cannot
  // end up half-tracked if the user flips the toggle while its handlers are
  // still pending.
  //
  // The caller passes it whenever the profile being launched is not the
  // persisted active one; the fallback covers direct use of this function.
  const isTracked = trackingEnabled ?? isProcessTrackingEnabled(getActiveProfileForGame(gameKey))
  // Resolved once, before the try: the normal spawn and both elevated
  // fallbacks (the 'error' handler and the catch) must pass the same argv.
  const args = getLaunchEntryArgs(entry)
  // What was running just before the game starts, so the running poll can tell
  // the stub's child from a secondary that was already up (#978). Read here and
  // fresh, not reused from the sequence's opening read: utilities launched
  // before the game (`gamePosition: 'last'`) would otherwise look new. A failed
  // read gives no baseline rather than an empty one, which would make every
  // running secondary look new (Codex P2 on #984). Game entries only.
  let namesRunningAtLaunch: ReadonlySet<string> | undefined
  if (isTracked && !!gamePath && pathsEqual(appPath, gamePath)) {
    invalidateProcessNameCache()
    const baseline = await readRunningProcessNames()
    namesRunningAtLaunch = baseline.succeeded ? baseline.processNames : undefined
  }

  return new Promise<AppLaunchResult>((resolve) => {
    let settled = false
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined
    const launchStartedAt = Date.now()

    const resolveOnce = (result: AppLaunchResult) => {
      if (!settled) {
        settled = true
        if (fallbackTimer) {
          clearTimeout(fallbackTimer)
        }
        resolve(result)
      }
    }

    try {
      // Always start an app in its own folder, the way Explorer/Steam do.
      // Apps that resolve assets relative to their CWD (e.g. iOverlay's WIC
      // sprite loads) break — and can leak memory until OOM — when they
      // inherit SimLauncher's CWD instead (#483).
      const child = spawnUnlessAborted(signal, appPath, args, {
        cwd: path.dirname(appPath),
        detached: !consoleApp,
        stdio: 'ignore'
      })
      if (!child) {
        // The launch was cancelled before this app started. Nothing to
        // register, nothing to unwind, nothing running for the kill to miss.
        resolveOnce({ status: 'cancelled', appPath })
        return
      }
      const runningKey = normalizePathForComparison(appPath)
      // Fire-and-forget when this game's profile has tracking off (#591): the
      // app is never recorded, so it cannot be surfaced, counted, killed or
      // auto-closed later. Not recorded rather than filtered on the way out,
      // deliberately. A display filter was tried and reverted for two reasons
      // a filter cannot avoid: `launchedExeNames` is a global basename dedup
      // set built from the UNFILTERED list, so an untracked profile launching
      // a shared exe (SimHub is the normal case for multi-sim users) would
      // suppress a tracked profile's own copy of it and surface the companion
      // nowhere; and profile switch derives `isRunning` from the same list,
      // so hiding the apps silently skipped its stop/start pipeline while
      // reporting success.
      //
      // Not managing them afterwards is the feature, not a gap: the user asked
      // SimLauncher to be a launcher and nothing else.
      if (isTracked) {
        runningProcesses.set(runningKey, {
          process: child,
          path: appPath,
          name: path.basename(appPath),
          gameKey,
          isGame: !!gamePath && pathsEqual(appPath, gamePath)
        })
      }

      child.once('spawn', () => {
        child.unref()
        invalidateProcessNameCache()
        publishRunningApps('launch').catch((err) => {
          console.error('Failed to publish running apps after launch:', err)
        })
        resolveOnce({ status: 'launched', appPath })
      })

      child.once('error', async (err) => {
        const processEntry = runningProcesses.get(runningKey)
        if (processEntry?.process === child) {
          runningProcesses.delete(runningKey)
        }
        if (fallbackTimer) {
          clearTimeout(fallbackTimer)
        }
        const message = getErrorMessage(err)
        console.error(`Error launching ${appPath}: ${message}`)

        if (settled) {
          // The sequence already answered with success (#877 constraint): this
          // is the LATE case, reported through the separate app-launch-error
          // channel. Notify.tsx already prefixes "<app> failed to launch:", so
          // the sentence must read on its own with no app name and no raw
          // detail, the raw message still goes to the log, same as below.
          writeAppErrorLog('launch', `[${gameKey}] Error launching ${appPath}: ${message}`)
          sendLaunchError(sender, appPath, buildLaunchFailureSentence(classifyLaunchFailure(err)))
          return
        }

        // A UAC elevation request is a handoff, not a failure — don't write a
        // failure entry for it; launchElevated logs its own genuine failures.
        if (isElevatedLaunchError(err)) {
          // A kill (Close Apps) can land between spawn() and this error event,
          // in which case launchElevated starts nothing and reports the attempt
          // as cancelled — its own start is guarded (#715). Nothing is running
          // here either way: this spawn failed.
          resolveOnce(await launchElevated(appPath, args, gameKey, signal, isTracked, appKey))
          return
        }

        writeAppErrorLog('launch', `[${gameKey}] Error launching ${appPath}: ${message}`)
        const reason = classifyLaunchFailure(err)
        resolveOnce({
          status: 'failed',
          appPath,
          error: buildLaunchFailureSentence(reason),
          reason
        })
      })

      child.once('exit', () => {
        const processEntry = runningProcesses.get(runningKey)
        // Derived the same way as at record time rather than read back off the
        // entry, because the entry is not guaranteed to still be there: the
        // untracked reconcile prunes it (#591), and `?? false` then claimed the
        // game exe was a companion and toasted about it (Codex on #834).
        // Whether this path IS the game does not depend on whether we recorded
        // it, so it should not be stored in something prunable.
        const wasGame = !!gamePath && pathsEqual(appPath, gamePath)
        // Only drop the entry if it is still ours. Two slots can share a
        // canonical key (#357), and a late exit event for an already-killed
        // child must not wipe an entry that a subsequent spawn has just
        // installed (profile-switch path is the realistic trigger).
        if (processEntry?.process === child) {
          runningProcesses.delete(runningKey)
        }
        const exitedDuringPostLaunchWindow = Date.now() - launchStartedAt <= POST_LAUNCH_BLOCK_MS
        const wasClosedBySimLauncher = consumeProcessNameMismatchWarningSuppression(appPath)

        // The whole warning is about tracking having been lost, so it has
        // nothing to say to a profile that asked not to be tracked (#591). It
        // would also be the one thing still lighting that game's card, which is
        // exactly what fire-and-forget promises not to do.
        //
        // Both the launch-time decision AND the current one, because they can
        // disagree: this fires up to POST_LAUNCH_BLOCK_MS after the launch, so
        // a toggle inside that window leaves `isTracked` stale (Codex on #834).
        // The stored warning would be pruned by the reconcile on the next
        // publish, but the toast is already on the user's screen and there is
        // no retracting it. Re-read rather than replace: the message is only
        // ever true if the app was tracked when it started as well.
        //
        // Residual, accepted: mid profile-switch the store still names the
        // OUTGOING profile, so switching from an untracked profile to a tracked
        // one can swallow a legitimate warning for a few milliseconds. A missed
        // warning costs the user nothing permanent; a wrong one is a toast they
        // cannot dismiss the cause of.
        const stillTracked = isTracked && isProcessTrackingEnabled(getActiveProfileForGame(gameKey))

        if (stillTracked && exitedDuringPostLaunchWindow && !wasClosedBySimLauncher) {
          const warning = `${path.basename(appPath)} exited shortly after launch. It likely spawned a child process under a different name. SimLauncher can no longer detect when you close it. To restore tracking, find the child process name in Task Manager and add it under "Secondary executables to watch" in the profile editor. Right-click the icon to dismiss this warning.`

          processNameMismatchWarnings.set(normalizePathForComparison(appPath), {
            path: appPath,
            name: path.basename(appPath),
            gameKey,
            isGame: wasGame,
            warning,
            namesRunningAtLaunch: wasGame ? namesRunningAtLaunch : undefined
          })
          // Suppress the toast notification for the game exe itself: fast-exit
          // is the normal pattern for launcher stubs (Steam, EA App, etc.) and
          // the warning icon in the game card is sufficient feedback. The toast
          // is only useful for companion utilities where the user may not
          // immediately notice the card state change.
          if (!wasGame) {
            sendProcessNameMismatchWarning(sender, appPath, warning)
          }
        }
        invalidateProcessNameCache()
        publishRunningApps('exit').catch((err) => {
          console.error('Failed to publish running apps after exit:', err)
        })
      })

      // The 'spawn' event normally fires promptly (next tick) on success, but
      // some launchers (e.g. Ubisoft Connect wrapper) can delay it. The 500 ms
      // fallback ensures the caller is unblocked even if the event never fires
      // (e.g. the child is already gone by the time Node processes the queue).
      fallbackTimer = setTimeout(() => resolveOnce({ status: 'launched', appPath }), 500)
    } catch (err) {
      const message = getErrorMessage(err)
      console.error(`Error launching ${appPath}: ${message}`)

      // Same handoff-vs-failure distinction as the 'error' handler above.
      if (isElevatedLaunchError(err)) {
        launchElevated(appPath, args, gameKey, signal, isTracked, appKey).then(resolveOnce)
        return
      }

      // Measured on Electron 44.5.1 (ELECTRON_RUN_AS_NODE, no window): a text
      // file renamed to .exe and a deny-execute ACL both throw synchronously
      // out of spawn() rather than emitting an 'error' event, landing here
      // (`spawn UNKNOWN` and `spawn EPERM` respectively), this is the path
      // the 1.2.3 smoke run's "Failed to launch Broken.exe: spawn UNKNOWN"
      // came through (#877).
      writeAppErrorLog('launch', `[${gameKey}] Error launching ${appPath}: ${message}`)
      const reason = classifyLaunchFailure(err)
      resolveOnce({ status: 'failed', appPath, error: buildLaunchFailureSentence(reason), reason })
    }
  })
}
