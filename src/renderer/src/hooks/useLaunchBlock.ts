import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatLaunchSettleRefusal } from '../../../shared/launchSettle'

/**
 * Where the launch lock stands. It is global rather than per game, because main
 * refuses every launch while any sequence runs and while its settle window
 * runs, so either one blocks every row.
 *
 * - `launching`: a launch-family IPC call (launch, relaunch missing, a switch
 *   that moves apps) is in flight.
 * - `settling`: it has returned and main's post-launch settle window is
 *   running, for as long as main said it would (#875).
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
      read: () => lockRef.current
    }
  }, [])

  const getRowLaunchState = useCallback(
    (gameKey: string): RowLaunchState => toRowLaunchState(lock, gameKey),
    [lock]
  )

  return { getRowLaunchState, launchLock }
}
