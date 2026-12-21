/**
 * #987: a utility's `startWhen` has no control in the editor yet, so all the
 * editor owes it is a round trip. The editor rebuilds every utility entry on
 * load (normalizeProfileUtilities), on a Settings change
 * (syncProfileUtilitiesWithSettings) and on save, and any of the three
 * rebuilding `{ id, enabled }` alone would silently move a "start once the game
 * is running" app back to Launch the first time the user saves anything.
 */

import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import {
  useProfileEditor,
  type UseProfileEditorResult
} from '../../src/renderer/src/hooks/useProfileEditor'

const getSettingsMock = vi.fn()
const getProfilesMock = vi.fn()
const saveProfileMock = vi.fn()
const onProfilesChangedMock = vi.fn()

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: (...args: unknown[]) => getSettingsMock(...args),
  getProfiles: (...args: unknown[]) => getProfilesMock(...args),
  saveProfile: (...args: unknown[]) => saveProfileMock(...args)
}))

vi.mock('../../src/renderer/src/lib/electron', () => ({
  getFileIcon: vi.fn(async () => ''),
  browsePath: vi.fn(),
  launchProfile: vi.fn(async () => ({ success: true, launchedCount: 1 }))
}))

vi.mock('../../src/renderer/src/components/Notify', () => ({
  useNotify: () => ({ notify: vi.fn() })
}))

const APP_PATHS = {
  simhub: 'C:/Tools/SimHub.exe',
  crewchief: 'C:/Tools/CrewChief.exe',
  customapp1: 'C:/Tools/Overlay.exe'
}
// Referentially stable across renders: the settings-sync effect depends on
// these objects, and a fresh {} per render would loop it forever.
const APP_NAMES = {}

vi.mock('../../src/renderer/src/components/settings/AppsContext', () => ({
  useAppsSettings: () => ({ appPaths: APP_PATHS, appNames: APP_NAMES, customSlots: 1 })
}))

const STORED_UTILITIES = [
  { id: 'crewchief', enabled: true, startWhen: 'gameRunning' },
  { id: 'simhub', enabled: true },
  { id: 'customapp1', enabled: false, startWhen: 'gameRunning' }
]

function storedProfiles() {
  return {
    ac: {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Race',
          startOnOutsideLaunch: true,
          utilities: STORED_UTILITIES.map((utility) => ({ ...utility }))
        }
      ]
    }
  }
}

function Probe({ onCapture }: { onCapture: (api: UseProfileEditorResult) => void }) {
  onCapture(
    useProfileEditor({
      gameKey: 'ac',
      activeProfileId: 'p1',
      onProfilesChanged: onProfilesChangedMock,
      onClose: vi.fn()
    })
  )
  return null
}

async function mountEditor() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  let captured: UseProfileEditorResult | null = null
  let root: Root | null = null

  await act(async () => {
    root = createRoot(container)
    root.render(<Probe onCapture={(api) => (captured = api)} />)
  })

  return {
    unmount: () => {
      act(() => {
        root?.unmount()
      })
      container.remove()
    },
    getApi: () => {
      if (!captured) throw new Error('Probe did not capture state')
      return captured
    }
  }
}

async function saveAndReadUtilities(harness: Awaited<ReturnType<typeof mountEditor>>) {
  await act(async () => {
    await harness.getApi().handleSave()
  })
  const [, savedSet] = saveProfileMock.mock.calls[0] as [
    string,
    { profiles: Array<{ utilities: unknown[]; startOnOutsideLaunch?: unknown }> }
  ]
  return savedSet.profiles[0]
}

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  vi.clearAllMocks()
  getSettingsMock.mockResolvedValue({ appPaths: APP_PATHS, appNames: {}, customSlots: 1 })
  getProfilesMock.mockResolvedValue(storedProfiles())
  saveProfileMock.mockResolvedValue(undefined)
  onProfilesChangedMock.mockResolvedValue(undefined)
})

describe('useProfileEditor keeps startWhen (#987)', () => {
  test('saving a profile keeps each utility startWhen', async () => {
    const harness = await mountEditor()
    try {
      const saved = await saveAndReadUtilities(harness)

      // The editor appends the built-ins the profile has never listed, off.
      expect(saved.utilities.slice(0, STORED_UTILITIES.length)).toEqual(STORED_UTILITIES)
      expect(saved.utilities.slice(STORED_UTILITIES.length)).toEqual(
        expect.arrayContaining([{ id: 'garage61', enabled: false }])
      )
      // Stored now for the "started outside SimLauncher" option, which has no
      // control yet either; the save spreads the stored profile, so it stays.
      expect(saved.startOnOutsideLaunch).toBe(true)
    } finally {
      harness.unmount()
    }
  })

  test('opening a profile with startWhen is not an edit', async () => {
    const harness = await mountEditor()
    try {
      expect(harness.getApi().hasEdits).toBe(false)
    } finally {
      harness.unmount()
    }
  })

  test('switching an app off and on again, and reordering, keeps its startWhen', async () => {
    const harness = await mountEditor()
    try {
      await act(async () => {
        harness.getApi().handleToggleUtility('crewchief')
      })
      await act(async () => {
        harness.getApi().handleToggleUtility('crewchief')
      })
      await act(async () => {
        harness.getApi().moveEnabledUtility('crewchief', 'simhub', 'before')
      })
      const saved = await saveAndReadUtilities(harness)

      expect(saved.utilities.slice(0, STORED_UTILITIES.length)).toEqual(STORED_UTILITIES)
    } finally {
      harness.unmount()
    }
  })
})
