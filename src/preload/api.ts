import type { ProgressInfo, UpdateInfo } from 'electron-updater'

import type { MainLaunchState } from '../shared/launchState'

export type { MainLaunchState } from '../shared/launchState'

export interface Settings {
  appPaths: Record<string, string>
  gamePaths: Record<string, string>
  appNames: Record<string, string>
  appArgs: Record<string, string>
  customSlots: number
  accentPreset: string
  accentCustom: string
  accentBgTint: boolean
  themeMode: 'light' | 'dark' | 'system'
  focusActiveTitle: boolean
  launchDelayMs: number
  startWithWindows: boolean
  startMinimized: boolean
  minimizeToTray: boolean
  showTrayIcon: boolean
  autoCheckUpdates: boolean
  gracefulCloseEnabled: boolean
  zoomFactor: number
}

// WritableSettings is a type alias rather than a distinct type so the renderer
// can pass a Partial<WritableSettings> to saveSettings without casting, while
// keeping the door open to narrowing it (e.g. omitting read-only computed
// fields) without changing the Settings surface.
export type WritableSettings = Settings

export type DroppedSettingsRecordField = 'gamePaths' | 'appPaths' | 'appNames' | 'appArgs'

export type DroppedSettingsReason = 'not-an-exe' | 'too-long' | 'invalid-character'

export interface DroppedSettingsEntry {
  field: DroppedSettingsRecordField
  key: string
  reason: DroppedSettingsReason
}

/**
 * Result of a 'save-settings' call. `settings` is the actual on-disk state
 * after the save (not an echo of the request), so the renderer can re-baseline
 * dirty-tracking from the persisted truth instead of its own pre-save copy.
 * `dropped` lists entries the main-process sanitizer rejected (bad extension,
 * over the length cap) so the renderer can warn instead of showing a plain
 * success message when data was silently not saved. #669
 */
export interface SaveSettingsResult {
  settings: Settings
  dropped: DroppedSettingsEntry[]
}

/**
 * Main refused a profile write because it would switch away from a profile
 * while that game's launch is still running, which used to stop the whole
 * launch (#843). Nothing was written. `error` is a sentence for the user.
 */
export interface ProfileWriteLaunchActive {
  success: false
  reason: 'launch-active'
  error: string
}

/**
 * Result of a 'save-profile' call (#843). `undefined` means main dropped a
 * malformed set without writing, which callers treat as before: as a write that
 * went through, since there is nothing to tell the user. 'switch-active': the
 * save would change the active profile while the game's profile switch is
 * still finishing, so nothing was written; `error` is a sentence for the user
 * (#840).
 */
export type SaveProfileResult =
  | { success: true }
  | ProfileWriteLaunchActive
  | { success: false; reason: 'switch-active'; error: string }
  | undefined

/**
 * Result of a 'set-active-profile' call (#843). `profileSet` is the game's set
 * as stored after the call, written or not, so the renderer can redraw from it
 * without a second read. It is absent only when the game has no stored set.
 * 'profile-missing': the profile is no longer in the stored set, so nothing was
 * written. 'switch-superseded': the commit is not the game's current switch (a
 * newer switch took over, its claim ended, or it names another profile), so
 * nothing was written; `error` is a sentence for the user (#840).
 * `strandedConsentPrompts` is returned to the caller instead of pushed to the
 * toast layer, so the switch can say it in its own toast (#879).
 */
export type SetActiveProfileResult =
  | { success: true; profileSet: unknown; strandedConsentPrompts?: number }
  | (ProfileWriteLaunchActive & { profileSet: unknown })
  | { success: false; reason: 'switch-superseded'; error: string; profileSet?: unknown }
  | { success: false; reason: 'profile-missing'; profileSet?: unknown }

export interface MigrationFlags {
  migrated: boolean
  profileUtilityOrderMigrated: boolean
  profileSetsMigrated: boolean
}

export type StoreConfigChangeReason =
  'import-config' | 'save-settings' | 'save-profile' | 'save-profiles' | 'set-migration-flags'

export interface StoreConfigChangePayload {
  reason: StoreConfigChangeReason
  /**
   * Store keys that changed. A single-element array `['*']` means all keys
   * should be treated as dirty (used after a full config import/replace).
   */
  keys: string[]
}

export type Unsubscribe = () => void

export interface RunningApp {
  path: string
  name: string
  gameKey: string
  /**
   * `game` for the game itself in any form (what was launched as the game, the
   * configured game path, a "Secondary executables to watch" entry), otherwise
   * `companion`. Decided by main, which knows what it launched (#874, #946).
   */
  role: 'game' | 'companion'
  /** True when the process path matches a configured tracked-process entry for the game. */
  tracked?: boolean
  /** Human-readable warning set when process name detection heuristics are uncertain. */
  warning?: string
  /** True when the process was detected as running with elevated (admin) privileges. */
  elevated?: boolean
}

