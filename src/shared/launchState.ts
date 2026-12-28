/**
 * Main's launch state as the renderer sees it (#987 criterion 4).
 *
 * The renderer's launch lock used to live only in `useLaunchBlock`, which
 * starts idle whenever the game list mounts, and a settings save remounts the
 * list mid-launch. Main owns the facts (which sequence runs, when its settle
 * window ends), so it serves them on a read at mount and pushes every change,
 * each carrying one monotonic revision so a late reply to the read can never
 * overwrite a newer push.
 *
 * Types only: `src/shared/` is imported by all three processes.
 */

/** Who started the launch that holds main's lock. */
export type LaunchOrigin = 'user' | 'watcher'

/**
 * How a game's watcher was armed: by a Launch click, or by the opt-in
 * "started outside SimLauncher" setting, which nothing arms yet (#987).
 */
export type WatcherOrigin = 'launch' | 'outside'

/**
 * Where a game's watcher stands (#987): waiting for the game's own process,
 * queued for main's launch lock once it appeared, starting the apps that wait
 * for it, or in the session those apps were started for.
 */
export type WatcherPhase = 'waiting' | 'queued' | 'starting' | 'inSession'

export interface WatcherState {
  origin: WatcherOrigin
  phase: WatcherPhase
}

export interface MainLaunchState {
  /**
   * Monotonic for the life of the main process, starting at 1. Every change
   * bumps it exactly once, so the renderer applies a snapshot only when its
   * revision is newer than the last one it applied.
   */
  revision: number
  /**
   * The game whose launch sequence holds main's lock, or null. One game, not a
   * list: every path that registers a launch refuses while another one is
   * registered (`isAnyLaunchActive() || hasOtherActiveLaunchControllers()`,
   * checked and registered with no await between), so main never holds two.
   */
  launchingGameKey: string | null
  launchingOrigin: LaunchOrigin | null
  /**
   * When main's post-launch settle window ends, in epoch ms (`Date.now()`), so
   * the renderer compares it with its own `Date.now()`. Kept after it lapses:
   * a lapsed deadline is idle, and expiring it would change the state without
   * a revision.
   */
  settleUntil: number | null
  /**
   * The game whose launch armed the settle window. The renderer tells this
   * game's own settle from another game's: a profile switch on a row with
   * nothing running is refused only by its own game's lock (#875 decision 9,
   * item 4).
   */
  settleGameKey: string | null
  /**
   * Games whose profile switch main holds: past its close phase, not yet
   * committed or given up (#987 criterion 3). Until the commit the store still
   * names the profile being left, so main neither adopts these games (#840) nor
   * counts its launch lock free. Game keys only: the token that releases a
   * claim stays in main, and the row has its own from the switch's reply.
   */
  switchingGameKeys: string[]
  /** Per-game watcher state, for the games whose watcher is armed (#987). */
  watchers: Record<string, WatcherState>
}
