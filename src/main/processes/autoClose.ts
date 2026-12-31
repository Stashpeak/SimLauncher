import { performance } from 'perf_hooks'

import { writeAppErrorLog } from '../errorLog'
import { getActiveProfileForGame, getStoredProfiles, isProcessTrackingEnabled } from '../profiles'
import { getStoredStringRecord } from '../store'
import { isValidExePath } from '../utils'
import { AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS } from '../../shared/domain/autoCloseTiming'

import {
  AUTO_CLOSE_TRACKS,
  gameTrack,
  launcherTrack,
  type ArmedSnapshot,
  type AutoCloseTrack
} from './autoCloseTracks'
import { watchCloses } from './closeAppsSignal'
import { hasContestedExeName } from './gameIdentity'
import { registerProcessScanObserver, type ProcessScanObserver } from './running'
import { getLaunchGeneration, isLaunchActiveForGame, type GameSessionEvidence } from './state'
import { invalidateProcessNameCache, readRunningProcessNames } from './tasklist'
import type { RunningProcessNamesResult } from './tasklist'

// The two timings live in shared/domain so the profile editor can state them
// (#945); re-exported so importers of this module do not change.
export { AUTO_CLOSE_GRACE_MS, MIN_SESSION_MS }

// Everything below runs once per track (#987, `autoCloseTracks.ts`): the
// launcher's session, whose end closes every app, and the game's own process,
// whose end closes the apps that wait for the game.
//
// A game only becomes a close candidate by leaving a track's `evidence`, so the
// first observation after startup (or after the observer is re-registered) can
// never look like an exit. The evidence lives in state.ts so that registering a
// launch can clear it synchronously; see the comment there.

/**
 * Whether auto-close may act on this game right now. Re-checked immediately
 * before the kill as well, because the whole point of the grace window is that
 * time passes, and the user can change any of this inside it.
 */
function isAutoCloseArmed(gameKey: string): boolean {
  const profile = getActiveProfileForGame(gameKey)

  // The only profile boolean that is opt-in, so `=== true`: absent
  // configuration must never authorise closing a user's apps.
  if (profile?.closeAppsOnGameExit !== true) {
    return false
  }

  // Tracking off means SimLauncher deliberately does not follow this game's
  // process (#591), so there is no exit to detect and arming would be a lie.
  if (!isProcessTrackingEnabled(profile)) {
    return false
  }

  const gamePath = getStoredStringRecord('gamePaths')[gameKey]
  if (!isValidExePath(gamePath)) {
    return false
  }

  // NOTE: there is deliberately no launcher-stub check here any more. It used
  // to refuse whenever `processNameMismatchWarnings` held this game path, but
  // that warning is written in exactly one place, spawn.ts' child exit handler,
  // so it only ever exists for a game SimLauncher launched itself. A stub
  // started from Steam never produced one, and its brief appearance read as a
  // whole session (Codex on #826). MIN_SESSION_MS covers both cases with one
  // rule that needs no evidence about who started the game.

  // Watching is by process name, so if another configured game is a different
  // copy of the same exe, one process satisfies both profiles at once: both
  // record exit evidence, its exit arms two timers, and the companions of a
  // profile the user never played get closed (Codex on #826). This is the #674
  // collision class, and `getExternallyAdoptableGameKeys` already refuses to
  // adopt on the same ambiguity, so refusing here keeps the two consistent.
  if (hasContestedExeName(gameKey)) {
    return false
  }

  return true
}

/**
 * What this game's session watches: every name it has watched so far plus
 * whatever is configured now (#874, decision 8).
 *
 * The configuration alone is not enough, because it can change while the game
 * runs. Repointing the game path, removing a secondary, or switching to a
 * profile with other secondaries used to swap the watched set for one the game
 * is not running under, and the evidence gathered for the old set then armed a
 * close against the new one: the companions closed while the game played on
 * (measured on 1.3.0). A name the session watched stays watched until the
 * session ends, and a name added mid-session counts at once.
 *
 * Compared by value on every scan rather than hooked to saves, so every way the
 * configuration can change is covered, and a save that changes nothing changes
 * nothing here either. Contention (`hasContestedExeName`) is still judged on
 * the configured names: that is about what the user has set up now.
 */
