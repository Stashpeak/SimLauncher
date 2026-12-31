import { app, dialog } from 'electron'

import { setIsQuitting } from './app-state'
import { closeAppsFromTray } from './closeApps'
import { installDebugStateHook } from './debugState'
import { installMainProcessErrorLogging, writeMainErrorLog } from './errorLog'
import { registerHandlers } from './ipc'
import { migrateProfilesToNamedSets } from './migrator'
import {
  initAutoClose,
  initCloseAppsAvailability,
  initGameWatcher,
  isCloseAppsAvailable
} from './processes'
import { registerContentSecurityPolicy } from './security'
import { store } from './store'
import { configureTray, createTray, refreshTrayCloseApps } from './tray'
import {
  createWindow,
  getAppIconPath,
  getMainWindow,
  sendToRenderer,
  showMainWindow
} from './window'

// Register crash logging first, before any other main-process work, so an early
// failure (lock acquisition, store build, boot) still leaves a diagnostic trail.
installMainProcessErrorLogging()

// Prevent multiple instances: the first instance acquires the lock; any
// subsequent launch is redirected to focus the already-running window.
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  // This is a second (or later) instance — quit immediately so the user sees
  // the existing window pop to the front instead of a duplicate starting up.
  app.quit()
} else {
  // First instance: listen for future launch attempts and bring our window
  // to the foreground when they occur.
  app.on('second-instance', () => {
    showMainWindow()
  })

  app.on('before-quit', () => {
    // Covers system-level quit paths (OS shutdown, taskbar close-all, etc.) that
    // bypass the window 'close' handler, ensuring the close interceptor in
    // window.ts doesn't swallow the quit.
    setIsQuitting(true)
  })

  app
    .whenReady()
    .then(() => {
      registerContentSecurityPolicy()
      try {
        migrateProfilesToNamedSets()
      } catch (error) {
        // A malformed legacy profile must not brick boot. migrateProfilesToNamedSets
        // throws so config import can roll back, but at startup there is no snapshot
        // to restore: every store write lands only after the migrated shape is fully
        // built, so a throw leaves the original profiles untouched and the migrated
        // flags unset, and a future launch retries against the original data.
        console.error('Profile migration failed; leaving stored profiles unchanged.', error)
      }
      registerHandlers()
      // Registers an observer on the process scan (#204). Cheap and inert until
      // some profile opts in, and registered here rather than at import time so
      // it cannot observe anything before the migration above has settled the
      // profile shape it reads.
      initAutoClose()
      // The same scan observer seam, for the same reason (#987). The window is
      // looked up when a race starts, not now: it does not exist yet, and it
      // can be recreated.
      initGameWatcher({
        getSender: () => getMainWindow()?.webContents ?? null,
        send: (channel, payload) => sendToRenderer(channel, payload)
      })
      // Before the tray exists, and for as long as the app runs: the tray can be
      // turned off and on again, and each new one asks for the answer itself.
      initCloseAppsAvailability(refreshTrayCloseApps)
      // Only with `--inspect`; a normal start publishes nothing (#867).
      installDebugStateHook()
      configureTray({
        getIconPath: getAppIconPath,
        showMainWindow,
        quitApp: () => {
          // Set isQuitting before app.quit() so the window 'close' interceptor
          // does not cancel the quit triggered from the tray menu. The
          // 'before-quit' event fires after app.quit() is called, which would be
          // too late if the interceptor runs first.
          setIsQuitting(true)
          app.quit()
        },
        // Fire-and-forget: closeAppsFromTray shows its own dialogs and handles
        // its own errors, and Electron menu click handlers ignore the promise.
        closeApps: () => {
          void closeAppsFromTray()
        },
        isCloseAppsAvailable
      })
      if (store.get('showTrayIcon') !== false) {
        createTray()
      }
      createWindow()
    })
    .catch((error) => {
      // A rejection while bringing up handlers/tray/window must NOT be left to the
      // global unhandledRejection logger, which logs and keeps the process alive:
      // that would leave this first instance holding the single-instance lock with
      // no usable window, and later launches would be routed to the broken process
      // (the user would have to kill it manually). Log, tell the user, and exit so
      // the lock is released and a relaunch can start cleanly.
      writeMainErrorLog('bootFailure', error)
      console.error('SimLauncher failed to start:', error)
      dialog.showErrorBox(
        'SimLauncher failed to start',
        error instanceof Error ? error.message : String(error)
      )
      app.exit(1)
    })
}
