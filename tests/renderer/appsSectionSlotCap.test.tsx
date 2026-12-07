/**
 * #1040: the custom app slot limit is 30 (it was 20, and 10 before #214).
 *
 * The cap lives in one shared constant, but the place a user meets it is the
 * Add slot button, disabled once the limit is reached. Driven through the real
 * useCustomSlots add handler, from 29 slots to the limit and no further.
 */
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import {
  AppsContext,
  type AppsContextValue
} from '../../src/renderer/src/components/settings/AppsContext'
import { AppsSection } from '../../src/renderer/src/components/settings/AppsSection'
import { useCustomSlots } from '../../src/renderer/src/components/settings/useCustomSlots'
import { getCustomUtilities, type Profiles } from '../../src/renderer/src/lib/config'

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

function Harness({ initialCustomSlots }: { initialCustomSlots: number }): ReactNode {
  const [customSlots, setCustomSlots] = useState(initialCustomSlots)
  const [appPaths, setAppPaths] = useState<Record<string, string>>({})
  const [appNames, setAppNames] = useState<Record<string, string>>({})
  const [, setAppArgs] = useState<Record<string, string>>({})
  const [appIcons, setAppIcons] = useState<Record<string, string>>({})
  const [iconLoadErrors, setIconLoadErrors] = useState<Set<string>>(new Set())
  const [profiles, setProfiles] = useState<Profiles>({})

  const { handleAddCustomSlot, handleRemoveCustomSlot } = useCustomSlots({
    appNames,
    appPaths,
    customSlots,
    notify: vi.fn(),
    updateSettingsObject: (_field, setter, updater) => setter(updater),
    setAppPaths,
    setAppNames,
    setAppArgs,
    setAppIcons,
    setIconLoadErrors,
    setProfiles,
    setCustomSlots
  })

  const value: AppsContextValue = {
    appPaths,
    appNames,
    appArgs: {},
    appIcons,
    utilityIcons: {},
    iconLoadErrors,
    customSlots,
    utilities: getCustomUtilities(customSlots),
    profiles,
    onBrowse: vi.fn(),
    onAppNameChange: vi.fn(),
    onAppPathChange: vi.fn(),
    onAppArgsChange: vi.fn(),
    onIconLoadError: vi.fn(),
    onAddCustomSlot: handleAddCustomSlot,
    onRemoveCustomSlot: handleRemoveCustomSlot
  }

  return (
    <AppsContext.Provider value={value}>
      <AppsSection />
    </AppsContext.Provider>
  )
}

let container: HTMLDivElement
let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
})

async function render(initialCustomSlots: number): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(<Harness initialCustomSlots={initialCustomSlots} />)
  })
}

const addButton = () =>
  Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === 'Add slot'
  ) as HTMLButtonElement
const slotCount = () =>
  container.querySelectorAll('button[aria-label^="Remove Custom App "]').length

describe('custom app slot limit (#1040)', () => {
  test('Add slot goes from 29 to 30 and stops there', async () => {
    await render(29)
    expect(slotCount()).toBe(29)
    expect(addButton().disabled).toBe(false)

    await act(async () => addButton().click())
    expect(slotCount()).toBe(30)
    expect(addButton().disabled).toBe(true)

    await act(async () => addButton().click())
    expect(slotCount()).toBe(30)
  })
})
