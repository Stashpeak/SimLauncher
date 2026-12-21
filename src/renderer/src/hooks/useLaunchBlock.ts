import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatLaunchSettleRefusal } from '../../../shared/launchSettle'
import type { MainLaunchState } from '../../../shared/launchState'

/**
 * Where the launch lock stands. It is global rather than per game, because main
 * refuses every launch while any sequence runs and while its settle window
 * runs, so either one blocks every row.
 *
 * - `launching`: a launch-family IPC call (launch, relaunch missing, a switch
 *   that moves apps) is in flight, or main reports a launch sequence this list
 *   did not start (#987).
 * - `settling`: it has returned and main's post-launch settle window is
 *   running, for as long as main said it would (#875).
 *
 * This list's own lock wins while it holds anything. Once it is idle, the lock
 * is main's, read at mount and pushed on change (#987), so a list remounted
 * mid-launch, or one that never ran the launch, still blocks its rows.
 */
export type LaunchPhase = 'idle' | 'launching' | 'settling'

/** The whole lock, as `LaunchLockHandle.read` returns it. */
export interface LaunchLockSnapshot {
  phase: LaunchPhase
  /** The game whose launch holds the lock, or null when idle. */
  gameKey: string | null
  /** When main's settle window ends (epoch ms) while settling, otherwise null. */
  settleUntil: number | null
  /**
   * Which `run` call holds the lock; 0 when idle. A continuation that took the
   * lock compares this to tell its own lock from a newer one, which a boolean
   * or a game key cannot do (Codex twice on #864).
   */
  runId: number
}

/** What one game row needs to know about the lock to render it (#875). */
export interface RowLaunchState {
  phase: LaunchPhase
  /** The launch holding the lock is this row's game. */
  isOwnGame: boolean
  settleUntil: number | null
}

export interface LaunchEndOptions {
  /**
   * Marks this as a fresh game launch (not a profile switch or relaunch-missing,
   * which run while the game is already up). Only a primary launch fires
   * `onLaunchSettled`, so the "now running" cue isn't spoken after a switch or
   * a relaunch.
   */
  primaryLaunch?: boolean
}

/** The part of a launch-family IPC reply the lock reads: main's settle window. */
export interface LaunchSettleReply {
  settleRemainingMs?: number
}

export interface LaunchLockHandle {
  /**
   * Runs one launch-family IPC call under the lock. The lock is taken
   * synchronously, before `launch` is called, so it is already held when the
   * IPC goes out (the #843 / #864 rule). When the call returns, the lock stays
   * held for exactly as long as main's settle window runs, read from the reply,
   * and is released at once when main reports none. A throw releases it too.
   */
  run: <Reply extends LaunchSettleReply>(
    gameKey: string,
    launch: () => Promise<Reply>,
    options?: LaunchEndOptions
  ) => Promise<Reply>
  /**
   * The lock as it is right now. For continuations that suspended on an IPC
   * call: a rendered prop is the answer from before they suspended, while this
   * is updated in the same task as every `run` and every release.
   */
  read: () => LaunchLockSnapshot
}

/**
 * Where main's launch state comes from (#987): the read at mount and the push.
 * Passed in rather than imported, so the hook stays testable without the
 * Electron bridge. Read once at mount; a new value later is not picked up.
 */
export interface MainLaunchStateSource {
  get: () => Promise<MainLaunchState>
  subscribe: (listener: (state: MainLaunchState) => void) => () => void
}

export interface UseLaunchBlockOptions {
  /**
   * Called once the settle window of a PRIMARY launch lapses, i.e. a fresh game
   * launch has fully settled. Not called when main reported no window, for
   * switches and relaunch-missing, when a newer launch pre-empts the window, or
   * when the component unmounts first.
   */
  onLaunchSettled?: (gameKey: string) => void
  /**
   * Called when a launch-family IPC call returns or throws, before any settle
   * window, for every kind of launch.
   */
  onLaunchEnd?: (gameKey: string) => void
  /**
   * Main's launch state (#987). While this list's own lock is idle, the lock
   * is main's: a launch this list did not start, or started before it was
   * mounted, still blocks the rows. Without it the lock is local only.
   */
  mainLaunchState?: MainLaunchStateSource
}

