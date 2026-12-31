import inspector from 'inspector'

import { describeAutoClose } from './processes/autoClose'
import { describeCloseAppsAvailability } from './processes/closeAppsAvailability'
import { describeGameWatchers } from './processes/gameWatcher'
import { describePathResolution } from './processes/pathResolution'
import { describeRunningAppsMonitor } from './processes/running'
import { describeLaunchGate } from './processes/spawn'
import { describeProcessState } from './processes/state'
import {
  buildActiveProfileLaunchEntries,
  getGamePosition,
  getStoredProfiles,
  isProcessTrackingEnabled,
  resolveActiveProfile
} from './profiles'
import { getStoredStringRecord } from './store'
import { describeTray } from './tray'

/**
 * The name the snapshot function is published under on `globalThis` in main.
 *
 * Read it over the main inspector, for example from a CDP `Runtime.evaluate`
 * with `returnByValue: true`: `globalThis.__simlauncherDebugState()`.
 */
export const DEBUG_STATE_GLOBAL = '__simlauncherDebugState'

/**
 * The active profile of every configured game, as main resolves it at this
 * moment rather than as `config.json` reads. A profile switch saves the new
 * `activeProfileId` only after it has launched the incoming apps, so the two
 * can disagree mid-switch, and it is main's answer that every guard acts on.
 *
 * Launch entries carry only whether the game has arguments, not the arguments,
 * so a snapshot pasted into an issue does not carry them along.
 */
function describeEffectiveProfiles() {
  const profiles = getStoredProfiles()
  const gamePaths = getStoredStringRecord('gamePaths')
  const gameKeys = new Set([...Object.keys(profiles), ...Object.keys(gamePaths)])

  return Array.from(gameKeys, (gameKey) => {
    const profile = resolveActiveProfile(profiles[gameKey])
    return {
      gameKey,
      gamePath: gamePaths[gameKey],
      activeProfileId: profile.id,
      activeProfileName: profile.name,
      trackingEnabled: isProcessTrackingEnabled(profile),
      closeAppsOnGameExit: profile.closeAppsOnGameExit === true,
      gamePosition: getGamePosition(profile),
      // Copied: with the in-memory fallback store this is the live array the
      // poll and auto-close read, and the snapshot must not hand it out.
      secondaryExecutables: [...(profile.trackedProcessPaths ?? [])],
      launchEntries: buildActiveProfileLaunchEntries(gameKey).map(({ key, path, args }) => ({
        key,
        path,
        hasArgs: Boolean(args)
      }))
    }
  })
}

/**
 * One JSON-safe snapshot of what main believes about launch, kill and tracking
 * (#867): the inputs its guards decide on, which a process census cannot see.
 *
 * Read-only by construction. Every section copies out of its module and none
 * prunes, aborts, consumes or reads `tasklist`, so taking a snapshot during a
 * repro cannot change the outcome being reproduced. Times ending in `Ms` are
 * durations; `*Since` and `lastActivityAt` are `performance.now()` values,
 * comparable only with each other.
 */
export function buildDebugState() {
  return {
    capturedAt: new Date().toISOString(),
    launchGate: describeLaunchGate(),
    processState: describeProcessState(),
    autoClose: describeAutoClose(),
    gameWatchers: describeGameWatchers(),
    // What the tray's Close Apps item should say and why, beside what the item
    // itself says, so a missed refresh shows as a difference (#883).
    closeApps: describeCloseAppsAvailability(),
    tray: describeTray(),
    runningApps: describeRunningAppsMonitor(),
    pathResolution: describePathResolution(),
    effectiveProfiles: describeEffectiveProfiles()
  }
}

/**
 * Publish `buildDebugState` on `globalThis` when, and only when, main was
 * started with its inspector open (`--inspect`).
 *
 * Gated on the inspector rather than on a dev build, so it also works in the
 * packaged builds a smoke run drives, which is where it is needed. That adds
 * nothing an attacker could use: the inspector already evaluates arbitrary code
 * in main, and without it no one can reach a main-process global at all. The
 * renderer never can, because it runs in its own process behind the preload.
 *
 * A global rather than an export because main ships as one bundle: its modules
 * cannot be `require`d from the inspector, and module-private registries such as
 * the pending elevated handoffs are otherwise unreachable.
 *
 * @returns whether the function was published.
 */
export function installDebugStateHook(
  isInspectorOpen: () => boolean = () => inspector.url() !== undefined
): boolean {
  if (!isInspectorOpen()) {
    return false
  }
  Object.defineProperty(globalThis, DEBUG_STATE_GLOBAL, {
    value: buildDebugState,
    configurable: true
  })
  return true
}
