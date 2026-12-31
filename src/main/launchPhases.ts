import type { WebContents } from 'electron'

import {
  buildActiveProfileLaunchEntries,
  getActiveProfileForGame,
  hasGameRunningUtilities
} from './profiles'
import {
  armLaunchWatcher,
  getCloseAppsEpoch,
  getLaunchSettleRefusal,
  hasOtherActiveLaunchControllers,
  invalidateProcessNameCache,
  isAnyLaunchActive,
  isGameWatcherInSession,
  launchProfileApps,
  readRunningProcessNames,
  registerActiveLaunch,
  unregisterActiveLaunch
} from './processes'
import type { LaunchResult, ProfileLaunchEntry } from './processes'

/**
 * Launch in two phases (#987): the apps that start with Launch now, and the
 * apps that wait for the game once the game's own process appears, which the
 * game watcher starts.
 *
 * Lives outside `ipc/launch.ts`, which is at its size ceiling, and outside the
 * process modules, so the IPC tests run this flow against their mocked
 * processes module the way they run the profile switch's plan.
 */

/** User-facing; shown as the launch's warning toast. */
export const WATCHER_BASELINE_FAILED_WARNING =
  'Could not read running processes, so the apps that wait for the game will not start. Use Launch again.'

const NO_PATHS_ERROR = 'No executable paths configured for this profile.'

/**
 * What the Launch button does. A profile without an app that waits for the
 * game takes the path every profile took before #987, unchanged (criterion 7).
 */
export async function launchActiveProfile(
  sender: WebContents,
  gameKey: string
): Promise<LaunchResult> {
  const profile = getActiveProfileForGame(gameKey)
  if (!profile || !hasGameRunningUtilities(profile)) {
    const profileApps = buildActiveProfileLaunchEntries(gameKey)
    if (profileApps.length === 0) {
      return { success: false, error: NO_PATHS_ERROR }
    }
    return launchProfileApps(sender, gameKey, profileApps)
  }
  return launchAndWatch(sender, gameKey)
}

// Nothing started: refused at the gate or the settle window, or no entry had a
// valid path. A failed or cancelled run reports its counts.
function startedNothing(result: LaunchResult): boolean {
  return !result.success && !result.cancelled && result.launchedCount === undefined
}

function joinWarnings(...warnings: (string | undefined)[]): string | undefined {
  return warnings.filter(Boolean).join(' ') || undefined
}

/**
 * The launch's reply with the reason nothing will wait for the game. The
 * renderer shows only `error` for a failed launch, so the reason joins it there
 * (CodeRabbit on #1189). A launch error is often a system message without a
 * full stop.
 */
function withoutWatcher(result: LaunchResult, reason: string): LaunchResult {
  if (result.success) {
    return { ...result, warning: joinWarnings(result.warning, reason) }
  }
  const error = result.error?.replace(/([^.!?])$/, '$1.')
  return { ...result, error: joinWarnings(error, reason) }
}

/**
 * Starts the with-Launch group and arms the game watcher.
 *
 * The baseline is read before anything starts, so a game this launch starts
 * itself (Game position First, game path `acs.exe`) is a new instance to the
 * watcher, and one already running before Launch is not.
 */
async function launchAndWatch(sender: WebContents, gameKey: string): Promise<LaunchResult> {
  const launchEntries = buildActiveProfileLaunchEntries(gameKey, 'launch')

  // The relaunch handler's gate, for its reason: registering below while
  // another sequence holds the registry would evict its controller (#716). No
  // await between the check and the registration.
  if (isAnyLaunchActive() || hasOtherActiveLaunchControllers()) {
    return { success: false, error: 'Another profile is already launching.' }
  }
  const settleRefusal = getLaunchSettleRefusal()
  if (settleRefusal) {
    return { success: false, error: settleRefusal }
  }

  // Registered before the read, so a Close Apps click during it has something
  // to abort, and the epoch tells whether one landed anywhere in this flow.
  const controller = registerActiveLaunch(gameKey)
  const closeAppsEpoch = getCloseAppsEpoch(gameKey)
  try {
    invalidateProcessNameCache()
    const baseline = await readRunningProcessNames()
    const result =
      launchEntries.length > 0
        ? await launchProfileApps(sender, gameKey, launchEntries, { controller })
        : undefined

    if (result && startedNothing(result)) {
      return result
    }
    // The user closed the apps while this ran: nothing to wait for.
    if (result?.cancelled || getCloseAppsEpoch(gameKey) !== closeAppsEpoch) {
      return result ?? { success: false, cancelled: true }
    }

    const watch = baseline.succeeded
      ? armLaunchWatcher(gameKey, baseline.processes)
      : { armed: false as const, warning: WATCHER_BASELINE_FAILED_WARNING }

    if (!result) {
      // Every app waits for the game, for example with "Launch game with
      // profile" off: nothing starts now.
      return watch.armed
        ? {
            success: true,
            message: 'Waiting for the game.',
            launchedCount: 0,
            skippedCount: 0,
            waiting: true
          }
        : { success: false, error: watch.warning }
    }
    return watch.armed ? { ...result, waiting: true } : withoutWatcher(result, watch.warning)
  } finally {
    unregisterActiveLaunch(gameKey, controller)
  }
}

/**
 * What Relaunch missing apps may start (#987). The apps that wait for the game
 * only while the race they were started for runs; outside a race they belong
 * to the watcher, and starting them here would start them before the game.
 */
export function getRelaunchEntries(gameKey: string): ProfileLaunchEntry[] {
  return isGameWatcherInSession(gameKey)
    ? buildActiveProfileLaunchEntries(gameKey)
    : buildActiveProfileLaunchEntries(gameKey, 'launch')
}
