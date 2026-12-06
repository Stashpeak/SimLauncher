/**
 * #932, decision of 2026-10-11, point 3: warn when a "Secondary executables to
 * watch" entry is also one of the same profile's enabled companion apps.
 *
 * Everything in that list is treated as the game. A companion filed there keeps
 * the session reading as alive after the game exits, so auto-close silently
 * never fires, and Close Apps leaves it running. The save still goes through
 * (the decision says non-blocking, no runtime change); the toast names the
 * overlap instead of a plain "Profile saved!".
 */

import { beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import {
  useProfileEditor,
  type UseProfileEditorResult
} from '../../src/renderer/src/hooks/useProfileEditor'
import {
  findSecondaryCompanionOverlaps,
  getProfileSavedToast
} from '../../src/renderer/src/lib/secondaryCompanionOverlap'

const getSettingsMock = vi.fn()
const getProfilesMock = vi.fn()
const saveProfileMock = vi.fn()
const notifyMock = vi.fn()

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
  useNotify: () => ({ notify: notifyMock })
}))

const SIMHUB = 'C:/Tools/SimHub/SimHubWPF.exe'
const APP_PATHS = { simhub: SIMHUB }
// Referentially stable across renders, see profileEditorTrackedProcessPaths.
const APP_NAMES = {}

vi.mock('../../src/renderer/src/components/settings/AppsContext', () => ({
  useAppsSettings: () => ({ appPaths: APP_PATHS, appNames: APP_NAMES, customSlots: 1 })
}))

function profileSet(simhubEnabled: boolean) {
  return {
    iracing: {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Race Day',
          utilities: [{ id: 'simhub', enabled: simhubEnabled }],
          trackedProcessPaths: []
        }
      ]
    }
  }
}

function Probe({ onCapture }: { onCapture: (api: UseProfileEditorResult) => void }) {
  onCapture(
    useProfileEditor({
      gameKey: 'iracing',
      activeProfileId: 'p1',
      onProfilesChanged: vi.fn().mockResolvedValue(undefined),
      onClose: vi.fn()
    })
  )
  return null
}

async function saveWithSecondary(secondary: string, simhubEnabled = true) {
  getProfilesMock.mockResolvedValue(profileSet(simhubEnabled))
  const container = document.createElement('div')
  document.body.appendChild(container)
  let captured: UseProfileEditorResult | null = null
  let root: Root | null = null
  await act(async () => {
    root = createRoot(container)
    root.render(<Probe onCapture={(api) => (captured = api)} />)
  })
  const api = () => {
    if (!captured) throw new Error('Probe did not capture state')
    return captured
  }

  await act(async () => {
    api().handleAddTrackedProcess()
  })
  await act(async () => {
    api().handleTrackedProcessPathChange(0, secondary)
  })
  let saved = false
  await act(async () => {
    saved = await api().handleSave()
  })

  act(() => root?.unmount())
  container.remove()
  return saved
}

function lastToast(): [string, string] {
  const call = notifyMock.mock.calls.at(-1) as [string, string]
  return [call[0], call[1]]
}

beforeEach(() => {
  vi.clearAllMocks()
  getSettingsMock.mockResolvedValue({ appPaths: APP_PATHS, appNames: {}, customSlots: 1 })
  saveProfileMock.mockResolvedValue(undefined)
})

describe('the profile save names a secondary that is also a companion (#932, point 3)', () => {
  test('a bare image name matching an enabled companion: saved, with the warning', async () => {
    expect(await saveWithSecondary('SimHubWPF.exe')).toBe(true)

    expect(saveProfileMock).toHaveBeenCalledTimes(1)
    const [message, type] = lastToast()
    expect(type).toBe('warn')
    expect(message).toContain('SimHubWPF.exe is also a companion app in this profile')
    expect(message).toContain('auto-close waits for it to exit')
  })

  test("the companion's own full path: saved, with the warning", async () => {
    expect(await saveWithSecondary('c:\\tools\\simhub\\SimHubWPF.exe')).toBe(true)

    expect(lastToast()[1]).toBe('warn')
  })

  // Codex P2 on #1095: Explorer's "Copy as path" wraps the value in quotes,
  // the editor accepts it and the store strips them, so it does collide.
  test('a quoted "Copy as path" value still warns', async () => {
    expect(await saveWithSecondary(`"${SIMHUB}"`)).toBe(true)

    expect(lastToast()[1]).toBe('warn')
  })

  test('the same image name at another path is a different process: plain success', async () => {
    expect(await saveWithSecondary('D:/Other/SimHubWPF.exe')).toBe(true)

    expect(lastToast()).toEqual(['Profile saved!', 'success'])
  })

  test('a companion that is not enabled in this profile does not count', async () => {
    expect(await saveWithSecondary('SimHubWPF.exe', false)).toBe(true)

    expect(lastToast()).toEqual(['Profile saved!', 'success'])
  })
})

describe('findSecondaryCompanionOverlaps', () => {
  // CodeRabbit on #1095: main folds `.` and `..` (path.resolve), so these are
  // the companion at runtime and must be named at save.
  test('folds . and .. segments the way main compares paths', () => {
    expect(
      findSecondaryCompanionOverlaps(
        ['C:/Tools/SimHub/./SimHubWPF.exe', 'C:/Tools/Other/../SimHub/SimHubWPF.exe'],
        [SIMHUB]
      )
    ).toEqual(['SimHubWPF.exe'])
    expect(findSecondaryCompanionOverlaps(['C:/Tools/SimHub/../SimHubWPF.exe'], [SIMHUB])).toEqual(
      []
    )
  })

  test('names each overlap once, in list order', () => {
    expect(
      findSecondaryCompanionOverlaps(
        ['crewchiefv4.exe', 'SimHubWPF.exe', SIMHUB, 'acs.exe'],
        [SIMHUB, 'C:/Apps/CrewChief/CrewChiefV4.exe']
      )
    ).toEqual(['crewchiefv4.exe', 'SimHubWPF.exe'])
  })

  test('ignores blank entries and blank companion paths', () => {
    expect(findSecondaryCompanionOverlaps(['', '  '], ['', SIMHUB])).toEqual([])
  })
})

test('the toast speaks in the plural for several overlaps', () => {
  const toast = getProfileSavedToast(
    ['SimHubWPF.exe', 'CrewChiefV4.exe'],
    [
      { id: 'simhub', enabled: true },
      { id: 'crewchief', enabled: true }
    ],
    { simhub: SIMHUB, crewchief: 'C:/Apps/CrewChief/CrewChiefV4.exe' }
  )

  expect(toast.type).toBe('warn')
  expect(toast.message).toContain('SimHubWPF.exe, CrewChiefV4.exe are also companion apps')
  expect(toast.message).toContain('Close Apps leaves them running')
})

// Review bot on #1095: a utility can be enabled in the profile and still have
// no path in Settings. It names nothing to collide with, so it must neither
// warn nor break the plain success.
test('an enabled companion with no configured path does not count', () => {
  const toast = getProfileSavedToast(['SimHubWPF.exe'], [{ id: 'simhub', enabled: true }], {})

  expect(toast).toEqual({ message: 'Profile saved!', type: 'success', duration: 2500 })
})