function getWatchedExeNames(
  track: AutoCloseTrack,
  gameKey: string,
  sessionNames?: Iterable<string>
): Set<string> {
  return new Set([...(sessionNames ?? []), ...track.getExeNames(gameKey)])
}

/**
 * The names this game's session has watched: from its evidence while it runs,
 * and from the pending close once it has ended, since arming consumes the
 * evidence. Without the second, a game that comes back inside the window under
 * a name only the session knew (a path repointed mid-session) would not cancel
 * the close the way one under its configured name does.
 *
 * A pending close lends its names only while it still belongs to the session
 * it was armed for. A launch that registers and ends between two scans leaves
 * the timer in place, doomed by the generation check, and its old names must
 * not seed the new session (CodeRabbit on #1133).
 */
function getSessionExeNames(
  track: AutoCloseTrack,
  gameKey: string
): ReadonlySet<string> | undefined {
  const evidence = track.evidence.get(gameKey)
  if (evidence) {
    return evidence.exeNames
  }
  const pending = track.pending.get(gameKey)
  return pending && isSameArming(gameKey, pending.armed) ? pending.armed.exeNames : undefined
}

/** What the close will act on, or undefined when the track has nothing to close. */
function captureArming(
  track: AutoCloseTrack,
  gameKey: string,
  evidence: GameSessionEvidence
): ArmedSnapshot | undefined {
  const close = track.planClose(gameKey)
  return (
    close && {
      profileId: getActiveProfileId(gameKey),
      exeNames: evidence.exeNames,
      launchGeneration: getLaunchGeneration(gameKey),
      seenRunningSince: evidence.since,
      close
    }
  )
}

/**
 * The active profile's id, or undefined for a legacy flat profile entry, which
 * has only one profile and therefore nothing to switch between.
 *
 * Watched exe names alone cannot stand in for this (Codex on #826): two
 * profiles for the same game necessarily share the game exe, so switching
 * between them is invisible to a name comparison. The profile switch starts the
 * incoming profile's companions, and `killLaunchedApps` resolves its targets
 * from whichever profile is active when it runs, so a stale timer would close
 * apps that belong to a session the user just started.
 */
function getActiveProfileId(gameKey: string): string | undefined {
  const id = getActiveProfileForGame(gameKey)?.id
  return typeof id === 'string' ? id : undefined
}

/**
 * Whether the window still belongs to the session it was armed for: no launch
 * since, and the same profile active. Either one starts a new session, whose
 * companions are not this close's to take.
 *
 * The watched names are deliberately not compared any more. A path or
 * secondary changed inside the window does not undo the exit that armed it;
 * the final read checks the new names for presence instead, so a game that is
 * running under one of them still stops the close (#874, decision 8).
 */
function isSameArming(gameKey: string, armed: ArmedSnapshot): boolean {
  return (
    // Counts every launch since arming, including one that registered AND
    // unregistered inside our own tasklist read, which no "is a launch active"
    // sample can see (CodeRabbit on #826).
    getLaunchGeneration(gameKey) === armed.launchGeneration &&
    getActiveProfileId(gameKey) === armed.profileId
  )
}

// The session is over only when EVERY watched process is gone. Any survivor
// means the game is still up under one of its names, which is exactly the
// launcher-stub case this set exists for.
function isAnyRunning(exeNames: ReadonlySet<string>, processNames: Set<string>): boolean {
  return [...exeNames].some((exeName) => processNames.has(exeName))
}

