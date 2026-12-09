/**
 * GameRow's launch-lock props for tests that are not about the lock: nothing
 * holds it, and `run` just runs the launch, which is what the real lock does
 * when main reports no settle window (#875). Tests about the lock itself mount
 * the real `useLaunchBlock` instead (`gameRowSwitchDuringLaunch.test.tsx`).
 */
import type { LaunchLockHandle, RowLaunchState } from '../../src/renderer/src/hooks/useLaunchBlock'

export const IDLE_LAUNCH_STATE: RowLaunchState = {
  phase: 'idle',
  isOwnGame: false,
  settleUntil: null
}

export const PASS_THROUGH_LAUNCH_LOCK: LaunchLockHandle = {
  run: (_gameKey, launch) => launch(),
  read: () => ({ phase: 'idle', gameKey: null, settleUntil: null, runId: 0 })
}
