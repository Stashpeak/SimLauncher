/**
 * #861: where game launch arguments show up in the UI. The editor row and the
 * trusted import preview, rendered for real.
 */

import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { ProfileBehaviorSection } from '../../src/renderer/src/components/profile-editor/ProfileBehaviorSection'
import {
  ImportPreviewDialog,
  type ConfigImportPreviewSummary
} from '../../src/renderer/src/components/settings/ImportPreviewDialog'

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let container: HTMLDivElement
let root: Root | null = null

async function render(node: React.ReactNode): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(node)
  })
}

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
})

function behaviorSection(launchAutomatically: boolean, onGameArgsChange = vi.fn()) {
  return (
    <ProfileBehaviorSection
      launchAutomatically={launchAutomatically}
      gameArgs="+XR"
      gamePosition="first"
      trackingEnabled={true}
      closeAppsOnGameExit={false}
      onLaunchAutomaticallyChange={vi.fn()}
      onGameArgsChange={onGameArgsChange}
      onGamePositionChange={vi.fn()}
      onTrackingEnabledChange={vi.fn()}
      onCloseAppsOnGameExitChange={vi.fn()}
    />
  )
}

function gameArgsInput(): HTMLInputElement {
  const input = document.body.querySelector('input[type="text"]') as HTMLInputElement | null
  expect(input).not.toBeNull()
  return input!
}

describe('the game launch arguments row in the profile editor', () => {
  test('is labelled, shows the stored value and says when it applies', async () => {
    await render(behaviorSection(true))

    const input = gameArgsInput()
    expect(input.value).toBe('+XR')
    expect(input.disabled).toBe(false)
    expect(container.querySelector(`label[for="${input.id}"]`)?.textContent).toBe(
      'Game launch arguments'
    )
    const hint = document.getElementById(input.getAttribute('aria-describedby')!)
    expect(hint?.textContent).toBe('Applies the next time the game launches.')
  })

  // Dimmed alone would still take typing that does nothing.
  test('is disabled, with the value kept, when the profile does not launch the game', async () => {
    await render(behaviorSection(false))

    const input = gameArgsInput()
    expect(input.disabled).toBe(true)
    expect(input.value).toBe('+XR')
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Used only when "Launch game with profile" is on.'
    )
  })
})

describe('the trusted import preview', () => {
  test('lists game launch arguments and counts them as entries that need trust', async () => {
    const summary: ConfigImportPreviewSummary = {
      changedKeys: ['profiles'],
      gamePaths: [],
      appPaths: [],
      trackedProcessPaths: [],
      customAppArgs: [],
      gameArgs: [{ key: 'lmu/VR', args: '+XR' }],
      droppedCount: 0,
      warnings: []
    }

    await render(
      <ImportPreviewDialog isOpen={true} summary={summary} onImport={vi.fn()} onCancel={vi.fn()} />
    )

    const text = document.body.textContent ?? ''
    expect(text).toContain('Game launch arguments')
    expect(text).toContain('lmu/VR')
    expect(text).toContain('+XR')
    expect(text).toContain('1 executable path or custom argument entries require trust.')
  })
})