/**
 * Describes why the running-apps list was re-published. The renderer uses this
 * to decide animation and notification behaviour:
 * - 'initial': first emission after subscribe, used to populate state without animation.
 * - 'launch' / 'exit' / 'kill': explicit user actions.
 * - 'config': store change caused the tracked-app list to differ (paths edited).
 * - 'scan': periodic or on-demand re-evaluation of the OS process list, e.g.
 *   after dismiss-app-icon.
 */
export type RunningAppsChangeReason = 'initial' | 'launch' | 'exit' | 'kill' | 'config' | 'scan'

export interface RunningAppsChangedPayload {
  apps: RunningApp[]
  /**
   * Game keys whose companions a Close Apps click would currently close (#673).
   * Not derivable from `apps`: a profile can have live companions and an empty
   * strip, which is exactly the state this exists to report.
   */
  closableGameKeys: string[]
  reason: RunningAppsChangeReason
  updatedAt: number
}

export interface ProcessNameMismatchWarningPayload {
  app: string
  warning: string
}

export interface BrowsePathResult {
  filePath: string | null
  inputId: string
}

/**
 * Reason codes for a per-process kill failure, surfaced in KillFailure so the
 * renderer can show a specific message rather than a generic error:
 * - 'access_denied': the process requires elevation to terminate (UAC).
 * - 'still_running': the termination signal was sent but the process did not
 *   exit within the expected window.
 * - 'unknown': any other OS-level error.
 */
export type KillFailureReason = 'access_denied' | 'still_running' | 'unknown'

export interface KillFailure {
  appName: string
  appPath: string
  reason: KillFailureReason
}

/**
 * `invalid` — the configured path failed the .exe path-shape check.
 * `missing` — the path is a well-formed .exe path but the file no longer
 * exists on disk (moved after a game update, or uninstalled).
 */
export type SkippedLaunchReason = 'invalid' | 'missing'

/**
 * A profile entry filtered out of a launch before any process was spawned.
 * `key` is the game/utility key so the renderer can resolve it to the display
 * name the user configured, rather than showing the raw path (#639).
 */
export interface SkippedLaunchEntry {
  key: string
  path: string
  reason: SkippedLaunchReason
}

export interface LaunchResult {
  success: boolean
  message?: string
  warning?: string
  error?: string
  launchedCount?: number
  skippedCount?: number
  elevatedCount?: number
  failedCount?: number
  killFailures?: KillFailure[]
  skipped?: SkippedLaunchEntry[]
  /**
   * True when a kill (Close Apps) aborted this sequence mid-flight (#670).
   * `success` is false in this case, but it is not a failure either — the
   * renderer should show a neutral "cancelled" toast, not an error toast.
   */
  cancelled?: boolean
  /**
   * Consent prompts left on screen because this operation killed a pending
   * elevated handoff (#809). A count, not a sentence: the renderer composes the
   * wording via `formatStrandedConsentPrompts`, as it does for `killFailures`
   * and `skipped`.
   */
  strandedConsentPrompts?: number
  /**
   * How long main's post-launch settle window still runs, in ms, when the reply
   * was built; absent when none runs. Set by the launch IPC handlers, not by
   * `launchProfileApps`, and mirrored by the renderer's launch lock (#875).
   */
  settleRemainingMs?: number
  /**
   * Launch armed the game watcher: the profile's apps that wait for the game
   * start once its own process appears (#987). Set by `launch-profile` only.
   */
  waiting?: boolean
}

/**
 * The result of the short launch the game watcher runs once the game's own
 * process appears, pushed because no renderer call is waiting for it (#987).
 * Shaped like Launch's reply, so the row can show the same toast.
 */
export interface GameWatcherLaunchResult {
  gameKey: string
  result: LaunchResult
}

/**
 * One app of a profile switch's plan (#879): the identity the switch is
 * confirmed by, and the name the dialog shows. `elevated`: closing it already
 * failed because Windows denied it, so it may be running as administrator.
 */
export interface ProfileSwitchPlanApp {
  id: string
  name: string
  elevated?: boolean
}

/**
 * What a profile switch will do, from the plan the switch itself acts on (#876):
 * the running apps it closes, the leaving apps still waiting for administrator
 * permission whose prompt it cancels, and the apps it starts.
 */
export interface ProfileSwitchPreview {
  close: ProfileSwitchPlanApp[]
  cancelPrompts: ProfileSwitchPlanApp[]
  start: ProfileSwitchPlanApp[]
  /**
   * A leaving app's prompt was answered while main read the process list, so
   * the plan may miss its app. The row asks main to switch instead of saving
   * bare, and main refuses if the app now runs.
   */
  promptSettledDuringScan?: boolean
}

