import { vi } from 'vitest'

type MockIpcHandler = (...args: unknown[]) => unknown | Promise<unknown>
type MockEventHandler = (...args: unknown[]) => void

export const __ipcHandlers: Record<string, MockIpcHandler> = {}

class MockEventTarget {
  private listeners = new Map<string, MockEventHandler[]>()

  private add(event: string, handler: MockEventHandler) {
    const existing = this.listeners.get(event) ?? []
    existing.push(handler)
    this.listeners.set(event, existing)
  }

  private remove(event: string, handler: MockEventHandler) {
    const existing = this.listeners.get(event) ?? []
    const index = existing.indexOf(handler)
    if (index >= 0) existing.splice(index, 1)
  }

  on = vi.fn((event: string, handler: MockEventHandler) => {
    this.add(event, handler)
    return this
  })

  once = vi.fn((event: string, handler: MockEventHandler) => {
    const wrapped = (...args: unknown[]) => {
      this.remove(event, wrapped)
      handler(...args)
    }
    this.add(event, wrapped)
    return this
  })

  emit(event: string, ...args: unknown[]) {
    for (const handler of [...(this.listeners.get(event) ?? [])]) {
      handler(...args)
    }
  }
}

class MockWebContents extends MockEventTarget {
  send = vi.fn()
  setWindowOpenHandler = vi.fn()
  setZoomFactor = vi.fn()
  getZoomFactor = vi.fn(() => 1)
  isLoading = vi.fn(() => false)
}

export class BrowserWindow extends MockEventTarget {
  static instances: BrowserWindow[] = []

  static getAllWindows() {
    return BrowserWindow.instances.filter((w) => !w.destroyed)
  }

  options: Record<string, unknown>
  webContents = new MockWebContents()
  private visible = false
  private minimized = false
  private destroyed = false

  constructor(options: Record<string, unknown> = {}) {
    super()
    this.options = options
    BrowserWindow.instances.push(this)
  }

  show = vi.fn(() => {
    this.visible = true
    this.minimized = false
  })

  hide = vi.fn(() => {
    this.visible = false
  })

  focus = vi.fn()

  minimize = vi.fn(() => {
    this.minimized = true
  })

  restore = vi.fn(() => {
    this.minimized = false
  })

  close = vi.fn()

  destroy = vi.fn(() => {
    this.destroyed = true
  })

  isVisible = vi.fn(() => this.visible)
  isMinimized = vi.fn(() => this.minimized)
  isDestroyed = vi.fn(() => this.destroyed)
  isMaximized = vi.fn(() => false)
  getBounds = vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 }))
  getNormalBounds = vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 }))
  loadFile = vi.fn()
  loadURL = vi.fn()
}

export class Tray extends MockEventTarget {
  static instances: Tray[] = []

  icon: unknown
  tooltip = ''
  contextMenu: unknown
  private destroyed = false

  constructor(icon: unknown) {
    super()
    this.icon = icon
    Tray.instances.push(this)
  }

  setToolTip = vi.fn((tooltip: string) => {
    this.tooltip = tooltip
  })

  setContextMenu = vi.fn((menu: unknown) => {
    this.contextMenu = menu
  })

  destroy = vi.fn(() => {
    this.destroyed = true
  })

  isDestroyed = vi.fn(() => this.destroyed)
}

export interface MockMenuItem {
  id?: string
  label?: string
  type?: string
  enabled?: boolean
  click?: () => void
}

export const Menu = {
  buildFromTemplate: vi.fn((template: MockMenuItem[]) => ({
    template,
    getMenuItemById: (id: string) => template.find((item) => item.id === id) ?? null
  }))
}

export const nativeImage = {
  createFromPath: vi.fn((imagePath: string) => ({ imagePath }))
}

export const nativeTheme = {
  shouldUseDarkColors: false
}

export const screen = {
  getDisplayMatching: vi.fn(() => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }))
}

class MockApp extends MockEventTarget {
  isPackaged = false
  getVersion = vi.fn().mockReturnValue('1.0.0')
  getAppPath = vi.fn().mockReturnValue(process.cwd())
  getPath = vi.fn().mockReturnValue(process.cwd())
  setLoginItemSettings = vi.fn()
  quit = vi.fn()
  exit = vi.fn()
  relaunch = vi.fn()
  requestSingleInstanceLock = vi.fn(() => true)
  whenReady = vi.fn(() => Promise.resolve())
  getFileIcon = vi.fn(async () => ({ toDataURL: () => 'data:image/png;base64,mock' }))
}

export const app = new MockApp()

export const dialog = {
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  showErrorBox: vi.fn(),
  showMessageBox: vi.fn().mockResolvedValue({ response: 1 })
}

export const shell = {
  openPath: vi.fn().mockResolvedValue(''),
  showItemInFolder: vi.fn(),
  openExternal: vi.fn().mockResolvedValue(undefined)
}

export const ipcMain = {
  handle: vi.fn((channel: string, handler: MockIpcHandler) => {
    __ipcHandlers[channel] = handler
  })
}

export function clearIpcHandlers() {
  Object.keys(__ipcHandlers).forEach((channel) => delete __ipcHandlers[channel])
}

// The default export, for modules that `import electron from 'electron'` and
// destructure it at import time, as electron-store does. vitest.config.ts
// inlines electron-store so it reaches this mock instead of the real package,
// which would download the Electron binary on CI (#1081). App code uses the
// named imports above.
export default {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  Tray
}
