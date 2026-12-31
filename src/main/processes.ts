export { AUTO_CLOSE_GRACE_MS, initAutoClose } from './processes/autoClose'
export {
  initCloseAppsAvailability,
  isCloseAppsAvailable,
  noteCompanionsChanged
} from './processes/closeAppsAvailability'
export { getCloseAppsEpoch } from './processes/closeAppsSignal'
export {
  GAME_WATCHER_LAUNCH_RESULT_CHANNEL,
  armLaunchWatcher,
  initGameWatcher,
  isGameWatcherInSession
} from './processes/gameWatcher'
export { killLaunchedApps, killProfileApps } from './processes/kill'
export { getMainLaunchState, initLaunchState } from './processes/launchState'
export {
  getRunningApps,
  publishRunningApps,
  subscribeRunningApps,
  unsubscribeRunningApps
} from './processes/running'
export {
  abortActiveLaunches,
  cancelDepartingHandoffs,
  cancelPendingElevatedHandoffs,
  dismissAppIcon,
  getPendingHandoffsForSlots,
  hasOtherActiveLaunchControllers,
  isLaunchActiveForGame,
  isLaunchAwaitingElevation,
  mayRunElevated,
  registerActiveLaunch,
  unregisterActiveLaunch
} from './processes/state'
export {
  launchProfileApps,
  isAnyLaunchActive,
  getLaunchSettleRefusal,
  getLaunchSettleRemainingMs
} from './processes/spawn'
export {
  armProfileSwitchBackstop,
  claimProfileSwitch,
  commitProfileSwitch,
  getProfileSwitchCommitRefusal,
  beginProfileSwitch,
  getProfileSwitchLaunchRefusal,
  isProfileSwitchActive,
  releaseProfileSwitch
} from './processes/switchClaim'
export { readRunningProcessNames, invalidateProcessNameCache } from './processes/tasklist'
export { resolveRunningConfiguredPaths } from './processes/win32KillUtils'
export type { RunningAppsChangedPayload, RunningAppsChangeReason } from './processes/running'
export type {
  KillFailure,
  KillFailureReason,
  KillResult,
  LaunchResult,
  ProfileLaunchEntry,
  ProfileLaunchInput
} from './processes/types'
