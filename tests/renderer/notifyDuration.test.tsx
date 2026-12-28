/**
 * #1163: every toast stays up long enough to read, not only the profile switch's.
 *
 * `notify` used to show a toast for a fixed 3 s unless the caller passed a time,
 * errors included, and took a passed time as given. The launch summary from the
 * 1.3.1 smoke below is 205 characters and was up for 5 s. The rule is now
 * applied by `notify` itself, for every toast: the type's usual time (3 s for a
 * success, 5 s otherwise) or the caller's, never less than the reading time
 * (a second plus 60 ms a character), never more than 15 s. Hovering a toast
 * holds it, and leaving gives it back the time it had left.
 *
 * These go through the real provider and its timers rather than asserting on a
 * mocked `notify`, because the bug was in what the provider did with the
 * number, not in the number a caller passed.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi, type Mock } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// The progress bar is WAAPI-driven and jsdom has no Element.animate. The stub
// records each bar's animation, so a test can see the bar hold with the toast.
const animations: { cancel: Mock; pause: Mock; play: Mock }[] = []

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Element.prototype.animate = vi.fn(() => {
    const animation = { cancel: vi.fn(), pause: vi.fn(), play: vi.fn() }
    animations.push(animation)
    return animation
  }) as never
})

vi.mock('../../src/renderer/src/lib/electron', () => ({
  onAppLaunchError: () => () => {},
  onProcessNameMismatchWarning: () => () => {},
  onStrandedConsentPrompts: () => () => {}
}))

import { NotifyProvider, useNotify } from '../../src/renderer/src/components/Notify'
import { getToastDuration } from '../../src/renderer/src/lib/toastDuration'

// The launch summary seen in the 1.3.1 smoke, word for word (#1163). Its
// reading time is 1000 + 205 * 60 = 13300 ms.
const SMOKE_WARNING =
  "osk.exe requested administrator permission. SimLauncher will detect when it's running " +
  'but cannot close it from here. Started RaceRoom Racing Experience and 1 app; ' +
  '1 is waiting for administrator permission.'

let api: ReturnType<typeof useNotify> | null = null
let root: Root | null = null
let container: HTMLDivElement
// Milliseconds since the test's first toast, so a test reads as a timeline.
let now = 0

function Capture(): null {
  api = useNotify()
  return null
}

beforeEach(async () => {
  vi.useFakeTimers()
  animations.length = 0
  now = 0
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(
      <NotifyProvider>
        <Capture />
      </NotifyProvider>
    )
  })
})

afterEach(() => {
  // Unmounting clears the cards' own timers; clearAllTimers catches any exit
  // timer still queued, so nothing from this test fires in the next one.
  act(() => root?.unmount())
  root = null
  api = null
  container.remove()
  vi.clearAllTimers()
  vi.useRealTimers()
  // Drop the overrides setVisibility leaves on the instance, so the prototype's
  // getters answer again.
  delete (document as unknown as Record<string, unknown>).visibilityState
  delete (document as unknown as Record<string, unknown>).hidden
})

// Toasts are portaled to document.body, not into the provider's container.
function toastCard(): HTMLElement | null {
  return document.body.querySelector('.toast-card')
}

/** Moves the clock to `ms`. A card whose time is up leaves 250 ms later. */
function at(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms - now)
  })
  now = ms
}

// React builds onMouseEnter/onMouseLeave from mouseover/mouseout. With no
// relatedTarget the pointer comes from, or goes to, outside the window.
function hover(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })
}

function unhover(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
  })
}

// Both properties, so the test does not depend on which one Notify reads.
function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' })
}