export interface UseLaunchBlockResult {
  getRowLaunchState: (gameKey: string) => RowLaunchState
  /** Stable for the life of the component. */
  launchLock: LaunchLockHandle
}

const IDLE_LOCK: LaunchLockSnapshot = { phase: 'idle', gameKey: null, settleUntil: null, runId: 0 }

export function toRowLaunchState(lock: LaunchLockSnapshot, gameKey: string): RowLaunchState {
  return {
    phase: lock.phase,
    isOwnGame: lock.phase !== 'idle' && lock.gameKey === gameKey,
    settleUntil: lock.settleUntil
  }
}

/**
 * Main's launch state read as a lock (#987). `runId` 0: no `run` of this list
 * holds it, so a continuation comparing its own run id never mistakes it for
 * its own. Settling only until main's deadline, which main keeps after it
 * lapses rather than pushing an expiry.
 */
export function lockFromMainState(
  state: MainLaunchState | null,
  now = Date.now()
): LaunchLockSnapshot {
  if (!state) return IDLE_LOCK
  if (state.launchingGameKey !== null) {
    return { phase: 'launching', gameKey: state.launchingGameKey, settleUntil: null, runId: 0 }
  }
  if (state.settleUntil !== null && state.settleUntil > now) {
    return {
      phase: 'settling',
      gameKey: state.settleGameKey,
      settleUntil: state.settleUntil,
      runId: 0
    }
  }
  return IDLE_LOCK
}

/**
 * Why an action that needs the lock is refused right now, for a toast; null
 * when nothing holds the lock. Says which of the three it is (#875): this game
 * still launching, another game launching, or main's settle window with the
 * seconds left, worded as main words its own refusal.
 */
export function describeLaunchRefusal(
  state: RowLaunchState,
  gameName: string,
  now = Date.now()
): string | null {
  if (state.phase === 'launching') {
    return state.isOwnGame
      ? `${gameName} is still launching. Try again when it finishes.`
      : 'Another game is launching. Try again when it finishes.'
  }
  if (state.phase === 'settling') {
    return formatLaunchSettleRefusal((state.settleUntil ?? now) - now)
  }
  return null
}

/**
 * Why a profile switch, or a delete of the active profile, on a row is refused
 * right now; null when it may go ahead (#875 decision 9).
 *
 * A row with nothing running commits a bare save, which main refuses only
 * while its own game launches, so only its own game's lock refuses it,
 * launching or settling: the settle window still matters there, because apps
 * just started may not show as running yet. Another game's launch does not
 * (item 4). A running row is refused by any lock: a switch that starts or
 * closes apps takes the lock itself, and taking it while another game holds it
 * would hide that launch from every row. Its delete and its empty-diff switch
 * take no lock but keep the same rule, one rule per row.
 */
export function describeProfileChangeRefusal(
  lock: LaunchLockSnapshot,
  gameKey: string,
  gameName: string,
  rowIsRunning: boolean,
  now = Date.now()
): string | null {
  const state = toRowLaunchState(lock, gameKey)
  if (!rowIsRunning && !state.isOwnGame) return null
  return describeLaunchRefusal(state, gameName, now)
}