/**
 * Result of 'switch-profile-apps' (#879). The apps are named so the toast can
 * say what happened.
 *
 * `closePhaseRan`: the leaving apps were dealt with, so the renderer saves the
 * switch even when a start failed. `changed`: refused before anything closed,
 * because something would now close that the user did not confirm.
 */
export interface ProfileSwitchResult extends LaunchResult {
  closePhaseRan?: boolean
  changed?: boolean
  closed?: string[]
  started?: string[]
  /** `error`: why, as the sentence a Launch shows; absent when Windows did not say. */
  failedToStart?: { name: string; error?: string }[]
  /**
   * Main holds the switch from its close phase until the commit (#987). Present
   * on every reply from that point on. The commit hands it back through
   * `setActiveProfile`; any exit that does not reach the commit gives it back
   * through `releaseProfileSwitch`.
   */
  switchClaim?: string
}

export interface KillResult {
  success: boolean
  message?: string
  error?: string
  closedCount: number
  failedCount: number
  failures: KillFailure[]
  /** See `LaunchResult.strandedConsentPrompts` (#809). */
  strandedConsentPrompts?: number
}

export interface ConfigFileResult {
  success: boolean
  canceled?: boolean
  error?: string
  filePath?: string
}

export interface ConfigImportPreviewEntry {
  key: string
  path?: string
  args?: string
}

export interface ConfigImportPreviewSummary {
  changedKeys: string[]
  gamePaths: ConfigImportPreviewEntry[]
  appPaths: ConfigImportPreviewEntry[]
  trackedProcessPaths: ConfigImportPreviewEntry[]
  customAppArgs: ConfigImportPreviewEntry[]
  gameArgs: ConfigImportPreviewEntry[]
  droppedCount: number
  warnings: string[]
}

export interface ConfigImportPreviewResult extends ConfigFileResult {
  /**
   * Opaque single-use token generated server-side. Must be passed back to
   * `applyImportConfig` or `cancelImportConfig` to complete or discard the
   * pending import. The token expires after 5 minutes.
   */
  token?: string
  summary?: ConfigImportPreviewSummary
}

export interface UpdateAvailability {
  version: string
}

/**
 * Payload for the 'update-error' channel. `isNetworkError` is true when the
 * failure is just a connectivity problem (offline rig) rather than a real
 * updater fault, so the renderer can show a calmer message.
 */
export interface UpdateErrorPayload {
  message: string
  isNetworkError: boolean
}

/**
 * A one-shot notice the main process surfaces to the renderer on startup (e.g.
 * the persisted config was unreadable and had to be reset). Pulled once via
 * getStartupNotice and shown as a toast; the type maps to a toast variant.
 */
export interface StartupNotice {
  type: 'success' | 'warn' | 'error'
  message: string
}

