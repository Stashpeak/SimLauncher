import { app, dialog, ipcMain, type OpenDialogOptions } from 'electron'
import crypto from 'crypto'
import fs from 'fs'

import { getHighestReferencedCustomSlot } from '../../shared/domain/slots'
import { getConfigFileDefaultPath, rememberConfigFile } from '../dialogFolders'
import { migrateProfilesToNamedSets } from '../migrator'
import {
  getProfileSwitchLeavingKeys,
  getStoredProfiles,
  hasStoredNamedProfile,
  isStoredProfileSet,
  type StoredProfileSet
} from '../profiles'
import {
  CONFIG_FILE_NAME,
  KNOWN_GAME_KEYS,
  LOCAL_ONLY_STORE_KEYS,
  MAX_CONFIG_IMPORT_BYTES,
  MAX_CUSTOM_SLOTS,
  consumeConfigRecoveryNotice,
  formatConfigRecoveryNotice,
  getDroppedSettingsEntries,
  getSupportedConfigValues,
  getStoredBoolean,
  getStoredStringRecord,
  getStoredZoomFactor,
  preserveRejectedSettingsEntries,
  requireSafeZoomFactor,
  sanitizeImportedConfig,
  sanitizeSettingsPatch,
  store
} from '../store'
import { isRecord, isValidExePath } from '../utils'
import { buildImportPreviewSummary } from './importPreview'
import {
  abortActiveLaunches,
  cancelDepartingHandoffs,
  cancelPendingElevatedHandoffs,
  commitProfileSwitch,
  getProfileSwitchCommitRefusal,
  isLaunchActiveForGame,
  isProfileSwitchActive,
  noteCompanionsChanged,
  publishRunningApps,
  releaseProfileSwitch
} from '../processes'
import { applyTrayVisibility } from '../tray'
import { applyRuntimeConfigSettings, getMainWindow, sendToRenderer } from '../window'

// Channel name is a contract shared with preload/index.ts. Renaming either
// side without updating the other silently breaks store-change notifications.
const STORE_CONFIG_CHANGED_CHANNEL = 'store-config-changed'
const STRANDED_CONSENT_PROMPTS_CHANNEL = 'stranded-consent-prompts'
// 24 bytes → 32-character base64url token, which is unguessable for a
// single-session nonce and fits comfortably in an IPC argument.
const IMPORT_PREVIEW_TOKEN_BYTES = 24
// 5-minute window gives the user time to review the diff UI before confirming;
// after expiry the sanitised config is discarded and re-reading from disk is
// required, preventing stale or swapped files from being silently applied.
const IMPORT_PREVIEW_TTL_MS = 5 * 60 * 1000

// Module-level singleton: only one import can be in-flight at a time.
// Starting a new preview (preview-import-config) always clears any previous
// pending entry first, so concurrent preview requests don't leave orphaned
// tokens that could be applied by a racing apply-import-config call.
let pendingImport: {
  token: string
  filePath: string
  config: Record<string, unknown>
  expiresAt: number
} | null = null

type StoreConfigChangeReason =
  'import-config' | 'save-settings' | 'save-profile' | 'save-profiles' | 'set-migration-flags'

interface StoreConfigChangePayload {
  reason: StoreConfigChangeReason
  keys: string[]
}

function notifyStoreConfigChanged(payload: StoreConfigChangePayload) {
  sendToRenderer(STORE_CONFIG_CHANGED_CHANNEL, payload)
}

/**
 * Tells the user about consent prompts left on screen by elevated handoffs a
 * config change cancelled (#809).
 *
 * PUSHED, not returned, and this is the one place in the codebase where that
 * distinction is load-bearing. The kill results hand their count back to the
 * caller because the caller ASKED to close things and is therefore certain to
 * read the answer. Nobody asks a config write to cancel anything: it is a side
 * effect of the active profile changing, so returning the count means every
 * caller has to know a contract it has no reason to suspect. Four exist for
 * `save-profile` alone (the row dropdown, the editor's save, its delete, its
 * discard-pending restore) and an earlier version returned the count to all four
 * while only the dropdown read it. Because the drain is destructive, the three
 * that ignored it did not merely stay quiet, they consumed the count and
 * destroyed it, leaving the user with a dead consent dialog and no explanation
 * anywhere (Codex P2 on #782). A push cannot be dropped by forgetting to read
 * it, and the sentence is written to stand on its own, so it needs no host toast
 * to be understood.
 */