function cancelPendingAutoClose(track: AutoCloseTrack, gameKey: string): void {
  const pending = track.pending.get(gameKey)
  if (pending) {
    clearTimeout(pending.timer)
    track.pending.delete(gameKey)
  }
}

/**
 * The final check, deliberately adjacent to the destructive action rather than
 * inherited from the scan that armed it. Fifteen seconds is long enough for the
 * world to have changed, and the cached read is up to 500ms stale on top, so
 * the cache is dropped and one fresh read is taken here.
 */
async function runAutoClose(
  track: AutoCloseTrack,
  gameKey: string,
  armed: ArmedSnapshot
): Promise<void> {
  track.pending.delete(gameKey)

  // An early-out, NOT a correctness guard: the identical check runs after the
  // read, which is the one that decides. This exists so a timer that is already
  // moot does not drop everyone else's process-name cache on its way to
  // deciding nothing, since `invalidateProcessNameCache` is shared state.
  if (!isAutoCloseArmed(gameKey) || !isSameArming(gameKey, armed)) {
    return
  }

  const hasOtherClose = watchCloses(gameKey)
  invalidateProcessNameCache()
  const { processNames, succeeded } = await readRunningProcessNames()
  const isCovered = track.yieldsToOtherCloses && hasOtherClose()
  // After the read, so a name configured while it was in flight is looked for
  // too, and with any evidence a scan recorded during it, whose names a
  // restore below would otherwise overwrite (CodeRabbit on #1133). Also what
  // the evidence is restored with, so a session that turns out not to be over
  // keeps every name it watched.
  const exeNames = getWatchedExeNames(track, gameKey, [
    ...armed.exeNames,
    ...(track.evidence.get(gameKey)?.exeNames ?? [])
  ])
  const evidence: GameSessionEvidence = { since: armed.seenRunningSince, exeNames }

  // "We could not look" is not "it is gone". Skip this close rather than act on
  // a read that told us nothing.
  //
  // Putting the evidence back is what makes that a skip rather than a permanent
  // opt-out (CodeRabbit on #826): arming consumed the evidence entry, so
  // without this the next scan, which still finds the game absent, gets `false`
  // from the delete and never arms again. One transient tasklist failure at the
  // wrong moment would disable auto-close for the rest of the session.
  if (!succeeded) {
    // ...but only if nothing superseded this session while we were looking. A
    // launch registered during the read cleared the marker on purpose, and
    // putting it back would resurrect the previous session's evidence for a
    // later scan to arm on (CodeRabbit on #826). Nor when another close has
    // taken these apps down meanwhile: there is nothing left to retry
    // (CodeRabbit on #1198).
    if (isSameArming(gameKey, armed) && !isCovered) {
      track.evidence.set(gameKey, evidence)
    }
    return
  }

  // Any one of them still up means the session is not over: a relaunch, or a
  // restart we never saw stop in a scan. Not an exit.
  //
  // The evidence goes back only if nothing superseded the session during the
  // read, for the same reason as the failed read above: a launch registered in
  // it cleared the marker on purpose, and restoring it would hand the new
  // launch the old session's clock, so MIN_SESSION_MS would already be met.
  if (isAnyRunning(exeNames, processNames)) {
    if (isSameArming(gameKey, armed)) {
      track.evidence.set(gameKey, evidence)
    }
    return
  }

  // Eligibility is re-read here too, not just before the await. The presence
  // check above is deliberately adjacent to the kill; leaving the permission
  // check on the far side of an I/O boundary would be the same mistake in the
  // other half, and a profile edited mid-read would kill against a process set
  // we no longer target (CodeRabbit on #826).
  if (!isAutoCloseArmed(gameKey) || !isSameArming(gameKey, armed)) {
    return
  }

  // No "is a launch active" check here on purpose. It used to sit at this
  // point, and it was strictly weaker than the generation comparison above: a
  // timer can never be armed while a launch is active, because the observer
  // returns before arming, so any launch running now must have registered after
  // arming and has already moved the generation. Keeping both would leave a
  // line that cannot decide anything.

  if (isCovered) {
    return
  }

  // This close takes the whole profile down, so what a yielding track still had
  // to do is done: a retry it armed after a failed read of its own would only
  // reach apps the user has opened since (CodeRabbit on #1198).
  if (!track.yieldsToOtherCloses) {
    AUTO_CLOSE_TRACKS.filter((other) => other.yieldsToOtherCloses).forEach((other) => {
      cancelPendingAutoClose(other, gameKey)
      other.evidence.delete(gameKey)
    })
  }

  // Failures propagate to the scheduler's catch, which is the single place
  // auto-close reports a problem. Handling it twice would log it twice.
  await armed.close.run()
}

