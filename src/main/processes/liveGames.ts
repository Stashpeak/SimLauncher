import { getStoredProfiles } from '../profiles'
import { getExeName } from '../utils'

import { getArmedGameExeNames } from './gameIdentity'
import { getMainLaunchState } from './launchState'
import { isLaunchActiveForGame, runningProcesses } from './state'
import type { RunningProcessNamesResult } from './tasklist'

/**
 * Whether this game is on its way up: SimLauncher is launching it, launched it
 * moments ago, or waits for it because the user pressed Launch.
 *
 * Its process says nothing yet in any of the three. A game placed last starts
 * after its companions, a store stub exits before the store brings the game up,
 * and a profile without its game waits for the user to start it. The settle
 * window is what covers the stub, and it is as long as that cover lasts.
 *
 * A watcher counts only when Launch armed it. One for a game started outside
 * SimLauncher waits all the time, so it would say nothing about this game.
 */
function isStarting(gameKey: string): boolean {
  const { settleGameKey, settleUntil, watchers } = getMainLaunchState()
  return (
    isLaunchActiveForGame(gameKey) ||
    (settleGameKey === gameKey && (settleUntil ?? 0) > Date.now()) ||
    watchers[gameKey]?.origin === 'launch'
  )
}

/**
 * The configured games that are running or starting, judged on one process read
 * (#878). An automatic close asks, so it does not take a companion from under
 * another game.
 *
 * Every doubt reads as live, because the two mistakes are not equal: an app left
 * running costs a click, an overlay closed in the middle of a race costs the
 * race. So a failed read makes every game live, the match is by exe name, and a
 * launcher that is open counts, as it does for auto-close's own session. A game
 * SimLauncher started counts under the path it was started with too, which an
 * edited game path does not change (#874).
 *
 * Whether a game's profile tracks its processes does not matter here. That
 * setting is about what SimLauncher does with that game's apps, and this keeps
 * another game's close away from them.
 */
export function getLiveGameKeys({
  processNames,
  succeeded
}: Pick<RunningProcessNamesResult, 'processNames' | 'succeeded'>): string[] {
  const launchedGames = new Set(
    Array.from(runningProcesses.values())
      .filter((entry) => entry.isGame && processNames.has(getExeName(entry.path)))
      .map((entry) => entry.gameKey)
  )
  return Object.keys(getStoredProfiles()).filter(
    (gameKey) =>
      !succeeded ||
      launchedGames.has(gameKey) ||
      Array.from(getArmedGameExeNames(gameKey)).some((exeName) => processNames.has(exeName)) ||
      isStarting(gameKey)
  )
}