function reportStrandedConsentPrompts(count: number): void {
  if (count > 0) {
    sendToRenderer(STRANDED_CONSENT_PROMPTS_CHANNEL, count)
  }
}

function clearPendingImport() {
  pendingImport = null
}

async function readAndSanitizeConfig(filePath: string) {
  const stat = await fs.promises.stat(filePath)

  if (stat.size > MAX_CONFIG_IMPORT_BYTES) {
    throw new Error('Config file exceeds the 1 MB size limit.')
  }

  const rawConfig = await fs.promises.readFile(filePath, 'utf8')
  const parsedConfig: unknown = JSON.parse(rawConfig)
  if (!isRecord(parsedConfig)) {
    throw new Error('Config file must contain a JSON object.')
  }
  const supportedConfig = sanitizeImportedConfig(parsedConfig)
  const summary = buildImportPreviewSummary(parsedConfig, supportedConfig)

  return { supportedConfig, summary }
}

/**
 * Atomically replaces the entire store with `supportedConfig`. On failure the
 * pre-import snapshot is restored so the app is never left in a half-written
 * state. Runtime settings (zoom, tray) are re-applied in both branches so the
 * window and tray remain consistent with whatever store state ends up active.
 *
 * The wildcard `keys: ['*']` signals the renderer to treat all settings as
 * potentially dirty rather than surgically diffing individual keys.
 */
function applySanitizedConfig(supportedConfig: Record<string, unknown>) {
  const snapshot = { ...store.store }

  try {
    store.clear()
    setStoreEntries(supportedConfig)
    // Import replaces the whole store; carry local-only UX flags (e.g.
    // onboardingSeen) over from the snapshot so they don't reset on import. #641
    for (const key of LOCAL_ONLY_STORE_KEYS) {
      if (key in snapshot) store.set(key, snapshot[key])
    }
    migrateProfilesToNamedSets()
    applyRuntimeConfigSettings()
    applyTrayVisibility(store.get('showTrayIcon') !== false)
    // An import is the user replacing their configuration wholesale, so any
    // pending elevated handoff is now waiting on a profile that may not exist
    // any more. Approving its prompt afterwards would start a companion from
    // the config they just replaced (Codex P2 on #842).
    //
    // Cancels ALL of them rather than diffing, and that is a different rule from
    // `save-profile` on purpose. There the outgoing and incoming profiles are
    // two known sets, so a leaving diff is well defined; here every game's
    // profiles changed at once and there is no "the profile being left". Same
    // reasoning that keeps `killLaunchedApps` game-wide for "close everything".
    // The cost of over-cancelling is a prompt the user must re-trigger; the cost
    // of under-cancelling is an app from a config that no longer exists.
    //
    // Deliberately AFTER the writes and the migrate: anything above throwing
    // restores the old config, and cancelling a prompt that is still valid for
    // the restored config would be the worse mistake.
    //
    // Every game's sequence stops and every pending host dies, game exes and
    // untracked profiles included, because an import replaces every game's
    // config at once (CodeRabbit on #842). The abort alone would kill nothing:
    // it only stops the sequences (#873).
    abortActiveLaunches()
    reportStrandedConsentPrompts(cancelPendingElevatedHandoffs())
    notifyStoreConfigChanged({ reason: 'import-config', keys: ['*'] })
    // An import replaces every profile, so it can turn tracking on or off for
    // any of them (#591). Both branches publish, because a rollback restores a
    // different set of profiles than the one that was briefly live.
    publishRunningApps('config').catch((err) => {
      console.error('Failed to publish running apps after a profile change:', err)
    })
  } catch (err) {
    store.clear()
    setStoreEntries(snapshot)
    applyRuntimeConfigSettings()
    applyTrayVisibility(store.get('showTrayIcon') !== false)
    publishRunningApps('config').catch((err) => {
      console.error('Failed to publish running apps after a profile change:', err)
    })
    throw err
  }
}

