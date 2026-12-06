/**
 * #1047 - the Delete Profile confirm is a yes/no question.
 *
 * It used to draw Keep Profile and Cancel side by side, two buttons that did
 * the same thing. The real ProfileEditor is mounted here because this is the
 * one of the five yes/no dialogs no other test opens: the hook tests drive
 * `handleDeleteProfile` without rendering the dialog.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const getProfilesMock = vi.fn()
const saveProfileMock = vi.fn()

vi.mock('../../src/renderer/src/lib/store', () => ({
  getSettings: vi.fn(async () => ({ appPaths: APP_PATHS, appNames: {}, customSlots: 1 })),
  getProfiles: (...args: unknown[]) => getProfilesMock(...args),
  saveProfile: (...args: unknown[]) => saveProfileMock(...args)
}))

vi.mock('../../src/renderer/src/lib/electron', () => ({
  getFileIcon: vi.fn(async () => ''),
  browsePath: vi.fn(),
  launchProfile: vi.fn(async () => ({ success: true, launchedCount: 1 }))
}))

vi.mock('../../src/renderer/src/components/Notify', () => ({
  useNotify: () => ({ notify: vi.fn(), announce: vi.fn() }),
  NotifyProvider: ({ children }: { children: ReactNode }) => children
}))

const APP_PATHS = { simhub: 'C:/Tools/SimHub.exe' }
// Referentially stable: useProfileEditor's settings-sync effect depends on them.
const APP_NAMES = {}
const UTILITY_ICONS = {}

vi.mock('../../src/renderer/src/components/settings/AppsContext', () => ({
  useAppsSettings: () => ({
    appPaths: APP_PATHS,
    appNames: APP_NAMES,
    customSlots: 1,
    utilityIcons: UTILITY_ICONS
  })
}))

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

import { ProfileEditor } from '../../src/renderer/src/components/ProfileEditor'
import { AppDirtyProvider } from '../../src/renderer/src/contexts/AppDirtyContext'

let container: HTMLDivElement
let root: Root | null = null

const dialog = () => document.body.querySelector('[role="alertdialog"]')

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function renderEditor(): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(
      <AppDirtyProvider>
        <ProfileEditor
          gameKey="iracing"
          activeProfileId="p1"
          onProfilesChanged={vi.fn(async () => {})}
          onClose={vi.fn()}
        />
      </AppDirtyProvider>
    )
  })
  await settle()
}

beforeEach(() => {
  vi.clearAllMocks()
  saveProfileMock.mockResolvedValue(undefined)
  // Two profiles, so the delete is allowed and asks first.
  getProfilesMock.mockResolvedValue({
    iracing: {
      activeProfileId: 'p1',
      profiles: [
        { id: 'p1', name: 'Race Day', utilities: [] },
        { id: 'p2', name: 'Practice', utilities: [] }
      ]
    }
  })
})

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
})

describe('Delete Profile confirm (#1047)', () => {
  test('shows Delete Profile and Keep Profile only, and Keep Profile deletes nothing', async () => {
    await renderEditor()
    const deleteButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete profile"]'
    )
    if (!deleteButton) throw new Error('editor did not render the Delete profile button')

    await act(async () => {
      deleteButton.click()
    })
    await settle()

    expect(dialog()?.textContent).toContain('Delete profile "Race Day"?')
    expect(
      Array.from(dialog()!.querySelectorAll('button'), (button) => button.textContent)
    ).toEqual(['Delete Profile', 'Keep Profile'])

    const keep = Array.from(dialog()!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Keep Profile'
    )
    await act(async () => {
      keep!.click()
    })

    expect(dialog()).toBeNull()
    expect(saveProfileMock).not.toHaveBeenCalled()
  })
})
