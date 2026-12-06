/**
 * #861: per-profile launch arguments for the game itself, in the profile
 * editor. Drives the real hook against a mocked store.
 *
 * The cases that matter are the ones the store cannot catch by itself:
 * `save-profile` reports nothing back and its sanitizer drops a rejected value
 * silently, so the editor refusing the save is the only guard; and the save
 * spreads the stored profile, so a cleared field has to be written explicitly
 * or the old value comes back. Both save paths are covered, because they used
 * to build the profile separately.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import {
  useProfileEditor,
  type UseProfileEditorResult
} from '../../src/renderer/src/hooks/useProfileEditor'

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

// Referentially stable across renders, see profileEditorTrackedProcessPaths.
const APP_PATHS = {}
const APP_NAMES = {}

vi.mock('../../src/renderer/src/components/settings/AppsContext', () => ({
  useAppsSettings: () => ({ appPaths: APP_PATHS, appNames: APP_NAMES, customSlots: 1 })
}))

function storedProfiles(gameArgs?: string) {
  return {
    lmu: {
      activeProfileId: 'vr',
      profiles: [
        {
          id: 'vr',
          name: 'VR',
          utilities: [],
          ...(gameArgs === undefined ? {} : { gameArgs })
        }
      ]
    }
  }
}

function Probe({ onCapture }: { onCapture: (api: UseProfileEditorResult) => void }) {
  onCapture(
    useProfileEditor({
      gameKey: 'lmu',
      activeProfileId: 'vr',
      onProfilesChanged: vi.fn().mockResolvedValue(undefined),
      onClose: vi.fn()
    })
  )
  return null
}

async function openEditor(gameArgs?: string) {
  getProfilesMock.mockResolvedValue(storedProfiles(gameArgs))
  const container = document.createElement('div')
  document.body.appendChild(container)
  let captured: UseProfileEditorResult | null = null
  let root: Root | null = null
  await act(async () => {
    root = createRoot(container)
    root.render(<Probe onCapture={(api) => (captured = api)} />)
  })
  return {
    api: () => {
      if (!captured) throw new Error('Probe did not capture state')
      return captured
    },
    close: () => {
      act(() => root?.unmount())
      container.remove()
    }
  }
}

function savedVrProfile(): Record<string, unknown> {
  const [, profileSet] = saveProfileMock.mock.calls.at(-1) as [
    string,
    { profiles: Record<string, unknown>[] }
  ]
  return profileSet.profiles.find((profile) => profile.id === 'vr')!
}

beforeEach(() => {
  vi.clearAllMocks()
  getSettingsMock.mockResolvedValue({ appPaths: APP_PATHS, appNames: {}, customSlots: 1 })
  saveProfileMock.mockResolvedValue(undefined)
})

describe('game launch arguments in the profile editor (#861)', () => {
  test('loads the stored value and is clean until it changes', async () => {
    const editor = await openEditor('+XR')

    expect(editor.api().gameArgs).toBe('+XR')
    expect(editor.api().isDirty).toBe(false)

    await act(async () => editor.api().setGameArgs('+XR -fps 90'))
    expect(editor.api().isDirty).toBe(true)

    // Whitespace alone is not a change: the value is compared normalized.
    await act(async () => editor.api().setGameArgs('  +XR  '))
    expect(editor.api().isDirty).toBe(false)
    editor.close()
  })

  test('saves the normalized value through Save', async () => {
    const editor = await openEditor()
    await act(async () => editor.api().setGameArgs(`  +XR${String.fromCharCode(9)}-fps 90 `))

    let saved = false
    await act(async () => {
      saved = await editor.api().handleSave()
    })

    expect(saved).toBe(true)
    expect(savedVrProfile().gameArgs).toBe('+XR -fps 90')
    editor.close()
  })

  test('saves through Save & Create New too', async () => {
    const editor = await openEditor()
    await act(async () => editor.api().setGameArgs('+XR'))

    await act(async () => {
      await editor.api().handleSaveOnly()
    })

    expect(savedVrProfile().gameArgs).toBe('+XR')
    editor.close()
  })

  // The save spreads the stored profile, so leaving the field out would bring
  // `+XR` back after the user cleared it.
  test('writes a cleared value explicitly, so the stored one does not come back', async () => {
    const editor = await openEditor('+XR')
    await act(async () => editor.api().setGameArgs(''))

    await act(async () => {
      await editor.api().handleSave()
    })

    expect(savedVrProfile()).toHaveProperty('gameArgs', '')
    editor.close()
  })

  test.each([
    [
      'an invisible character',
      `+XR${String.fromCharCode(0x202e)}`,
      'contain an invisible character'
    ],
    ['too many characters', 'x'.repeat(501), 'longer than 500 characters']
  ])('refuses the save for %s, and says why', async (_name, value, detail) => {
    const editor = await openEditor('+XR')
    await act(async () => editor.api().setGameArgs(value))

    let saved = true
    await act(async () => {
      saved = await editor.api().handleSave()
    })

    expect(saved).toBe(false)
    expect(saveProfileMock).not.toHaveBeenCalled()
    expect(notifyMock).toHaveBeenLastCalledWith(
      `Not saved: Game launch arguments (${detail})`,
      'warn'
    )
    // Nothing written, and the value stays on screen to be corrected.
    expect(editor.api().gameArgs).toBe(value)
    editor.close()
  })
})