// Shared by 'get-settings' and 'save-settings' so the latter can hand the
// renderer the actual on-disk truth to re-baseline from, rather than the
// renderer's own (possibly-rejected) copy of what it tried to save. #669
function getPersistedSettings() {
  return {
    appPaths: store.get('appPaths'),
    gamePaths: store.get('gamePaths'),
    appNames: store.get('appNames'),
    appArgs: store.get('appArgs'),
    customSlots: store.get('customSlots'),
    accentPreset: store.get('accentPreset'),
    accentCustom: store.get('accentCustom'),
    accentBgTint: store.get('accentBgTint'),
    themeMode: store.get('themeMode'),
    focusActiveTitle: store.get('focusActiveTitle'),
    launchDelayMs: store.get('launchDelayMs'),
    startWithWindows: store.get('startWithWindows'),
    startMinimized: store.get('startMinimized'),
    minimizeToTray: store.get('minimizeToTray'),
    showTrayIcon: store.get('showTrayIcon'),
    autoCheckUpdates: store.get('autoCheckUpdates'),
    gracefulCloseEnabled: store.get('gracefulCloseEnabled'),
    zoomFactor: getStoredZoomFactor()
  }
}

function setStoreEntries(values: Record<string, unknown>) {
  Object.entries(values).forEach(([key, value]) => {
    store.set(key, value)
  })
}

function getSanitizedProfileSet(gameKey: string, profileSet: unknown) {
  if (!KNOWN_GAME_KEYS.has(gameKey) || !isStoredProfileSet(profileSet)) {
    return undefined
  }

  const storedCustomSlots = store.get('customSlots')
  const baseSlots =
    typeof storedCustomSlots === 'number' && Number.isFinite(storedCustomSlots)
      ? storedCustomSlots
      : 1
  // Widen the allowed slot count so a profile saved in parallel with a
  // customSlots increase isn't silently stripped before save-settings lands.
  // For example, if the renderer increments customSlots and saves the profile
  // in the same batch, the profile IPC arrives before save-settings; without
  // this expansion the new slot IDs would be filtered out as out-of-range.
  const effectiveCustomSlots = Math.min(
    MAX_CUSTOM_SLOTS,
    Math.max(baseSlots, getHighestReferencedCustomSlot(profileSet))
  )

  const supportedConfig = getSupportedConfigValues({
    customSlots: effectiveCustomSlots,
    profiles: { [gameKey]: profileSet }
  })
  const profiles = supportedConfig.profiles

  if (!isRecord(profiles)) {
    return undefined
  }

  const sanitizedProfileSet = profiles[gameKey]
  return isStoredProfileSet(sanitizedProfileSet) ? sanitizedProfileSet : undefined
}

function getSanitizedProfileRecord(profiles: unknown) {
  if (!isRecord(profiles)) {
    return undefined
  }

  const safeProfiles: Record<string, StoredProfileSet> = {}

  Object.entries(profiles).forEach(([gameKey, profileSet]) => {
    const sanitizedProfileSet = getSanitizedProfileSet(gameKey, profileSet)

    if (sanitizedProfileSet) {
      safeProfiles[gameKey] = sanitizedProfileSet
    }
  })

  return Object.keys(safeProfiles).length > 0 ? safeProfiles : undefined
}

/**
 * For `save-profiles`: put back each game's stored `activeProfileId` wherever
 * it still names a profile in the incoming set (#843). Mutates `incoming`,
 * which is the handler's own sanitized copy.
 */
function keepStoredActiveProfileIds(incoming: Record<string, StoredProfileSet>): void {
  const stored = store.get('profiles')
  if (!isRecord(stored)) return
  for (const [gameKey, profileSet] of Object.entries(incoming)) {
    const storedSet = stored[gameKey]
    if (!isStoredProfileSet(storedSet)) continue
    const storedId = storedSet.activeProfileId
    if (profileSet.profiles.some((profile) => isRecord(profile) && profile.id === storedId)) {
      incoming[gameKey] = { ...profileSet, activeProfileId: storedId }
    }
  }
}

// Worded for every caller, so none has to compose its own: the row's switch
// shows it as is, the editor's save and delete put what did not happen first.
const LAUNCH_ACTIVE_PROFILE_ERROR =
  'The game is still launching, so its profile cannot change yet. Try again when it finishes.'
const SWITCH_ACTIVE_PROFILE_ERROR =
  "This game's profile switch is still finishing, so its active profile cannot change yet. Try again in a moment."

type ProfileCommit = { success: true } | { success: false; reason: 'launch-active'; error: string }

