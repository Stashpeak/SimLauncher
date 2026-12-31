/**
 * Close Apps as an event other modules can follow (#987).
 *
 * The game watcher has to know when the user closed a game's apps: a wait that
 * Launch armed ends there, and during a race the watcher must not start again
 * what the user just closed. `killLaunchedApps` is the one function behind the
 * row's Close Apps, the tray's and auto-close's, and it reports here first.
 *
 * And whether a close is still running, whoever asked for it, the end of a race
 * included. That one is not Close Apps to the watcher: its wait goes on, and it
 * only holds the next race's apps back until the close is over.
 *
 * A leaf module, so `kill.ts` can report into it and `gameWatcher.ts` can listen
 * without either importing the other.
 */

type CloseAppsListener = (gameKey: string | undefined) => void

const listeners = new Set<CloseAppsListener>()
const gameEpochs = new Map<string, number>()
// The tray closes every game's apps at once and names none.
let allGamesEpoch = 0
// Closes in progress, by the game they close for; undefined is the tray's, for
// every game. A set of marks rather than a count, so ending one twice is safe.
const runningCloses = new Set<{ gameKey: string | undefined }>()
// How many closes are over, under the same keys.
const endedCloses = new Map<string | undefined, number>()

/**
 * Records that Close Apps ran for `gameKey`, or for every game when it is
 * undefined, and tells every listener. A listener that throws is logged and
 * the others still run: a broken listener must not keep Close Apps from
 * reaching the rest.
 */
export function notifyCloseAppsRequested(gameKey?: string): void {
  if (gameKey === undefined) {
    allGamesEpoch += 1
  } else {
    gameEpochs.set(gameKey, (gameEpochs.get(gameKey) ?? 0) + 1)
  }
  listeners.forEach((listener) => {
    try {
      listener(gameKey)
    } catch (err) {
      console.error('Close Apps listener error:', err)
    }
  })
}

/**
 * A count that moves whenever Close Apps runs for this game, its own or the
 * tray's for all. A caller snapshots it before an await and compares after,
 * which catches a Close Apps that started and finished inside the await, where
 * no listener call could be matched to the caller's state.
 */
export function getCloseAppsEpoch(gameKey: string): number {
  return allGamesEpoch + (gameEpochs.get(gameKey) ?? 0)
}

/** Subscribes to Close Apps; returns the unsubscribe. */
export function onCloseAppsRequested(listener: CloseAppsListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Marks a close as running for `gameKey`, or for every game when it is
 * undefined; returns the end, which may be called more than once.
 *
 * The end belongs in a `finally`: a close that throws and never ends would keep
 * every later race of that game waiting.
 */
export function beginClose(gameKey: string | undefined): () => void {
  const mark = { gameKey }
  runningCloses.add(mark)
  return () => {
    if (runningCloses.delete(mark)) {
      endedCloses.set(gameKey, (endedCloses.get(gameKey) ?? 0) + 1)
    }
  }
}

/**
 * Whether apps of this game are being closed right now. An app started meanwhile
 * either counts as already running and is then closed, or comes up before the
 * close checks its result and is reported as one that would not close.
 */
export function isCloseRunning(gameKey: string): boolean {
  return Array.from(runningCloses).some(
    (close) => close.gameKey === undefined || close.gameKey === gameKey
  )
}

/**
 * Follows the closes of this game from now on. The returned check answers
 * whether one has been running at any moment since, so a caller coming back from
 * an await also learns of a close that is over by then.
 */
export function watchCloses(gameKey: string): () => boolean {
  const countEnded = () => (endedCloses.get(gameKey) ?? 0) + (endedCloses.get(undefined) ?? 0)
  const endedAtStart = countEnded()
  return () => isCloseRunning(gameKey) || countEnded() !== endedAtStart
}
