import type { RunningApp } from '../hooks/useRunningApps'

/**
 * The running entry that stands for the game itself on this row, or undefined
 * when only companions (or nothing) are up.
 *
 * This is deliberately narrower than `runningStatus[key]`, which is an aggregate
 * that is also true when only a companion (e.g. SimHub) is running. The green
 * status dot and the "now running" announcement both mean "the game is running",
 * so both derive from this, keeping them in agreement (#587).
 *
 * Decided by `role`, which main sets, rather than by comparing paths against the
 * configured game path. That comparison was wrong in both directions: repointing
 * the game path mid-session filed the running game as its own companion and put
 * the dot out (#874), and a "Secondary executables to watch" entry, which is the
 * game under another name (AC's `acs.exe` behind Content Manager, the child of a
 * launcher stub), could never equal the path, so it showed as a companion chip
 * next to a dark dot (#946). Main knows what it launched as the game and which
 * entries are secondaries, so the role carries that answer here.
 *
 * Several game entries can be up at once (a launcher stub's mismatch warning and
 * a secondary that was already running at launch, #984). The one carrying a
 * warning wins, so the stuck-dot Dismiss menu still reaches it (#737).
 */
export function findGameExeRunningApp<T extends Pick<RunningApp, 'gameKey' | 'role' | 'warning'>>(
  runningApps: T[],
  gameKey: string
): T | undefined {
  const gameEntries = runningApps.filter((app) => app.gameKey === gameKey && app.role === 'game')
  return gameEntries.find((app) => !!app.warning) ?? gameEntries[0]
}

export function isGameExeRunning(
  runningApps: Pick<RunningApp, 'gameKey' | 'role' | 'warning'>[],
  gameKey: string
): boolean {
  return !!findGameExeRunningApp(runningApps, gameKey)
}
