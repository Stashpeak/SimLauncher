import type { ChildProcess } from 'child_process'

import { wait } from '../utils'

import {
  consumeProcessNameMismatchWarningSuppression,
  suppressProcessNameMismatchWarning
} from './state'
import type { KillAttemptResult } from './types'
import {
  GRACEFUL_CLOSE_WINDOW_MS,
  findProcessIdsByExecutablePath,
  hasChildExited,
  isFullExePath,
  killProcessByImageName,
  killProcessTree,
  requestGracefulClose
} from './win32KillUtils'

/**
 * How a list of apps is closed, politely and then by force. Which apps, and what
 * the outcome means, is `kill.ts`.
 */

/** One app to close, by the child we started when there is one, else by path or name. */
export interface CloseTarget {
  processName: string
  appPath: string
  child?: ChildProcess
  /** The game a failure is filed under. */
  gameKey: string | undefined
}

/**
 * The opt-in graceful phase (#659): ask everything we are about to close to
 * close itself, then wait once, then let the caller force-kill whatever is left.
 *
 * There is deliberately NO re-check of who survived. The force kill IS the
 * re-check: `taskkill` on a process that already exited reports `notFound`,
 * which the existing accounting already treats as closed rather than failed. A
 * separate survivor scan would add a TOCTOU window (exit between scan and kill)
 * and, if it used the name-scoped `readRunningProcessNames`, would answer wrong
 * for two same-named exes at different paths, which is the class #772 and #674
 * are about.
 *
 * NOT used for a profile switch. That already contains close-then-relaunch pairs
 * today: identity is `{key, path}` (`ipc/launch.ts:31`) while `appArgs` is
 * global per slot key, so moving one exe between slots stops and restarts it
 * (`ipc/launch.ts:283-290`). Waiting politely for an app that is about to be
 * started again is latency spent on nothing, and it would put a new timing
 * phase into the handler #715 and #782 are about to restructure. The end of a
 * race has none of that, so there `killProfileApps` does ask first (decision of
 * 2026-12-21).
 */
async function requestGracefulCloseForTargets(
  trackedChildren: ChildProcess[],
  pathTargets: { processName: string; appPath: string }[]
): Promise<void> {
  // Each path target is asked the moment ITS OWN lookup resolves, never after
  // the slowest one. Every WMI query is bounded by WMI_LOOKUP_TIMEOUT_MS, so
  // collecting all the results first left an already-discovered PID unsignalled
  // for up to that long, and a number that stale may no longer mean the same
  // process: if that companion exited on its own in the gap, Windows can hand
  // its number to something we never launched, and `/T` would take that
  // stranger's whole tree (Codex on #823). A raw PID carries no way to notice,
  // so the only defence is to not hold it.
  const askedByPath = await Promise.all(
    pathTargets.map(async ({ processName, appPath }) => {
      const { processIds } = await findProcessIdsByExecutablePath(processName, appPath)
      if (processIds.length === 0) {
        return false
      }
      await requestGracefulClose(processIds)
      return true
    })
  )

  // A tracked child is the one thing that may be held across the lookups, for
  // the same reason: we keep the ChildProcess, not the number, so the wait buys
  // fresher evidence instead of decaying it. The liveness check therefore sits
  // HERE, after the lookups, and a child that died while they were in flight is
  // dropped rather than signalled by a number it no longer owns.
  const trackedPids = trackedChildren
    .filter((child) => !hasChildExited(child))
    .map((child) => child.pid)
    .filter((pid): pid is number => typeof pid === 'number')

  if (trackedPids.length > 0) {
    await requestGracefulClose(trackedPids)
  }

  // Nothing answered, so there is nothing to wait for. Skipping the window here
  // keeps "close with nothing running" instant even with the toggle on.
  if (trackedPids.length === 0 && !askedByPath.some(Boolean)) {
    return
  }

  await wait(GRACEFUL_CLOSE_WINDOW_MS)
}

/**
 * Asks the targets to close when `askFirst`, then closes them by force.
 *
 * `findHeldNow` answers what another game holds by now, for an automatic close
 * (#878). The polite request gives an app seconds, long enough for another game
 * to start and take the app over, and a request that was ignored must not end in
 * a kill then. Without that phase nothing passes between choosing the targets
 * and the kill, so it is not asked.
 */
export async function closeTargets(
  targets: CloseTarget[],
  {
    askFirst,
    findHeldNow
  }: { askFirst: boolean; findHeldNow?: () => Promise<(target: CloseTarget) => boolean> }
): Promise<KillAttemptResult[]> {
  const tracked = targets.filter((target) => target.child)
  tracked.forEach((target) => suppressProcessNameMismatchWarning(target.appPath))

  let toForce = targets
  if (askFirst && targets.length > 0) {
    await requestGracefulCloseForTargets(
      tracked.flatMap((target) => target.child ?? []),
      // Only a full path can be asked to close politely. A bare-name target
      // would have to go through `/IM`, which is not path-scoped, and asking
      // every same-named process to close would break the same guarantee the
      // force kill upholds.
      targets.filter((target) => !target.child && isFullExePath(target.appPath))
    )
    const isHeld = await findHeldNow?.()
    if (isHeld) {
      toForce = targets.filter((target) => !isHeld(target))
      // Those go on running, so their own exit later is news again.
      tracked
        .filter(isHeld)
        .forEach((target) => consumeProcessNameMismatchWarningSuppression(target.appPath))
    }
  }

  return Promise.all(
    toForce.map(({ child, processName, appPath, gameKey }) =>
      child
        ? killProcessTree(child, appPath, gameKey)
        : killProcessByImageName(processName, appPath, gameKey)
    )
  )
}
