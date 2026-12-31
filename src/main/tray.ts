import { Menu, nativeImage, Tray, type MenuItem } from 'electron'

const CLOSE_APPS_ITEM_ID = 'close-apps'

let tray: Tray | null = null
let closeAppsItem: MenuItem | null = null
let trayOptions: CreateTrayOptions | null = null

interface CreateTrayOptions {
  getIconPath: () => string
  showMainWindow: () => void
  quitApp: () => void
  // Close every running companion app across all profiles (the game is left
  // alone). Still decides at click time what there is to close, showing an info
  // dialog when it was nothing. Fired from the tray menu, so it may run with no
  // visible window.
  closeApps: () => void
  // Whether closeApps would do anything now; the item is dimmed when not (#883).
  // Asked when a tray is created and on every `refreshTrayCloseApps`, never on a
  // timer.
  isCloseAppsAvailable: () => boolean
}

// Store the wiring once at startup so the tray can be (re)created later without
// re-passing dependencies from index.ts.
export function configureTray(options: CreateTrayOptions): void {
  trayOptions = options
}

function buildContextMenu(options: CreateTrayOptions): Menu {
  const menu = Menu.buildFromTemplate([
    { label: 'Show SimLauncher', click: options.showMainWindow },
    { type: 'separator' },
    {
      id: CLOSE_APPS_ITEM_ID,
      label: 'Close Apps',
      enabled: options.isCloseAppsAvailable(),
      click: () => options.closeApps()
    },
    { type: 'separator' },
    { label: 'Quit', click: () => options.quitApp() }
  ])
  closeAppsItem = menu.getMenuItemById(CLOSE_APPS_ITEM_ID)
  return menu
}

/**
 * Dims or enables Close Apps to match the current answer. Without a tray it does
 * nothing: the next one asks when it is created.
 *
 * It sets the item of the attached menu rather than building a new menu, because
 * on Windows the menu reads each item's `enabled` every time it opens. Only Linux
 * needs `setContextMenu` called again, and SimLauncher ships for Windows only.
 */
export function refreshTrayCloseApps(): void {
  if (closeAppsItem && trayOptions) {
    closeAppsItem.enabled = trayOptions.isCloseAppsAvailable()
  }
}

export function createTray(): void {
  // Guard against double-creation (e.g. applyTrayVisibility called twice) and
  // against being called before configureTray() wires the dependencies.
  if (tray || !trayOptions) return
  const icon = nativeImage.createFromPath(trayOptions.getIconPath())
  tray = new Tray(icon)
  tray.setToolTip('SimLauncher')
  tray.setContextMenu(buildContextMenu(trayOptions))
  // Both events are bound because Windows fires 'click' on a single left-click
  // and 'double-click' on a rapid second click. Without the double-click
  // binding the second click does nothing, making the tray feel unresponsive
  // when users habitually double-click system tray icons.
  tray.on('click', trayOptions.showMainWindow)
  tray.on('double-click', trayOptions.showMainWindow)
}

export function destroyTray(): void {
  if (tray) {
    tray.destroy()
    tray = null
    closeAppsItem = null
  }
}

/** The tray and its Close Apps item as they stand, for the debug snapshot (#867). */
export function describeTray() {
  return { exists: tray !== null, closeAppsEnabled: closeAppsItem?.enabled ?? null }
}

// Create or destroy the tray to match the persisted preference.
export function applyTrayVisibility(visible: boolean): void {
  if (visible) createTray()
  else destroyTray()
}