/** One track's half of the observation: whether its session goes on, or has ended. */
function observeSession(track: AutoCloseTrack, gameKey: string, processNames: Set<string>): void {
  const seen = track.evidence.get(gameKey)
  const sessionNames = getSessionExeNames(track, gameKey)
  // Nothing followed so far and nothing to follow for this profile.
  if (sessionNames === undefined && !track.applies(gameKey)) {
    return
  }
  const exeNames = getWatchedExeNames(track, gameKey, sessionNames)
  if (exeNames.size === 0) {
    return
  }

  if (isAnyRunning(exeNames, processNames)) {
    // First read of a streak starts its clock; later ones leave it alone, so
    // the value is how long the game has been up rather than how long ago the
    // last scan was. The names are refreshed on every read, which is how a
    // name configured mid-session joins the session.
    track.evidence.set(gameKey, { since: seen?.since ?? performance.now(), exeNames })
    cancelPendingAutoClose(track, gameKey)
    return
  }

  // Absent, and we saw it running. `delete` returning true IS the "arm once"
  // guarantee: it consumes the evidence, so the next scan, which still finds
  // the game gone, gets false and does not push the window out again. A
  // separate `!track.pending.has(...)` check would look like the guard
  // doing that work and never once decide anything.
  if (seen !== undefined) {
    track.evidence.delete(gameKey)

    // Seen, but never for long enough to have been a session: a launcher stub
    // that flickered through a scan or two and handed off to its child. The
    // streak is consumed either way, so this cannot arm later on the strength
    // of it.
    if (performance.now() - seen.since < MIN_SESSION_MS) {
      return
    }

    // `exeNames`, not `seen.exeNames`: a name configured since the last read
    // was just checked for and found absent too, so it is part of what ended.
    const armed = captureArming(track, gameKey, { since: seen.since, exeNames })
    if (armed === undefined) {
      return
    }
    track.pending.set(gameKey, {
      armed,
      deadline: performance.now() + AUTO_CLOSE_GRACE_MS,
      timer: setTimeout(() => {
        // Caught here rather than left to `void`: a rejection from the read
        // or the kill would otherwise surface as an unhandled rejection with
        // no indication which game it came from.
        runAutoClose(track, gameKey, armed).catch((err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err)
          console.error(`Auto-close failed for ${gameKey}:`, err)
          writeAppErrorLog('autoClose', `[${gameKey}] Auto-close failed: ${detail}`)
        })
      }, AUTO_CLOSE_GRACE_MS)
    })
  }
}

/**
 * Observe one raw tasklist result and arm, cancel, or leave alone.
 *
 * A failed read returns immediately: `processNames` is empty on failure, so
 * treating it as observation would read one failed read as every game exiting
 * at once.
 */
