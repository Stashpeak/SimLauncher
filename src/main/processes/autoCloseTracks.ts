import { writeAppErrorLog } from '../errorLog'
import {
  buildActiveProfileLaunchEntries,
  getActiveProfileForGame,
  hasGameRunningUtilities
} from '../profiles'
import { isValidExePath, normalizePathForComparison } from '../utils'

import { getArmedGameExeNames, getGameOwnProcessNames } from './gameIdentity'
import { getProfileCompanionTargets, killLaunchedApps, killProfileApps } from './kill'
import { gameProcessSeenRunning, gamesSeenRunning, type GameSessionEvidence } from './state'
import type { ProfileLaunchEntry } from './types'

/**
 * What the two groups of a profile's apps end on (#987).
 *
 * The launcher track is the auto-close there was before the groups: it follows
 * the game path and the secondaries together, so with Content Manager in front
 * of `acs.exe` it ends when both are gone, and closes everything. The game track
 * follows the game's own process alone and closes only the apps that wait for
 * the game, so they end with every race while the rest runs on.
 *
 * `autoClose.ts` runs both with the same rules. Here is only where they differ.
 */
export interface AutoCloseTrack {
  /** What the session has shown so far, in `state.ts` so a launch can clear it. */
  evidence: Map<string, GameSessionEvidence>
  pending: Map<string, PendingAutoClose>
  /**
   * Whether this track has anything to do for the game. It decides only whether
   * a session begins to be followed. One already under way is followed to its
   * end, or an edit in the middle of a race would look like the end of it.
   */
  applies(gameKey: string): boolean
  /** The process names to follow, as configured now. */
  getExeNames(gameKey: string): ReadonlySet<string>
  /** What to close, resolved now; undefined when there is nothing to close. */
  planClose(gameKey: string): PlannedClose | undefined
  /**
   * Whether any other close of this game takes these apps down as well. This one
   * then does nothing: it would race the other for the same processes, or come
   * after it and end an app the user has opened again.
   */
  yieldsToOtherCloses: boolean
}

/** A close resolved when the session ended, to run when the grace is over. */
interface PlannedClose {
  /** The configured apps it is aimed at, for the debug snapshot. */
  targets: string[]
  run(): Promise<unknown>
}

/**
 * What was true when the window was armed, so the eventual kill can prove it is
 * still acting on that same intent rather than on whatever is configured 15
 * seconds later.
 */
export interface ArmedSnapshot {
  profileId: string | undefined
  // The names the session watched up to its end. The final check adds what is
  // configured by then, the same union the observer uses.
  exeNames: ReadonlySet<string>
  launchGeneration: number
  // Carried so the failed-read path can put the streak back exactly as it was,
  // rather than restarting the clock and demanding another MIN_SESSION_MS.
  seenRunningSince: number
  // What the close acts on, resolved now rather than when the timer fires: the
  // companions of the session that ended, not of the profile as edited inside
  // the window. Enabling an app in the window does not get it closed, and
  // disabling one does not spare it (#827, decision 8).
  close: PlannedClose
}

/**
 * The arming and its deadline (on the performance.now() clock) ride along with
 * the timer only so the debug snapshot can show them (#867); the timer's own
 * closure is what acts.
 */
export interface PendingAutoClose {
  timer: ReturnType<typeof setTimeout>
  armed: ArmedSnapshot
  deadline: number
}

export const launcherTrack: AutoCloseTrack = {
  evidence: gamesSeenRunning,
  pending: new Map(),
  applies: () => true,
  getExeNames: getArmedGameExeNames,
  planClose: (gameKey) => {
    const companionTargets = getProfileCompanionTargets(gameKey)
    return {
      // Only those found running are closed, along with what SimLauncher
      // launched for this game, which is read when the timer fires.
      targets: Array.from(companionTargets.values(), (target) =>
        target.scope === 'name' ? target.processName : target.appPath
      ),
      run: () => killLaunchedApps(gameKey, { companionTargets, automatic: true })
    }
  },
  yieldsToOtherCloses: false
}

export const gameTrack: AutoCloseTrack = {
  evidence: gameProcessSeenRunning,
  pending: new Map(),
  // With no launcher in front of the game both tracks would watch the same
  // processes, and the launcher track already closes everything when they end.
  applies: (gameKey) => {
    const profile = getActiveProfileForGame(gameKey)
    if (!profile || !hasGameRunningUtilities(profile)) {
      return false
    }
    const ownNames = getGameOwnProcessNames(gameKey, profile)
    const launcherNames = getArmedGameExeNames(gameKey)
    return (
      ownNames.size !== launcherNames.size ||
      Array.from(ownNames).some((exeName) => !launcherNames.has(exeName))
    )
  },
  getExeNames: (gameKey) => getGameOwnProcessNames(gameKey, getActiveProfileForGame(gameKey)),
  planClose: (gameKey) => {
    const entries = getGameRunningEntriesToClose(gameKey)
    if (entries.length === 0) {
      return undefined
    }
    return {
      targets: entries.map((entry) => entry.path),
      run: () => closeGameRunningApps(gameKey, entries)
    }
  },
  // The launcher track's close, or Close Apps.
  yieldsToOtherCloses: true
}

/** Launcher first: when both end together, its close covers the game track's. */
export const AUTO_CLOSE_TRACKS: readonly AutoCloseTrack[] = [launcherTrack, gameTrack]

/**
 * The apps that wait for the game and end with it.
 *
 * Without two kinds. One whose exe is missing: `killProfileApps` refuses the
 * whole list over a single bad path, and an uninstalled app must not keep the
 * others running. And one whose exe a "Start with Launch" slot starts too
 * (#357): it is one process to a kill, and that group outlives the race.
 */
function getGameRunningEntriesToClose(gameKey: string): ProfileLaunchEntry[] {
  const launchGroupPaths = new Set(
    buildActiveProfileLaunchEntries(gameKey, 'launch').map((entry) =>
      normalizePathForComparison(entry.path)
    )
  )
  return buildActiveProfileLaunchEntries(gameKey, 'gameRunning').filter(
    (entry) =>
      isValidExePath(entry.path) && !launchGroupPaths.has(normalizePathForComparison(entry.path))
  )
}

async function closeGameRunningApps(gameKey: string, entries: ProfileLaunchEntry[]): Promise<void> {
  const result = await killProfileApps(gameKey, entries, { automatic: true })
  // A refusal, which closed nothing: an app was pointed at another exe inside
  // the grace. Nobody is there to read a result, so the log is the only trace.
  if (result.error) {
    writeAppErrorLog(
      'autoClose',
      `[${gameKey}] The apps that wait for the game were left running: ${result.error}`
    )
  }
}
