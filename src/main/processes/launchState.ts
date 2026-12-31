import type { LaunchOrigin, MainLaunchState, WatcherState } from '../../shared/launchState'

/**
 * Main's launch state, served to the renderer on a read and pushed on every
 * change with a monotonic revision (#987 criterion 4).
 *
 * A leaf module on purpose: `state.ts` and `spawn.ts` both report into it, and
 * it imports neither, so no import cycle forms between the process modules.
 *
 * Its facts are owned elsewhere and only mirrored here at the points where
 * they change. The launching game is the key of `state.ts`'s
 * `activeLaunchControllers`, synced by `registerActiveLaunch` and
 * `unregisterActiveLaunch`, the only two writers of that map. The games with a
 * profile switch held are synced by `switchClaim.ts`, likewise. The settle
 * window lives here outright: `spawn.ts` arms it and reads it back for its
 * refusal, so the deadline main refuses on and the one it pushes are one value.
 */

/** The push channel. The preload listens on the same literal (#987). */
export const LAUNCH_STATE_CHANGED_CHANNEL = 'launch-state-changed'

type SendToRenderer = (channel: string, payload: unknown) => void

// Starts at 1, so the renderer's "nothing applied yet" (0) is older than any
// state main can serve, including the very first read.
let revision = 1
let launchingGameKey: string | null = null
let launchingOrigin: LaunchOrigin | null = null
let settleUntil: number | null = null
let settleGameKey: string | null = null
let switchingGameKeys: string[] = []
const watchers = new Map<string, WatcherState>()
let sendToRenderer: SendToRenderer | null = null
const changeListeners = new Set<() => void>()

/**
 * Wires the push. Called once at handler registration, with the window's
 * `sendToRenderer`, which drops the push while no window exists. A change
 * before that still bumps the revision, and the renderer's read at mount
 * picks it up.
 */
export function initLaunchState(send: SendToRenderer): void {
  sendToRenderer = send
}

/** A copy: the caller must not be able to change what the next push says. */
export function getMainLaunchState(): MainLaunchState {
  return {
    revision,
    launchingGameKey,
    launchingOrigin,
    settleUntil,
    settleGameKey,
    switchingGameKeys: [...switchingGameKeys],
    watchers: Object.fromEntries(
      Array.from(watchers, ([gameKey, watcher]) => [gameKey, { ...watcher }])
    )
  }
}

/** Bumps the revision once and pushes the new state. Every change ends here. */
export function noteLaunchStateChanged(): void {
  revision += 1
  sendToRenderer?.(LAUNCH_STATE_CHANGED_CHANNEL, getMainLaunchState())
  changeListeners.forEach((listener) => listener())
}

/**
 * Follows every change from inside main, for the tray's Close Apps item (#883);
 * returns the stop. A listener must not throw: it runs inside the registry write
 * that made the change, so a throw would fail the launch being registered.
 */
export function onLaunchStateChanged(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

/**
 * Mirrors the game whose launch controller is registered, or null. Called by
 * `state.ts` after every write to its registry; a write that leaves the
 * answer unchanged (a stale unregister) is not a change and pushes nothing.
 *
 * `origin` is `'watcher'` for the short launch the game watcher runs once the
 * game's own process appears (#987), `'user'` for everything else.
 */
export function setLaunchingGame(gameKey: string | null, origin: LaunchOrigin = 'user'): void {
  const nextOrigin = gameKey === null ? null : origin
  if (gameKey === launchingGameKey && nextOrigin === launchingOrigin) {
    return
  }
  launchingGameKey = gameKey
  launchingOrigin = nextOrigin
  noteLaunchStateChanged()
}

/**
 * Arms the post-launch settle window until `until` (epoch ms, `Date.now()`
 * based), on behalf of `gameKey`'s launch.
 *
 * The game is recorded because the renderer's settle lock carries it: a row
 * tells its own game's settle from another game's (`toRowLaunchState`'s
 * `isOwnGame`), and a profile switch on a row with nothing running is refused
 * only by its own (#875 decision 9, item 4). A deadline with no game would
 * make a remounted list answer that differently from the lock it replaces.
 */
export function armLaunchSettle(gameKey: string, until: number): void {
  settleUntil = until
  settleGameKey = gameKey
  noteLaunchStateChanged()
}

/** The settle deadline in epoch ms, or 0 when none was ever armed. */
export function getLaunchSettleUntil(): number {
  return settleUntil ?? 0
}

/**
 * Mirrors the games whose profile switch main holds, from `switchClaim.ts`,
 * which owns the claims. Sorted, so the same set is the same state and a claim
 * that only changed its token pushes nothing.
 */
export function setSwitchingGames(gameKeys: Iterable<string>): void {
  const next = Array.from(gameKeys).sort()
  if (
    next.length === switchingGameKeys.length &&
    next.every((gameKey, index) => gameKey === switchingGameKeys[index])
  ) {
    return
  }
  switchingGameKeys = next
  noteLaunchStateChanged()
}

/**
 * Sets or clears a game's watcher state, mirrored from `gameWatcher.ts` on
 * every phase change and every disarm (#987).
 */
export function setWatcherState(gameKey: string, value: WatcherState | null): void {
  const current = watchers.get(gameKey)
  if (value === null) {
    if (!current) return
    watchers.delete(gameKey)
  } else {
    if (current && current.origin === value.origin && current.phase === value.phase) return
    watchers.set(gameKey, { ...value })
  }
  noteLaunchStateChanged()
}

/**
 * Whether any game's watcher is armed. The running-apps poll keeps its fast
 * cadence while one is, so the start of a race is seen within about two
 * seconds rather than twelve (#987).
 */
export function hasArmedGameWatchers(): boolean {
  return watchers.size > 0
}