export const observeProcessScan: ProcessScanObserver = ({
  processNames,
  succeeded
}: RunningProcessNamesResult): void => {
  if (!succeeded) {
    return
  }

  const profiles = getStoredProfiles()

  Object.keys(profiles).forEach((gameKey) => {
    if (!isAutoCloseArmed(gameKey)) {
      // Disarming mid-window cancels the close rather than letting a timer the
      // user just turned off go off anyway.
      AUTO_CLOSE_TRACKS.forEach((track) => {
        cancelPendingAutoClose(track, gameKey)
        track.evidence.delete(gameKey)
      })
      return
    }

    // A launch for this game supersedes any pending close: the user has asked
    // for a new session, and the run-up to it looks exactly like an exit,
    // because with `gamePosition: 'last'` the game starts after its utilities
    // and `launchDelayMs` allows up to 30s between entries (Codex on #826).
    //
    // An early cancel, NOT a correctness guard, and the distinction is worth
    // keeping straight because this branch used to be both.
    //
    // Superseding a session is handled entirely by `registerActiveLaunch`: it
    // clears the seen-marker so nothing can arm, and bumps the generation so an
    // already-armed timer refuses to act. Neither can be missed. This branch
    // cannot carry that weight anyway, since `publishRunningApps('launch')` is
    // fire-and-forget and a companion-only sequence can finish before its
    // tasklist read resolves, so no scan need ever observe an active launch
    // (Codex on #826).
    //
    // What it still buys: a timer that is already doomed does not get to spend
    // a `tasklist` spawn and drop everyone else's process-name cache on its way
    // to deciding nothing.
    if (isLaunchActiveForGame(gameKey)) {
      AUTO_CLOSE_TRACKS.forEach((track) => cancelPendingAutoClose(track, gameKey))
      return
    }

    AUTO_CLOSE_TRACKS.forEach((track) => observeSession(track, gameKey, processNames))
  })
}

/** One track's session and pending close, for the debug snapshot. */
function describeTrack(track: AutoCloseTrack, gameKey: string, now: number) {
  const pending = track.pending.get(gameKey)
  const seen = track.evidence.get(gameKey)
  const sessionNames = getSessionExeNames(track, gameKey)
  return {
    // What the observer looks for, the session's names included (#874). Empty
    // when this track has nothing to do for the profile.
    watchedExeNames:
      sessionNames !== undefined || track.applies(gameKey)
        ? Array.from(getWatchedExeNames(track, gameKey, sessionNames))
        : [],
    seenRunningForMs: seen === undefined ? undefined : now - seen.since,
    pendingClose: pending && {
      firesInMs: Math.max(0, pending.deadline - now),
      armedProfileId: pending.armed.profileId,
      armedExeNames: Array.from(pending.armed.exeNames),
      armedLaunchGeneration: pending.armed.launchGeneration,
      // The configured apps the close will look for, resolved when it armed
      // (#827).
      armedCloseTargets: pending.armed.close.targets,
      // False means the timer will fire and then do nothing (`isSameArming`).
      stillSameArming: isSameArming(gameKey, pending.armed)
    }
  }
}

/**
 * Auto-close's decision inputs per configured game, for the debug snapshot
 * (#867). Read-only: it evaluates the same predicates the observer does but
 * arms, cancels and consumes nothing.
 *
 * The launcher track's fields stay where they were before there were two, so a
 * snapshot reads the same as one from an older version.
 */
export function describeAutoClose(now = performance.now()) {
  const gameKeys = new Set([
    ...Object.keys(getStoredProfiles()),
    ...Object.keys(getStoredStringRecord('gamePaths'))
  ])

  return Array.from(gameKeys, (gameKey) => ({
    gameKey,
    armed: isAutoCloseArmed(gameKey),
    contestedExeName: hasContestedExeName(gameKey),
    ...describeTrack(launcherTrack, gameKey, now),
    gameTrack: describeTrack(gameTrack, gameKey, now)
  }))
}

/**
 * Subscribe auto-close to the process scan. Inert until some profile opts in,
 * so registering it costs a Set lookup per scan and nothing else.
 *
 * Call AFTER the profile migration has run: every decision here reads the
 * stored profile shape, and observing a half-migrated one would answer against
 * data that is about to change.
 */
export function initAutoClose(): void {
  registerProcessScanObserver(observeProcessScan)
}