export function useLaunchBlock(options: UseLaunchBlockOptions = {}): UseLaunchBlockResult {
  const [lock, setLockState] = useState<LaunchLockSnapshot>(IDLE_LOCK)
  // The synchronous copy `read` serves, written together with the state. It is
  // also what a finishing call decides from, so the settle timer is scheduled
  // here rather than inside a state updater, which React may run twice.
  const lockRef = useRef<LaunchLockSnapshot>(IDLE_LOCK)
  const runCountRef = useRef(0)
  const settleTimerRef = useRef<number | null>(null)
  // Set on unmount. A call still in flight then must not schedule a settle
  // timer, which nothing would clear and which would speak the settled cue for
  // a list that is gone (CodeRabbit on #1125). A settings save can remount the
  // list mid-launch.
  const disposedRef = useRef(false)
  // Main's newest state applied so far (#987), null until the first one
  // arrives. `read` derives from it at call time; the rendered rows use
  // `mainLock`, derived when a state arrives and again when its settle
  // deadline passes, which main does not push.
  const mainStateRef = useRef<MainLaunchState | null>(null)
  const [mainLock, setMainLock] = useState<LaunchLockSnapshot>(IDLE_LOCK)

  // Read the latest callbacks from the timer and the finishing call without
  // re-creating the stable handle or baking a stale closure into either.
  const callbacksRef = useRef(options)
  callbacksRef.current = options

  useEffect(() => {
    // Reset on mount as well, because StrictMode runs the cleanup and the
    // effect again on the same refs.
    disposedRef.current = false
    return () => {
      disposedRef.current = true
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    const source = callbacksRef.current.mainLaunchState
    if (!source) return
    let active = true
    let lapseTimer: number | null = null
    const derive = (): void => {
      const derived = lockFromMainState(mainStateRef.current)
      setMainLock(derived)
      if (lapseTimer !== null) window.clearTimeout(lapseTimer)
      lapseTimer =
        derived.phase === 'settling' && derived.settleUntil !== null
          ? window.setTimeout(derive, derived.settleUntil - Date.now())
          : null
    }
    const apply = (next: MainLaunchState): void => {
      // A reply to the read below can arrive after a push it predates. The
      // revision is main's order of events; arrival order is not (#987).
      if (!active || next.revision <= (mainStateRef.current?.revision ?? 0)) return
      mainStateRef.current = next
      derive()
    }
    // Subscribed first, so nothing main pushes while the read is in flight is
    // missed; the revision check sorts out which of the two is newer.
    const unsubscribe = source.subscribe(apply)
    source.get().then(apply, () => {
      // Nothing to fall back on: the lock stays local until main pushes.
    })
    return () => {
      active = false
      unsubscribe()
      if (lapseTimer !== null) window.clearTimeout(lapseTimer)
    }
  }, [])

  const launchLock = useMemo<LaunchLockHandle>(() => {
    const setLock = (next: LaunchLockSnapshot): void => {
      lockRef.current = next
      setLockState(next)
    }

    const clearSettleTimer = (): void => {
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current)
        settleTimerRef.current = null
      }
    }

    const release = (
      runId: number,
      gameKey: string,
      settleMs: number,
      endOptions: LaunchEndOptions
    ): void => {
      // A newer call took the lock while this one was in flight; it is theirs
      // to release, not ours.
      if (lockRef.current.runId !== runId || disposedRef.current) return

      if (settleMs <= 0) {
        setLock(IDLE_LOCK)
        return
      }

      setLock({ phase: 'settling', gameKey, settleUntil: Date.now() + settleMs, runId })
      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = null
        // A new call clears this timer when it takes the lock, so reaching
        // here means this game's launch settled uninterrupted.
        if (lockRef.current.runId !== runId) return
        setLock(IDLE_LOCK)
        if (endOptions.primaryLaunch) {
          callbacksRef.current.onLaunchSettled?.(gameKey)
        }
      }, settleMs)
    }

    return {
      run: async (gameKey, launch, endOptions = {}) => {
        clearSettleTimer()
        runCountRef.current += 1
        const runId = runCountRef.current
        setLock({ phase: 'launching', gameKey, settleUntil: null, runId })

        let settleMs = 0
        try {
          const reply = await launch()
          const remaining = reply?.settleRemainingMs
          settleMs = typeof remaining === 'number' && remaining > 0 ? remaining : 0
          return reply
        } finally {
          release(runId, gameKey, settleMs, endOptions)
          callbacksRef.current.onLaunchEnd?.(gameKey)
        }
      },
      // The local lock wins while it holds anything: it is the click-time
      // claim (#843 / #864), taken before main has heard of the launch.
      read: () =>
        lockRef.current.phase !== 'idle' ? lockRef.current : lockFromMainState(mainStateRef.current)
    }
  }, [])

  const effectiveLock = lock.phase !== 'idle' ? lock : mainLock
  const getRowLaunchState = useCallback(
    (gameKey: string): RowLaunchState => toRowLaunchState(effectiveLock, gameKey),
    [effectiveLock]
  )

  return { getRowLaunchState, launchLock }
}