/**
 * The one write behind `save-profile` and `set-active-profile`, so the two
 * cannot disagree about what a departure does (#843).
 *
 * A departure while this game's launch is in flight is refused and writes
 * nothing. It used to go through and stop the whole sequence, including the
 * entries the incoming profile keeps, so the game never started (#843). The
 * renderer refuses it first, but its lock is renderer state that a reload or a
 * list remount resets, so this is the check that cannot be talked past.
 *
 * Only this game's sequence, and no settle window. Main's window is one value
 * for the whole process (spawn.ts), so refusing on it would refuse every other
 * game's switch, which #875 decision 9 item 4 rules out. And the row's own
 * switch arms it, so it would refuse the commit of the switch that armed it:
 * apps moved, profile unchanged (#879 decision 5). The renderer refuses the
 * window instead.
 *
 * Synchronous from the read to the write. electron-store writes synchronously,
 * so nothing else in main can write profiles in between.
 *
 * `afterWrite` runs right after the write and before anything is published:
 * the row's switch ends its claim there (#840).
 */
function commitProfileSet(
  gameKey: string,
  profileSet: StoredProfileSet,
  reportStranded: (count: number) => void = reportStrandedConsentPrompts,
  afterWrite?: () => void
): ProfileCommit {
  // Computed BEFORE the write, because the outgoing side only exists on disk
  // until the write below replaces it.
  const leavingKeys = getProfileSwitchLeavingKeys(gameKey, profileSet)
  // `leavingKeys` is empty for anything that is not a departure: an edit of
  // the profile already active, or a switch to one that enables everything
  // the outgoing one did. Neither stops the launch, so neither is refused.
  if (leavingKeys.length > 0 && isLaunchActiveForGame(gameKey)) {
    return { success: false, reason: 'launch-active', error: LAUNCH_ACTIVE_PROFILE_ERROR }
  }
  const storedProfiles = store.get('profiles')
  const profiles = isRecord(storedProfiles) ? storedProfiles : {}
  profiles[gameKey] = profileSet
  store.set('profiles', profiles)
  afterWrite?.()
  // A pending UAC handoff has never started, so it is in no tasklist snapshot,
  // so `switch-profile-apps` can never see it through its kill phase. And the
  // renderer often does not reach that handler at all, because it gates the
  // whole IPC on a diff the handoff contributes zero to (GameRow) and falls
  // through to this save instead. Approving the old prompt afterwards then
  // starts a companion belonging to a profile the user has already left
  // (#782).
  //
  // Here as well as in the switch handler because THIS is the call the
  // renderer cannot skip: every switch commits here, whether or not it called
  // the switch. Scoped to the leaving slots, so a plain profile edit (same
  // `activeProfileId`) cancels nothing, and a switch never touches a prompt
  // for an app the incoming profile also enables. A switch that already
  // cancelled them leaves nothing here to cancel twice.
  //
  // Matched by SLOT KEY, not path. Two slots can point at one exe (#357), so
  // a path match would cancel the retained slot's prompt alongside the
  // leaving one (CodeRabbit on #782). And the registry stores the path as
  // launched while the leaving set comes from the CURRENT config, so a path
  // edited in Settings while its prompt is unanswered would make the two
  // disagree and the handoff outlive the switch (Codex P2 on #842).
  //
  // Killing a host does NOT remove its consent prompt, so the count of those
  // killed goes to the renderer, which explains the dead dialog (#809). Pushed,
  // unless the caller says it reports the count itself.
  reportStranded(cancelDepartingHandoffs(gameKey, leavingKeys))
  notifyStoreConfigChanged({ reason: 'save-profile', keys: ['profiles'] })
  // Republish so a tracking toggle takes effect on save rather than on the
  // next poll (#591). Saving a profile changes which processes are surfaced
  // at all, and the tasklist scan is the only other thing that would notice,
  // up to 12s later on the SLOW cadence. This is also what finally gives the
  // 'config' change reason a producer; it has been declared and unused.
  //
  // The row's switch relies on this too: the end of `switch-profile-apps`
  // skips its own publish on a switch, because the store still names the
  // outgoing profile until this commit (spawn.ts).
  publishRunningApps('config').catch((err) => {
    console.error('Failed to publish running apps after a profile change:', err)
  })
  return { success: true }
}

/**
 * `set-active-profile` without its argument check. Ends the switch's claim
 * when it writes; a refusal leaves that to the handler.
 */
