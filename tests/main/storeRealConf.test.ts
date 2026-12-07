import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  STORE_OPTIONS,
  createInMemoryFallbackStore,
  createResilientStore,
  quarantineCorruptConfig
} from '../../src/main/store'

// #1081: every other store test mocks electron-store, so the corrupt-config
// ladder in `createResilientStore` had never run against the real library, and
// electron-store 12 (conf 16) changes what `clearInvalidConfig` writes. These
// build the REAL store on a temp folder (an absolute `cwd` is what lets it run
// outside Electron) with the app's own options, so a library bump that changes
// the ladder's behaviour fails here instead of on a user's machine.

type RealStore = { store: Record<string, unknown>; get: (key: string) => unknown }

// The real package, inlined by vitest.config.ts so that the mock below reaches
// its `import electron`. With no `app` and no `ipcMain` it takes its documented
// path for running outside Electron with an absolute `cwd`, which is the one
// difference from runtime; its own code and conf run unmodified.
vi.mock('electron', () => ({ default: {} }))
const { default: StoreClass } = (await import('electron-store')) as unknown as {
  default: new (options: object) => RealStore
}

let dir: string
const configPath = () => path.join(dir, 'config.json')

function build() {
  return createResilientStore(
    (clearInvalidConfig) =>
      new StoreClass({
        ...STORE_OPTIONS,
        cwd: dir,
        ...(clearInvalidConfig ? { clearInvalidConfig } : {})
      }),
    () => quarantineCorruptConfig(dir),
    createInMemoryFallbackStore
  )
}

const backups = () => fs.readdirSync(dir).filter((name) => name.startsWith('config.corrupt-'))

// A config as 1.2.5 writes it: every schema key present and valid. Opening it
// must not change a byte of meaning, or the upgrade rewrites the user's file.
const CONFIG_125 = {
  appPaths: { simhub: 'C:\\Program Files (x86)\\SimHub\\SimHubWPF.exe' },
  gamePaths: { lmu: 'C:\\Games\\LMU\\Le Mans Ultimate.exe' },
  profiles: {
    lmu: {
      activeProfileId: 'vr',
      profiles: [
        {
          id: 'vr',
          name: 'VR',
          utilities: [{ id: 'simhub', enabled: true }],
          trackingEnabled: true
        }
      ]
    }
  },
  appNames: {},
  appArgs: {},
  customSlots: 3,
  accentPreset: 'blue',
  accentCustom: '',
  accentBgTint: false,
  themeMode: 'dark',
  focusActiveTitle: true,
  launchDelayMs: 3000,
  startWithWindows: false,
  startMinimized: false,
  minimizeToTray: true,
  showTrayIcon: true,
  autoCheckUpdates: true,
  gracefulCloseEnabled: false,
  zoomFactor: 1.25,
  windowBounds: { x: 100, y: 80, width: 900, height: 640 },
  profileUtilityOrderMigrated: true,
  profileSetsMigrated: true,
  migrated: true,
  onboardingSeen: true,
  dialogFolders: {}
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-store-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the real electron-store under the recovery ladder (#1081)', () => {
  it('opens a 1.2.5 config without recovery and without rewriting it', () => {
    fs.writeFileSync(configPath(), JSON.stringify(CONFIG_125, null, '\t'))

    const { store, recovery } = build()

    expect(recovery).toBeNull()
    expect(store.store).toEqual(CONFIG_125)
    expect(JSON.parse(fs.readFileSync(configPath(), 'utf8'))).toEqual(CONFIG_125)
    expect(backups()).toEqual([])
  })

  it('starts on defaults with no recovery when there is no file yet', () => {
    const { store, recovery } = build()

    expect(recovery).toBeNull()
    expect(store.get('customSlots')).toBe(1)
    expect(store.get('themeMode')).toBe('system')
  })

  // A 0-byte file is what a crash mid-write most often leaves, and both
  // electron-store 11 and 12 read it as a SyntaxError, so it is here too.
  it.each([
    ['truncated JSON', '{"appPaths": {"simhub": "C:\\SimHub.exe"'],
    ['an empty file', ''],
    ['customSlots past the limit', JSON.stringify({ ...CONFIG_125, customSlots: 999 })],
    ['an unknown theme', JSON.stringify({ ...CONFIG_125, themeMode: 'neon' })]
  ])('quarantines %s, keeps the original bytes and starts on defaults', (_label, contents) => {
    fs.writeFileSync(configPath(), contents)

    const { store, recovery } = build()

    expect(recovery).toEqual({ backupPath: expect.stringContaining('config.corrupt-') })
    expect(recovery?.backupPath && fs.readFileSync(recovery.backupPath, 'utf8')).toBe(contents)
    expect(store.get('customSlots')).toBe(1)
    expect(store.get('gamePaths')).toEqual({})
    // The real store, not the ephemeral fallback: what it holds is on disk.
    expect(fs.existsSync(configPath())).toBe(true)
  })

  // Changed by conf 16, measured against electron-store 11.0.2: a file that is
  // valid JSON but not an object used to throw and be quarantined with a
  // notice. Now it opens as an empty config and is overwritten with defaults.
  // Nothing is lost that the old path kept (the file held no settings), only
  // the startup notice. Pinned so the next bump that changes it is seen.
  it.each([
    ['a JSON null', 'null'],
    ['a JSON array', '[]']
  ])('opens %s as an empty config without a recovery notice', (_label, contents) => {
    fs.writeFileSync(configPath(), contents)

    const { store, recovery } = build()

    expect(recovery).toBeNull()
    expect(backups()).toEqual([])
    expect(store.get('customSlots')).toBe(1)
  })

  // Also changed by conf 16: 11 left a file with missing keys untouched, 12
  // writes the schema defaults for them on open. Harmless, since the defaults
  // are what a read returned anyway, but the user's values must survive it.
  it('keeps the values of an older config that lacks newer keys', () => {
    const older = { gamePaths: CONFIG_125.gamePaths, customSlots: 3, themeMode: 'dark' }
    fs.writeFileSync(configPath(), JSON.stringify(older))

    const { store, recovery } = build()

    expect(recovery).toBeNull()
    expect(store.get('gamePaths')).toEqual(CONFIG_125.gamePaths)
    expect(store.get('customSlots')).toBe(3)
    expect(store.get('themeMode')).toBe('dark')
    expect(JSON.parse(fs.readFileSync(configPath(), 'utf8'))).toMatchObject(older)
  })

  it('reads back what it writes in place, so a cached mutation never leaks into the file', () => {
    fs.writeFileSync(configPath(), JSON.stringify(CONFIG_125))
    const { store } = build()

    // save-profile mutates the object it got from get() before writing it back
    // (store.ts), which conf's `cache` option would freeze. It must stay off.
    const profiles = store.get('profiles') as Record<string, unknown>
    expect(Object.isFrozen(profiles)).toBe(false)
    profiles.lmu = 'changed in memory only'
    expect(JSON.parse(fs.readFileSync(configPath(), 'utf8')).profiles).toEqual(CONFIG_125.profiles)
  })
})
