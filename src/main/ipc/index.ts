import { initLaunchState } from '../processes'
import { registerUpdaterHandlers } from '../updater'
import { registerWindowHandlers, sendToRenderer } from '../window'
import { registerConfigHandlers } from './config'
import { registerContextMenuHandlers } from './context-menu'
import { registerIconHandlers } from './icons'
import { registerLaunchHandlers } from './launch'
import { registerSystemHandlers } from './system'

/**
 * Registers all ipcMain handlers for the application. Must be called once
 * during app initialisation, before the renderer is loaded.
 *
 * Ordering note: the individual register* calls are independent of each other
 * and may be reordered freely — none of them depend on another group being
 * registered first. The updater and main's launch state are passed
 * `sendToRenderer` rather than importing it directly so they stay decoupled
 * from the window module at the handler level.
 */
export function registerHandlers(): void {
  registerConfigHandlers()
  registerLaunchHandlers()
  registerIconHandlers()
  registerContextMenuHandlers()
  registerWindowHandlers()
  registerSystemHandlers()
  registerUpdaterHandlers(sendToRenderer)
  initLaunchState(sendToRenderer)
}