function setActiveProfile(gameKey: string, profileId: string, switchClaim: string | undefined) {
  const storedEntry = getStoredProfiles()[gameKey]
  const storedSet = isStoredProfileSet(storedEntry) ? storedEntry : undefined
  // Checked before anything is written or cancelled (Astra on #1176): a commit
  // that is not the game's current switch writes nothing, see
  // `getProfileSwitchCommitRefusal`. The row shows `error` as its toast.
  const staleCommitError = getProfileSwitchCommitRefusal(gameKey, switchClaim, profileId)
  if (staleCommitError) {
    return {
      success: false,
      reason: 'switch-superseded' as const,
      error: staleCommitError,
      profileSet: storedSet
    }
  }
  // A profile deleted after the menu was drawn gets nothing written. Falling
  // back to another one would switch to a profile the user never picked.
  const nextSet =
    storedSet && hasStoredNamedProfile(gameKey, profileId)
      ? getSanitizedProfileSet(gameKey, { ...storedSet, activeProfileId: profileId })
      : undefined
  if (!nextSet) {
    return { success: false, reason: 'profile-missing' as const, profileSet: storedSet }
  }
  // Returned rather than pushed. The switch's own toast says it, so a screen
  // reader hears one announcement: a pushed toast is a second write to the
  // same live region, and only the last one is read (#879). This handler has
  // one caller, which reads it.
  let strandedConsentPrompts = 0
  // The claim ends between the write and the publish (Astra on #1176). The
  // publish reconciles synchronously and skips a game whose claim is held, so
  // ending it afterwards left a switch to a profile with tracking off holding
  // the records of the profile it left, and a later Close Apps closed an app
  // of an untracked profile (#591). Quiet: the publish that follows is the
  // republish.
  const commit = commitProfileSet(
    gameKey,
    nextSet,
    (count) => {
      strandedConsentPrompts = count
    },
    switchClaim === undefined ? undefined : () => commitProfileSwitch(gameKey, switchClaim)
  )
  return {
    ...commit,
    profileSet: commit.success ? nextSet : storedSet,
    ...(strandedConsentPrompts > 0 ? { strandedConsentPrompts } : {})
  }
}