export interface ElectronAPI {
  launchProfile: (gameKey: string) => Promise<LaunchResult>
  relaunchMissingProfile: (gameKey: string) => Promise<LaunchResult>
  getProfileSwitchDiff: (
    gameKey: string,
    fromProfileId: string,
    toProfileId: string
  ) => Promise<ProfileSwitchPreview>
  /**
   * `confirmedEntryIds`: the ids of the plan's `close` and `cancelPrompts` apps
   * the user confirmed, or none when the switch asked nothing (#879).
   */
  switchProfileApps: (
    gameKey: string,
    fromProfileId: string,
    toProfileId: string,
    confirmedEntryIds: string[]
  ) => Promise<ProfileSwitchResult>
  /**
   * Give back the claim a switch's reply carried, when the switch does not
   * reach `setActiveProfile` (#987). Frees only the claim `token` names.
   */
  releaseProfileSwitch: (gameKey: string, token: string) => Promise<void>
  browsePath: (inputId: string) => Promise<BrowsePathResult>
  // The three main-to-renderer push subscriptions. Each registers `cb` for the
  // lifetime of the returned `Unsubscribe` and is consumed by NotifyProvider,
  // which turns the payload into a toast. Documented as a group because what is
  // worth knowing is shared: main pushes these because nobody asked for them, so
  // there is no invoke whose result a caller could read instead.
  /** A launch failed. Payload is validated in the renderer, hence `unknown`. */
  onAppLaunchError: (cb: (data: unknown) => void) => Unsubscribe
  /** A launched app is running under a name SimLauncher cannot match (#402). */
  onProcessNameMismatchWarning: (
    cb: (data: ProcessNameMismatchWarningPayload) => void
  ) => Unsubscribe
  /**
   * How many Windows consent prompts a config change left on screen (#809). The
   * count only; the wording is composed at the surface that shows it, since the
   * tray reports the same number through a native dialog. Only ever pushed above
   * zero, and pushed rather than returned so that no caller of `saveProfile` can
   * drop it by not reading it (#782).
   */
  onStrandedConsentPrompts: (cb: (count: number) => void) => Unsubscribe
  minimize: () => Promise<void>
  maximize: () => Promise<void>
  close: () => Promise<void>
  forceClose: () => Promise<void>
  forceMinimizeToTray: () => Promise<void>
  setRendererDirty: (isDirty: boolean) => Promise<void>
  setPendingMinimizeToTray: (value: boolean | null) => Promise<void>
  onCloseRequested: (cb: (payload: { minimizeMode: boolean }) => void) => Unsubscribe
  restartApp: () => Promise<void>
  onWindowMaximizedChanged: (cb: (isMaximized: boolean) => void) => Unsubscribe
  getRunningApps: () => Promise<RunningApp[]>
  subscribeRunningApps: () => Promise<RunningAppsChangedPayload>
  unsubscribeRunningApps: () => Promise<void>
  onRunningAppsChanged: (cb: (payload: RunningAppsChangedPayload) => void) => Unsubscribe
  killLaunchedApps: (gameKey?: string) => Promise<KillResult>
  /**
   * Main's launch state as it stands now (#987). Read once at mount, after
   * subscribing with `onLaunchStateChanged`; a reply whose `revision` is not
   * newer than a push already applied is stale and must be dropped.
   */
  getLaunchState: () => Promise<MainLaunchState>
  /** Every change to main's launch state, each with a newer `revision` (#987). */
  onLaunchStateChanged: (cb: (state: MainLaunchState) => void) => Unsubscribe
  /** Each start of the apps that wait for the game, by the game watcher (#987). */
  onGameWatcherLaunchResult: (cb: (payload: GameWatcherLaunchResult) => void) => Unsubscribe
  onUpdateAvailable: (cb: (info: UpdateInfo) => void) => Unsubscribe
  onUpdateDownloaded: (cb: (info: UpdateInfo) => void) => Unsubscribe
  onUpdateReadyWhileDirty: (cb: (info: UpdateInfo) => void) => Unsubscribe
  onUpdateNotAvailable: (cb: (info: UpdateInfo) => void) => Unsubscribe
  onUpdateDownloadProgress: (cb: (progress: ProgressInfo) => void) => Unsubscribe
  onUpdateError: (cb: (error: UpdateErrorPayload) => void) => Unsubscribe
  installUpdate: () => Promise<unknown>
  checkForUpdates: () => Promise<unknown>
  getUpdateInfo: () => Promise<UpdateAvailability | null>
  getSettings: () => Promise<Settings>
  /** Game keys whose configured executable no longer resolves on disk (#794). */
  getMissingGamePaths: () => Promise<string[]>
  saveSettings: (patch: Partial<WritableSettings>) => Promise<SaveSettingsResult>
  getProfiles: () => Promise<Record<string, unknown>>
  saveProfile: (gameKey: string, profileSet: unknown) => Promise<SaveProfileResult>
  /**
   * Make `profileId` the game's active profile, changing nothing else in the
   * stored set (#843). The row's profile switch commits through this, with the
   * claim its `switchProfileApps` reply carried, which main then ends (#987).
   */
  setActiveProfile: (
    gameKey: string,
    profileId: string,
    switchClaim?: string
  ) => Promise<SetActiveProfileResult>
  saveProfiles: (profiles: unknown) => Promise<void>
  getMigrationFlags: () => Promise<MigrationFlags>
  setMigrationFlags: (patch: Partial<MigrationFlags>) => Promise<void>
  getOnboardingSeen: () => Promise<boolean>
  setOnboardingSeen: (seen: boolean) => Promise<void>
  onStoreConfigChanged: (cb: (payload: StoreConfigChangePayload) => void) => Unsubscribe
  exportConfig: () => Promise<ConfigFileResult>
  previewImportConfig: () => Promise<ConfigImportPreviewResult>
  applyImportConfig: (token: string) => Promise<ConfigFileResult>
  cancelImportConfig: (token: string) => Promise<ConfigFileResult>
  setZoom: (factor: number) => Promise<void>
  getAssetData: (filename: string) => Promise<string | null>
  getFileIcon: (filePath: string) => Promise<string | null>
  getVersion: () => Promise<string>
  getStartupNotice: () => Promise<StartupNotice | null>
  openLogsFolder: () => Promise<string>
  openExternalUrl: (url: string) => Promise<boolean>
  dismissAppIcon: (
    appPath: string,
    gameKey: string
  ) => Promise<{ success: boolean; error?: string }>
}
