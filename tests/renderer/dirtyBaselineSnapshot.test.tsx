/**
 * Regression tests for #480: after the settings store-changed listener
 * reloads state, it must re-baseline via `resetDirty(loadedSnapshot)` — the
 * no-argument form serializes the currentState captured by an earlier
 * render's closure, leaving a phantom diff on whatever the reload changed
 * (the ghost "Utility Apps" dirty dot after every profile save). These tests
 * pin the snapshot contract of useDirtyTracking:
 *   1. resetDirty(snapshot) where snapshot equals the live state → clean,
 *      including per-section subsets.
 *   2. resetDirty(staleSnapshot) that differs from live state → dirty, and
 *      only the differing key's subset reports dirty (the #480 symptom).
 */

import { describe, expect, test } from 'vitest'
import { act, useEffect, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useDirtyTracking } from '../../src/renderer/src/hooks/useDirtyTracking'

interface TrackedState {
  profiles: Record<string, string>
  gamePaths: Record<string, string>
}

interface ProbeApi {
  isDirty: boolean
  profilesSubsetDirty: boolean
  gamePathsSubsetDirty: boolean
  setState: (next: TrackedState) => void
  resetDirty: (snapshot?: TrackedState) => void
}

function Probe({ onRender }: { onRender: (api: ProbeApi) => void }) {
  const [state, setState] = useState<TrackedState>({
    profiles: { iracing: 'Default' },
    gamePaths: { iracing: 'C:/iracing.exe' }
  })
  const { isDirty, resetDirty, getDirtySubset } = useDirtyTracking(state, false)
  const onRenderRef = useRef(onRender)
  onRenderRef.current = onRender

  // getDirtySubset/resetDirty are recreated whenever state or the baseline
  // change, so these deps re-publish fresh values after every update.
  useEffect(() => {
    onRenderRef.current({
      isDirty,
      profilesSubsetDirty: getDirtySubset(['profiles']),
      gamePathsSubsetDirty: getDirtySubset(['gamePaths']),
      setState,
      resetDirty
    })
  }, [isDirty, getDirtySubset, resetDirty])

  return null
}

async function renderProbe(): Promise<{ unmount: () => void; getApi: () => ProbeApi }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  let captured: ProbeApi | null = null
  let root: Root | null = null

  await act(async () => {
    root = createRoot(container)
    root.render(<Probe onRender={(api) => (captured = api)} />)
  })

  if (!captured) {
    throw new Error('Probe did not initialize')
  }

  return {
    unmount: () => {
      act(() => {
        root?.unmount()
      })
      container.remove()
    },
    getApi: () => {
      if (!captured) {
        throw new Error('Probe did not capture state')
      }
      return captured
    }
  }
}

describe('useDirtyTracking snapshot re-baseline (#480)', () => {
  test('resetDirty(snapshot) matching the live state clears dirty and subsets', async () => {
    const harness = await renderProbe()
    try {
      const reloaded: TrackedState = {
        profiles: { iracing: 'Default', acc: 'New Profile' },
        gamePaths: { iracing: 'C:/iracing.exe' }
      }

      // Simulates the store-changed reload: state updates, then the listener
      // re-baselines from the exact snapshot it just loaded.
      await act(async () => {
        harness.getApi().setState(reloaded)
      })
      expect(harness.getApi().isDirty).toBe(true)

      await act(async () => {
        harness.getApi().resetDirty(reloaded)
      })

      expect(harness.getApi().isDirty).toBe(false)
      expect(harness.getApi().profilesSubsetDirty).toBe(false)
      expect(harness.getApi().gamePathsSubsetDirty).toBe(false)
    } finally {
      harness.unmount()
    }
  })

  test('a stale snapshot leaves exactly the differing key dirty (the #480 symptom)', async () => {
    const harness = await renderProbe()
    try {
      const reloaded: TrackedState = {
        profiles: { iracing: 'Default', acc: 'New Profile' },
        gamePaths: { iracing: 'C:/iracing.exe' }
      }
      const staleSnapshot: TrackedState = {
        profiles: { iracing: 'Default' },
        gamePaths: { iracing: 'C:/iracing.exe' }
      }

      await act(async () => {
        harness.getApi().setState(reloaded)
      })
      await act(async () => {
        harness.getApi().resetDirty(staleSnapshot)
      })

      // Baseline poisoned by the stale closure: profiles differ, gamePaths
      // don't — the phantom dot appears on exactly one section.
      expect(harness.getApi().isDirty).toBe(true)
      expect(harness.getApi().profilesSubsetDirty).toBe(true)
      expect(harness.getApi().gamePathsSubsetDirty).toBe(false)
    } finally {
      harness.unmount()
    }
  })
})

// #1100: the store-changed listener subscribes once and asks later, so the
// readers it holds must answer for the latest state and the latest baseline,
// not for the render they were created in.
describe('call-time readers (#1100)', () => {
  type Api = ReturnType<typeof useDirtyTracking<TrackedState>> & {
    setState: (next: TrackedState) => void
  }
  const INITIAL: TrackedState = {
    profiles: { iracing: 'Default' },
    gamePaths: { iracing: 'C:/iracing.exe' }
  }

  function FirstRenderProbe({ first, latest }: { first: { api?: Api }; latest: { api?: Api } }) {
    const [state, setState] = useState<TrackedState>(INITIAL)
    const api = { ...useDirtyTracking(state, false), setState }
    first.api ??= api
    latest.api = api
    return null
  }

  test('readers captured on the first render track later edits and re-baselines', async () => {
    const first: { api?: Api } = {}
    const latest: { api?: Api } = {}
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(async () => {
      root.render(<FirstRenderProbe first={first} latest={latest} />)
    })
    try {
      const { hasUnsavedChanges, getBaseline } = first.api!
      // Stable identity: the long-lived listener never needs to resubscribe.
      expect(latest.api!.hasUnsavedChanges).toBe(hasUnsavedChanges)
      expect(latest.api!.getBaseline).toBe(getBaseline)
      expect(hasUnsavedChanges()).toBe(false)

      const edited = { ...INITIAL, gamePaths: { iracing: 'D:/iracing.exe' } }
      await act(async () => {
        latest.api!.setState(edited)
      })
      expect({
        any: hasUnsavedChanges(),
        gamePaths: hasUnsavedChanges(['gamePaths']),
        profiles: hasUnsavedChanges(['profiles'])
      }).toEqual({ any: true, gamePaths: true, profiles: false })

      // A re-baseline is visible to getBaseline before React renders it, and
      // stillDirty keeps isDirty up across that commit.
      const rebased = { ...INITIAL, profiles: { iracing: 'Quali' } }
      let seen: TrackedState | null = null
      await act(async () => {
        latest.api!.resetDirty(rebased, true)
        seen = getBaseline()
      })
      expect(seen).toEqual(rebased)
      expect(latest.api!.isDirty).toBe(true)
    } finally {
      act(() => root.unmount())
    }
  })
})