describe('a toast stays up long enough to read (#1163)', () => {
  test('an explicit time is a floor: a long warning passed 5000 stays to be read', () => {
    expect(SMOKE_WARNING).toHaveLength(205)

    act(() => api!.notify(SMOKE_WARNING, 'warn', 5000))

    // Past the 5 s the caller asked for.
    at(5300)
    expect(toastCard()?.textContent ?? '').toContain('waiting for administrator permission')

    at(13200)
    expect(toastCard()).not.toBeNull()

    // Gone once the reading time and the exit are over, not held forever.
    at(13600)
    expect(toastCard()).toBeNull()
  })

  test('an error with no explicit time is up for 5 s, not 3', () => {
    act(() => api!.notify('Failed to launch profile', 'error'))

    at(4000)
    expect(toastCard()?.textContent ?? '').toContain('Failed to launch profile')

    at(5300)
    expect(toastCard()).toBeNull()
  })

  // The other half of "a floor, not an override": a caller can still ask for
  // less than the type's usual time when the text is short anyway.
  test('a short explicit time on a short confirmation is kept', () => {
    act(() => api!.notify('Config exported', 'success', 2500))

    at(2400)
    expect(toastCard()).not.toBeNull()

    at(2800)
    expect(toastCard()).toBeNull()
  })

  test('hovering holds the toast and its progress bar, leaving resumes what was left', () => {
    act(() => api!.notify('Switched to VR', 'success'))
    const card = toastCard()!

    at(1000)
    hover(card)

    // Far past its 3 s while the pointer rests on it.
    at(11000)
    expect(toastCard()).toBe(card)
    expect(animations[0].pause).toHaveBeenCalled()

    unhover(card)
    expect(animations[0].play).toHaveBeenCalled()

    // 2 s were left when the pointer arrived: still up just before they run
    // out again, gone after them.
    at(12900)
    expect(toastCard()).toBe(card)

    at(13300)
    expect(toastCard()).toBeNull()
  })

  // Switching to the game with Alt+Tab or the Windows key moves no pointer, so
  // no mouseleave arrives. A hold that only a leave ends would keep the toast
  // for the whole session, which is the pause on blur this PR does not want
  // (Codex on #1188).
  test('a held toast lets go when the window loses focus', () => {
    act(() => api!.notify('Switched to VR', 'success'))
    const card = toastCard()!

    at(1000)
    hover(card)
    at(5000)
    expect(toastCard()).toBe(card)

    act(() => {
      window.dispatchEvent(new Event('blur'))
    })

    // The 2 s it had left when the pointer arrived, counted from the blur.
    at(6900)
    expect(toastCard()).toBe(card)

    at(7300)
    expect(toastCard()).toBeNull()
    expect(animations[0].play).toHaveBeenCalled()
  })

  test('a held toast lets go when the window is hidden', () => {
    act(() => api!.notify('Switched to VR', 'success'))
    const card = toastCard()!

    at(1000)
    hover(card)
    at(5000)
    expect(toastCard()).toBe(card)

    setVisibility('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })

    at(6900)
    expect(toastCard()).toBe(card)

    at(7300)
    expect(toastCard()).toBeNull()
  })

  // What a held toast has left is measured on the monotonic clock. A wall clock
  // that moves while the toast is up (a time sync, the user setting the clock)
  // is not time the toast was on screen (CodeRabbit on #1188). Counted on
  // Date.now(), a jump forward is spent at once and the toast vanishes when the
  // pointer leaves; a jump back keeps it another minute. vi.setSystemTime moves
  // Date only, and the faked performance.now() keeps counting from where it was.
  test.each([
    { direction: 'forward', jumpMs: 60000 },
    { direction: 'back', jumpMs: -60000 }
  ])('a held toast keeps its own time when the wall clock jumps $direction', ({ jumpMs }) => {
    act(() => api!.notify('Switched to VR', 'success'))
    const card = toastCard()!

    at(500)
    vi.setSystemTime(Date.now() + jumpMs)

    at(1000)
    hover(card)
    at(2000)
    unhover(card)

    // 2 s were left at the hover, whatever the wall clock says.
    at(3900)
    expect(toastCard()).toBe(card)

    at(4300)
    expect(toastCard()).toBeNull()
  })
})

// The rule itself, moved here from profileSwitchMessages.test.ts when it moved
// out of the switch's messages and under every toast.
describe('getToastDuration', () => {
  test('the usual time for a short toast, longer for a long one, never forever', () => {
    expect(getToastDuration('Switched to VR', 'success')).toBe(3000)
    expect(getToastDuration('Switched to VR', 'warn')).toBe(5000)
    expect(getToastDuration('Failed to launch profile', 'error')).toBe(5000)
    expect(getToastDuration('x'.repeat(100), 'success')).toBe(7000)
    expect(getToastDuration('x'.repeat(1000), 'error')).toBe(15000)
  })

  test('an explicit time replaces the usual one, and the reading time still wins', () => {
    expect(getToastDuration('Config exported', 'success', 2500)).toBe(2500)
    expect(getToastDuration('Settings reset', 'warn', 8000)).toBe(8000)
    expect(getToastDuration(SMOKE_WARNING, 'warn', 5000)).toBe(13300)
    expect(getToastDuration('x'.repeat(1000), 'warn', 20000)).toBe(15000)
  })
})