export function registerConfigHandlers(): void {
  // export-config: writes only the sanitised subset of the store (via
  // getSupportedConfigValues) so internal migration flags and transient keys
  // are never leaked into exported files.
  ipcMain.handle('export-config', async () => {
    try {
      const options = {
        title: 'Export SimLauncher Config',
        defaultPath: CONFIG_FILE_NAME,
        filters: [{ name: 'JSON Files', extensions: ['json'] }]
      }
      const mainWindow = getMainWindow()
      const result = mainWindow
        ? await dialog.showSaveDialog(mainWindow, options)
        : await dialog.showSaveDialog(options)

      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true }
      }
      // The bare file name above leaves the folder to Windows, as on Electron
      // 42; this only lets the next import open where the export went (#907).
      rememberConfigFile(result.filePath)

      await fs.promises.writeFile(
        result.filePath,
        JSON.stringify(getSupportedConfigValues(store.store), null, 2),
        'utf8'
      )
      return { success: true, filePath: result.filePath }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('Failed to export config:', err)
      return { success: false, error: message }
    }
  })

  // preview-import-config → apply-import-config two-step:
  // The preview step sanitises the file and stores a short-lived token so the
  // apply step can verify it is confirming the exact config the user reviewed
  // (not a different file that was swapped in on disk between the two calls).
  // cancel-import-config lets the renderer explicitly discard the pending entry
  // rather than waiting for the TTL, e.g. when the user closes the diff dialog.
  ipcMain.handle('preview-import-config', async () => {
    try {
      clearPendingImport()
      // Without a defaultPath, Electron 43 and later open Downloads (#907).
      const defaultPath = await getConfigFileDefaultPath()
      const options: OpenDialogOptions = {
        title: 'Import SimLauncher Config',
        ...(defaultPath ? { defaultPath } : {}),
        properties: ['openFile'],
        filters: [{ name: 'JSON Files', extensions: ['json'] }]
      }
      const mainWindow = getMainWindow()
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options)

      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, canceled: true }
      }

      const filePath = result.filePaths[0]
      rememberConfigFile(filePath)
      const { supportedConfig, summary } = await readAndSanitizeConfig(filePath)
      const token = crypto.randomBytes(IMPORT_PREVIEW_TOKEN_BYTES).toString('base64url')
      pendingImport = {
        token,
        filePath,
        config: supportedConfig,
        expiresAt: Date.now() + IMPORT_PREVIEW_TTL_MS
      }

      return { success: true, token, filePath, summary }
    } catch (err) {
      clearPendingImport()
      const message = err instanceof Error ? err.message : String(err)
      console.error('Failed to preview config import:', err)
      return { success: false, error: message }
    }
  })

  ipcMain.handle('apply-import-config', async (_event, token: unknown) => {
    try {
      if (typeof token !== 'string' || !pendingImport || pendingImport.token !== token) {
        return { success: false, error: 'Import preview expired or is no longer valid.' }
      }

      if (Date.now() > pendingImport.expiresAt) {
        clearPendingImport()
        return { success: false, error: 'Import preview expired. Please choose the config again.' }
      }

      const { filePath, config } = pendingImport
      clearPendingImport()
      applySanitizedConfig(config)

      return { success: true, filePath }
    } catch (err) {
      clearPendingImport()
      const message = err instanceof Error ? err.message : String(err)
      console.error('Failed to apply config import:', err)
      return { success: false, error: message }
    }
  })

  ipcMain.handle('cancel-import-config', async (_event, token: unknown) => {
    if (typeof token === 'string' && pendingImport?.token === token) {
      clearPendingImport()
    }

    return { success: true }
  })

  ipcMain.handle('get-version', () => {
    return app.getVersion()
  })

  ipcMain.handle('get-startup-notice', () => {
    const notice = consumeConfigRecoveryNotice()
    return notice ? formatConfigRecoveryNotice(notice) : null
  })

  ipcMain.handle('set-zoom', (_event, factor: unknown) => {
    const zoomFactor = requireSafeZoomFactor(factor)
    const webContents = getMainWindow()?.webContents
    if (!webContents) return
    // Skip same-value calls: re-setting the current zoom on a still-hidden
    // window suppresses 'ready-to-show' on Electron 42 (#382), and the
    // renderer's boot-time set-zoom is always same-value (both sides read the
    // same store).
    if (Math.abs(webContents.getZoomFactor() - zoomFactor) < 0.001) return
    webContents.setZoomFactor(zoomFactor)
  })

  ipcMain.handle('get-settings', () => {
    return getPersistedSettings()
  })

  /**
   * Game keys whose configured executable no longer resolves on disk (#794).
   *
   * Deliberately a one-shot query rather than a field on the running-apps
   * payload. The filesystem cost is not the reason — the scan already calls
   * `isValidExePath` on every configured game path each tick, in
   * `getProfileTrackablePaths` and again over `gamePaths` — the CADENCE is.
   * Anything the renderer draws has to join `normalizeRunningAppsSnapshot`, so
   * a path that flaps (a share reconnecting, a drive spinning up, an antivirus
   * holding the file) would publish and re-render the row every 2 seconds. This
   * is config state answered on a settled cadence, on a channel that carries
   * process state.
   *
   * A blank or unset path answers "not missing". Those rows are not rendered at
   * all (GameList keeps only games with a truthy `gamePaths` entry), and saying
   * a game is missing because it was never configured is wrong in the one
   * direction that sends the user looking for a file that was never there.
   */
  ipcMain.handle('get-missing-game-paths', () => {
    const gamePaths = getStoredStringRecord('gamePaths')

    return Object.entries(gamePaths)
      .filter(([, gamePath]) => gamePath.trim().length > 0 && !isValidExePath(gamePath))
      .map(([gameKey]) => gameKey)
  })

  ipcMain.handle('save-settings', (_event, patch: unknown) => {
    if (!isRecord(patch)) return { settings: getPersistedSettings(), dropped: [] }

    const dropped = getDroppedSettingsEntries(patch)
    // The sanitized patch REPLACES each dictionary, so a rejected key would be
    // erased from disk while the renderer says "Not saved". Keep the stored
    // value for exactly the rejected entries, before the write reads it. #806
    const safe = preserveRejectedSettingsEntries(sanitizeSettingsPatch(patch), dropped)
    const changedKeys = Object.keys(safe)
    if (changedKeys.length > 0) {
      setStoreEntries(safe)
      // A new path can point at an app that already runs, and no publish follows
      // this save to say so (#883). Every Settings save carries the paths, so
      // there is no telling here whether one changed.
      noteCompanionsChanged()
      if (changedKeys.includes('showTrayIcon')) {
        applyTrayVisibility(store.get('showTrayIcon') !== false)
      }
      // Applied on SAVE, not on toggle (#676). The renderer used to write this
      // straight to the OS when the switch moved, so a Discard left an HKCU Run
      // entry behind that contradicted both the UI and the store until the next
      // app start re-applied it (window.ts). Read back through getStoredBoolean
      // rather than trusting the patch, so this is the same spelling as the two
      // startup call sites and cannot drift from what was actually persisted.
      //
      // The OS write must not be able to fail the save. The store is the source
      // of truth and window.ts re-applies it from there on every window
      // creation, so a failed write converges on the next app start; that repair
      // path is exactly why this bug was one unexpected boot rather than a
      // permanent one. Letting it reject instead would report "failed to save"
      // for a patch that did persist, and leave the renderer dirty against a
      // store that already agrees with it (CodeRabbit on #831).
      if (changedKeys.includes('startWithWindows')) {
        try {
          app.setLoginItemSettings({ openAtLogin: getStoredBoolean('startWithWindows') })
        } catch (err) {
          console.error('Failed to apply the login item setting:', err)
        }
      }
      notifyStoreConfigChanged({ reason: 'save-settings', keys: changedKeys })
    }

    // The renderer re-baselines from `settings` (the actual on-disk truth)
    // rather than its own pre-save copy, so entries the sanitizer rejected
    // above are never silently re-shown as saved. #669
    return { settings: getPersistedSettings(), dropped }
  })

  ipcMain.handle('get-profiles', () => {
    return store.get('profiles')
  })

  // Invalid input still answers `undefined`, which every caller treats as a
  // write that went through, as before #843: a renderer that sends a malformed
  // set has nothing useful to tell the user either way.
  ipcMain.handle('save-profile', (_event, gameKey: unknown, profileSet: unknown) => {
    if (typeof gameKey !== 'string' || !gameKey) return
    const sanitizedProfileSet = getSanitizedProfileSet(gameKey, profileSet)
    if (!sanitizedProfileSet) return
    // While a switch of the game runs or is held, from its registration to its
    // commit, nothing else changes its active profile (Astra on #1176, #1178):
    // the switch's commit lands afterwards and would overwrite the choice, as
    // it did for a profile created and made active, or deleted with another
    // put in its place, in a row that remounted mid-switch. An edit or a
    // rename keeps the active id and goes through, and so does anything
    // during an ordinary launch.
    if (isProfileSwitchActive(gameKey)) {
      const stored = getStoredProfiles()[gameKey]
      const storedActiveId = isStoredProfileSet(stored) ? stored.activeProfileId : undefined
      if (sanitizedProfileSet.activeProfileId !== storedActiveId) {
        return { success: false, reason: 'switch-active', error: SWITCH_ACTIVE_PROFILE_ERROR }
      }
    }
    return commitProfileSet(gameKey, sanitizedProfileSet)
  })

  // The row's switch commits through this rather than `save-profile` (#843,
  // #1130). It used to save the whole set it had read before
  // `switch-profile-apps`, which can run for seconds, so an editor rename, a
  // delete or a Settings slot shift that landed in between was overwritten by
  // the old copy. This changes the stored `activeProfileId` and nothing else.
  //
  // Every reply carries the set as stored, so the row redraws from what is on
  // disk without a second read that could race another write.
  ipcMain.handle(
    'set-active-profile',
    (_event, gameKey: unknown, profileId: unknown, switchClaim: unknown) => {
      if (typeof gameKey !== 'string' || typeof profileId !== 'string') {
        return { success: false, reason: 'profile-missing' }
      }
      const token = typeof switchClaim === 'string' ? switchClaim : undefined
      const reply = setActiveProfile(gameKey, profileId, token)
      // The switch's claim ends here whatever the answer (#987 criterion 3,
      // #840): after this handler the store is the truth for the game, written
      // or not, and a refusal that kept the claim would hold the game while the
      // row has already given up. A commit ended it during its write; a refusal
      // ends it here and republishes, since the scan drew the incoming profile
      // and the store kept the old one. Synchronous with the answer, so nothing
      // in main sees the claim and the store disagree.
      //
      // Only the claim this commit's switch took, named by its token: a commit
      // that arrives after its claim ended and a newer switch claimed the game
      // must not end that one's claim. A commit with no token (a switch with
      // nothing to move never claims) ends none.
      if (!reply.success && token !== undefined) releaseProfileSwitch(gameKey, token)
      return reply
    }
  )

  ipcMain.handle('save-profiles', (_event, profiles: unknown) => {
    const sanitizedProfiles = getSanitizedProfileRecord(profiles)
    if (!sanitizedProfiles) return
    // Settings never chooses an active profile, but the copy it writes back can
    // name an old one: a switch that finished while Settings held a custom-slot
    // removal, which stops it refreshing that copy (#843, #1131). Writing the
    // copy's id would undo the switch, and could stop a launch or kill prompts
    // the profile now active still needs. So the stored id wins while it still
    // names a profile in the copy, and it is swapped in before the leaving keys
    // below are computed from it.
    //
    // Nothing is refused here, unlike `save-profile`. Refusing the whole write
    // would drop a slot removal's renumbering of every game's profiles, which
    // has to land together with the slot change Settings saves beside it. What
    // is left is a copy that no longer has the stored active profile at all,
    // which is still a departure and still stops a launch in flight: rare, and
    // the lesser harm than profiles pointing at the wrong slots.
    keepStoredActiveProfileIds(sanitizedProfiles)
    // The same departure rule as save-profile, per game, so the two writes
    // cannot disagree about a pending prompt again (#841). A write that moves
    // no `activeProfileId`, which is what an ordinary Settings save is, leaves
    // nothing leaving and cancels nothing. Computed before the write, for the
    // same reason as there.
    const leavingByGame = Object.entries(sanitizedProfiles).map(
      ([gameKey, profileSet]) =>
        [gameKey, getProfileSwitchLeavingKeys(gameKey, profileSet)] as const
    )
    store.set('profiles', sanitizedProfiles)
    reportStrandedConsentPrompts(
      leavingByGame.reduce(
        (killed, [gameKey, leavingKeys]) => killed + cancelDepartingHandoffs(gameKey, leavingKeys),
        0
      )
    )
    notifyStoreConfigChanged({ reason: 'save-profiles', keys: ['profiles'] })
    // Same reason as save-profile above: this is the bulk write, so it can
    // change tracking for several games at once.
    publishRunningApps('config').catch((err) => {
      console.error('Failed to publish running apps after a profile change:', err)
    })
  })

  ipcMain.handle('get-migration-flags', () => {
    return {
      migrated: store.get('migrated'),
      profileUtilityOrderMigrated: store.get('profileUtilityOrderMigrated'),
      profileSetsMigrated: store.get('profileSetsMigrated')
    }
  })

  // Migration flags are set by the renderer after it completes one-time data
  // migrations. The allowlist here prevents the renderer from writing arbitrary
  // store keys through this channel.
  ipcMain.handle('set-migration-flags', (_event, patch: unknown) => {
    if (!isRecord(patch)) return
    const MIGRATION_KEYS = [
      'migrated',
      'profileUtilityOrderMigrated',
      'profileSetsMigrated'
    ] as const
    const safe: Record<string, boolean> = {}
    for (const key of MIGRATION_KEYS) {
      if (key in patch && typeof patch[key] === 'boolean') safe[key] = patch[key] as boolean
    }
    const changedKeys = Object.keys(safe)
    if (changedKeys.length > 0) {
      setStoreEntries(safe)
      notifyStoreConfigChanged({ reason: 'set-migration-flags', keys: changedKeys })
    }
  })

  // onboardingSeen is a LOCAL-only UX flag: the first-run onboarding modal is
  // shown once, then this is set so it never reappears. Kept out of the config
  // export/import surface (not in EXPECTED_CONFIG_KEYS) so it never travels
  // between machines. No store-config-changed broadcast is needed: the modal
  // manages its own dismissal via renderer state. #641
  ipcMain.handle('get-onboarding-seen', () => {
    return store.get('onboardingSeen')
  })

  ipcMain.handle('set-onboarding-seen', (_event, seen: unknown) => {
    if (typeof seen !== 'boolean') return
    store.set('onboardingSeen', seen)
  })
}
