/**
 * Contract for the launch lock (#541, #864, #875).
 *
 * The lock is taken synchronously when a launch-family call starts and, once
 * the call returns, held for exactly the settle window main reports on the
 * reply: main arms that window on any attempted start, so a renderer copy of
 * its own disagreed with it after a launch in which every app failed (#875).
 *
 * onLaunchSettled drives the screen-reader "X is now running" announcement, so
 * it must fire ONLY for a fresh primary launch that actually held a window,
 * never for a profile switch or relaunch-missing, never when main reported no
 * window, and never once a newer launch has pre-empted the window.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import {
  describeLaunchRefusal,
  describeProfileChangeRefusal,
  useLaunchBlock,
  type MainLaunchStateSource,
  type UseLaunchBlockResult
} from '../../src/renderer/src/hooks/useLaunchBlock'
import type { MainLaunchState } from '../../src/shared/launchState'

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let api: UseLaunchBlockResult | null = null
const onLaunchSettled = vi.fn()
const onLaunchEnd = vi.fn()

function Harness(): null {
  api = useLaunchBlock({ onLaunchSettled, onLaunchEnd })
  return null
}

let container: HTMLDivElement
let root: Root | null = null

/** A launch-family call the test settles by hand. */
function deferredLaunch<Reply>(): {
  launch: () => Promise<Reply>
  resolve: (reply: Reply) => void
  reject: (error: Error) => void
} {
  let resolve: (reply: Reply) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<Reply>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { launch: () => promise, resolve, reject }
}

/** Starts a launch and settles it with `reply`, flushing React in between. */
async function runToEnd(
  gameKey: string,
  reply: { settleRemainingMs?: number },
  options?: { primaryLaunch?: boolean }
): Promise<void> {
  await act(async () => {
    await api!.launchLock.run(gameKey, async () => reply, options)
  })
}

beforeEach(async () => {
  vi.useFakeTimers()
  onLaunchSettled.mockClear()
  onLaunchEnd.mockClear()
  api = null
  container = document.createElement('div')
  document.body.appendChild(container)
  await act(async () => {
    root = createRoot(container)
    root.render(<Harness />)
  })
})

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
  vi.useRealTimers()
})

describe('the lock follows main (#875)', () => {
  test("launching while the call is in flight, settling for main's window, then idle", async () => {
    const call = deferredLaunch<{ settleRemainingMs?: number }>()
    let pending: Promise<unknown> | undefined
    act(() => {
      pending = api!.launchLock.run('iracing', call.launch)
    })

    expect(api!.getRowLaunchState('iracing')).toEqual({
      phase: 'launching',
      isOwnGame: true,
      settleUntil: null
    })
    // Global: every other row is blocked too, and knows it is not its launch.
    expect(api!.getRowLaunchState('acc')).toMatchObject({ phase: 'launching', isOwnGame: false })

    const before = Date.now()
    await act(async () => {
      call.resolve({ settleRemainingMs: 4000 })
      await pending
    })

    expect(api!.getRowLaunchState('iracing')).toEqual({
      phase: 'settling',
      isOwnGame: true,
      settleUntil: before + 4000
    })

    act(() => vi.advanceTimersByTime(3999))
    expect(api!.getRowLaunchState('iracing').phase).toBe('settling')
    act(() => vi.advanceTimersByTime(1))
    expect(api!.getRowLaunchState('iracing')).toEqual({
      phase: 'idle',
      isOwnGame: false,
      settleUntil: null
    })
  })

  // The bug: after a launch in which every app failed, main refused for ten
  // seconds while the renderer, which armed its copy only when something
  // started, offered everything. A failed reply carries the window like any
  // other, and the lock holds for it.
  test('a reply that started nothing still holds the lock when main says it is settling', async () => {
    await runToEnd('iracing', { settleRemainingMs: 10000 })

    expect(api!.getRowLaunchState('iracing').phase).toBe('settling')
  })

  test('a reply without a window releases the lock at once', async () => {
    await runToEnd('iracing', {})

    expect(api!.getRowLaunchState('iracing').phase).toBe('idle')
  })

  test('a call that throws releases the lock and rethrows', async () => {
    await act(async () => {
      await expect(
        api!.launchLock.run('iracing', async () => {
          throw new Error('ipc gone')
        })
      ).rejects.toThrow('ipc gone')
    })

    expect(api!.getRowLaunchState('iracing').phase).toBe('idle')
    expect(onLaunchEnd).toHaveBeenCalledWith('iracing')
  })

  test('onLaunchEnd fires when the call returns, before the window', async () => {
    await runToEnd('iracing', { settleRemainingMs: 10000 })

    expect(onLaunchEnd).toHaveBeenCalledTimes(1)
    expect(onLaunchEnd).toHaveBeenCalledWith('iracing')
  })
})

// What a continuation that suspended on an IPC call relies on (#864). It used
// to read a mirror GameRow committed in a layout effect, which was correct only
// because of WHICH effect it was, and only a source-level test could pin that.
// `read` is written in the same task as `run`, so this is now behaviour.
describe('read() (#864)', () => {
  test('sees the lock in the same task as run(), before React renders', () => {
    let seen: ReturnType<UseLaunchBlockResult['launchLock']['read']> | undefined
    act(() => {
      void api!.launchLock.run('iracing', () => new Promise(() => {}))
      seen = api!.launchLock.read()
    })

    expect(seen?.phase).toBe('launching')
    expect(seen?.gameKey).toBe('iracing')
    expect(seen?.runId).toBeGreaterThan(0)
  })

  // The identity a continuation compares. A second launch of the SAME game is
  // a different lock, which a game-key comparison cannot tell apart.
  test('each run gets a new id, and an older call ending leaves a newer lock alone', async () => {
    const older = deferredLaunch<{ settleRemainingMs?: number }>()
    const newer = deferredLaunch<{ settleRemainingMs?: number }>()
    let olderDone: Promise<unknown> | undefined
    act(() => {
      olderDone = api!.launchLock.run('iracing', older.launch)
    })
    const olderId = api!.launchLock.read().runId
    act(() => {
      void api!.launchLock.run('iracing', newer.launch)
    })
    const newerId = api!.launchLock.read().runId
    expect(newerId).not.toBe(olderId)

    await act(async () => {
      older.resolve({})
      await olderDone
    })

    expect(api!.launchLock.read()).toMatchObject({ phase: 'launching', runId: newerId })
  })
})

describe('onLaunchSettled (#541)', () => {
  test("fires once, with the game key, after a primary launch's window lapses", async () => {
    await runToEnd('iracing', { settleRemainingMs: 10000 }, { primaryLaunch: true })
    expect(onLaunchSettled).not.toHaveBeenCalled()

    act(() => vi.advanceTimersByTime(10000))
    expect(onLaunchSettled).toHaveBeenCalledTimes(1)
    expect(onLaunchSettled).toHaveBeenCalledWith('iracing')
  })

  test('does not fire when main reported no window', async () => {
    await runToEnd('iracing', {}, { primaryLaunch: true })
    act(() => vi.advanceTimersByTime(60000))
    expect(onLaunchSettled).not.toHaveBeenCalled()
  })

  test('does not fire for non-primary flows (profile switch / relaunch-missing)', async () => {
    await runToEnd('iracing', { settleRemainingMs: 10000 })
    act(() => vi.advanceTimersByTime(10000))
    expect(onLaunchSettled).not.toHaveBeenCalled()
  })

  // A settings save can remount the list while a launch is in flight. The late
  // reply must not schedule a timer that nothing clears, which would speak the
  // cue for a list that is gone (CodeRabbit on #1125).
  test('does not fire when the list unmounts before the reply arrives', async () => {
    const call = deferredLaunch<{ settleRemainingMs?: number }>()
    let pending: Promise<unknown> | undefined
    act(() => {
      pending = api!.launchLock.run('iracing', call.launch, { primaryLaunch: true })
    })

    act(() => root?.unmount())
    root = null
    await act(async () => {
      call.resolve({ settleRemainingMs: 10000 })
      await pending
    })
    act(() => vi.advanceTimersByTime(10000))

    expect(onLaunchSettled).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  test('does not fire when a newer launch pre-empts the window', async () => {
    await runToEnd('iracing', { settleRemainingMs: 10000 }, { primaryLaunch: true })
    act(() => vi.advanceTimersByTime(5000))
    act(() => {
      void api!.launchLock.run('acc', () => new Promise(() => {}))
    })
    act(() => vi.advanceTimersByTime(10000))
    expect(onLaunchSettled).not.toHaveBeenCalled()
  })
})

// The refusal says which of the three it is (#875), and the settle wording is
// main's own, so the toast and main's reply never disagree.
describe('describeLaunchRefusal (#875)', () => {
  const NOW = 1_000_000

  test('this game still launching', () => {
    expect(
      describeLaunchRefusal(
        { phase: 'launching', isOwnGame: true, settleUntil: null },
        'iRacing',
        NOW
      )
    ).toBe('iRacing is still launching. Try again when it finishes.')
  })

  test('another game launching', () => {
    expect(
      describeLaunchRefusal(
        { phase: 'launching', isOwnGame: false, settleUntil: null },
        'iRacing',
        NOW
      )
    ).toBe('Another game is launching. Try again when it finishes.')
  })

  test('settling, with the seconds left rounded up', () => {
    expect(
      describeLaunchRefusal(
        { phase: 'settling', isOwnGame: true, settleUntil: NOW + 3200 },
        'iRacing',
        NOW
      )
    ).toBe('Launch is settling. Try again in 4s.')
  })

  test('nothing when the lock is free', () => {
    expect(
      describeLaunchRefusal({ phase: 'idle', isOwnGame: false, settleUntil: null }, 'iRacing', NOW)
    ).toBeNull()
  })
})

// #987 criterion 4: the lock is read from main on mount and follows main's
// pushes, so a settings save that remounts the list mid-launch no longer shows
// the rows idle. The local lock still wins while it holds anything: it is the
// click-time claim (#843 / #864), taken before main has heard of the launch.
describe("main's launch state (#987)", () => {
  function idleMain(revision: number, patch: Partial<MainLaunchState> = {}): MainLaunchState {
    return {
      revision,
      launchingGameKey: null,
      launchingOrigin: null,
      settleUntil: null,
      settleGameKey: null,
      watchers: {},
      ...patch
    }
  }

  /** Main's side of the two calls, settled by hand. */
  function createFakeMain() {
    const listeners = new Set<(state: MainLaunchState) => void>()
    const pendingReads: ((state: MainLaunchState) => void)[] = []
    const calls: string[] = []
    const source: MainLaunchStateSource = {
      get: () => {
        calls.push('get')
        return new Promise((resolve) => pendingReads.push(resolve))
      },
      subscribe: (listener) => {
        calls.push('subscribe')
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    }
    return {
      source,
      calls,
      listenerCount: () => listeners.size,
      push: async (state: MainLaunchState) => {
        await act(async () => listeners.forEach((listener) => listener(state)))
      },
      answerRead: async (state: MainLaunchState) => {
        await act(async () => pendingReads.shift()?.(state))
      }
    }
  }

  function MainHarness({ source }: { source: MainLaunchStateSource }): null {
    api = useLaunchBlock({ onLaunchSettled, onLaunchEnd, mainLaunchState: source })
    return null
  }

  async function mountWithMain(source: MainLaunchStateSource): Promise<void> {
    act(() => root?.unmount())
    await act(async () => {
      root = createRoot(container)
      root.render(<MainHarness source={source} />)
    })
  }

  // Subscribed first, so a push that lands while the read is in flight is
  // caught; read second, for the state as it stood before any push.
  test('subscribes before it reads', async () => {
    const main = createFakeMain()
    await mountWithMain(main.source)

    expect(main.calls).toEqual(['subscribe', 'get'])
  })

  test('a stale mount read never overwrites a newer push', async () => {
    const main = createFakeMain()
    await mountWithMain(main.source)

    await main.push(idleMain(5, { launchingGameKey: 'ac', launchingOrigin: 'user' }))
    await main.answerRead(idleMain(4))

    expect(api!.getRowLaunchState('ac')).toEqual({
      phase: 'launching',
      isOwnGame: true,
      settleUntil: null
    })
  })

  test('a push no newer than the one applied is dropped', async () => {
    const main = createFakeMain()
    await mountWithMain(main.source)

    await main.push(idleMain(5, { launchingGameKey: 'ac', launchingOrigin: 'user' }))
    await main.push(idleMain(5))

    expect(api!.getRowLaunchState('ac').phase).toBe('launching')
  })

  test('a remount during a launch shows the row launching, not idle', async () => {
    const first = createFakeMain()
    await mountWithMain(first.source)
    await first.answerRead(idleMain(3, { launchingGameKey: 'ac', launchingOrigin: 'user' }))

    // A settings save remounts the list while the launch runs.
    const second = createFakeMain()
    await mountWithMain(second.source)
    expect(first.listenerCount()).toBe(0)
    await second.answerRead(idleMain(3, { launchingGameKey: 'ac', launchingOrigin: 'user' }))

    expect(api!.getRowLaunchState('ac')).toEqual({
      phase: 'launching',
      isOwnGame: true,
      settleUntil: null
    })
    // Every other row is blocked by it, and knows it is not its launch.
    expect(api!.getRowLaunchState('iracing')).toMatchObject({
      phase: 'launching',
      isOwnGame: false
    })
    // A continuation reads the same answer, with no run of this list's own.
    expect(api!.launchLock.read()).toEqual({
      phase: 'launching',
      gameKey: 'ac',
      settleUntil: null,
      runId: 0
    })

    await second.push(idleMain(4))
    expect(api!.getRowLaunchState('ac').phase).toBe('idle')
  })

  test('the local lock wins while it runs', async () => {
    const main = createFakeMain()
    await mountWithMain(main.source)
    await main.answerRead(idleMain(2))

    act(() => {
      void api!.launchLock.run('iracing', () => new Promise(() => {}))
    })
    // Main has not registered the launch yet, and says idle.
    await main.push(idleMain(3))

    expect(api!.getRowLaunchState('iracing')).toEqual({
      phase: 'launching',
      isOwnGame: true,
      settleUntil: null
    })
    expect(api!.launchLock.read().runId).toBeGreaterThan(0)
  })

  // Main's settle window records the game that armed it. A row with nothing
  // running is refused a profile switch only by its OWN game's lock (#875
  // decision 9, item 4), so a remount must not turn another game's settle into
  // this row's, or this row's into another game's.
  test("a remount during another game's settle window shows it settling, not as this row's own", async () => {
    const main = createFakeMain()
    await mountWithMain(main.source)
    const settleUntil = Date.now() + 6000
    await main.answerRead(idleMain(4, { settleUntil, settleGameKey: 'iracing' }))

    expect(api!.getRowLaunchState('acc')).toEqual({
      phase: 'settling',
      isOwnGame: false,
      settleUntil
    })
    expect(api!.launchLock.read()).toMatchObject({ phase: 'settling', gameKey: 'iracing' })
    expect(describeProfileChangeRefusal(api!.launchLock.read(), 'acc', 'ACC', false)).toBeNull()
  })

  test("a remount during this game's own settle window shows it as its own", async () => {
    const main = createFakeMain()
    await mountWithMain(main.source)
    const settleUntil = Date.now() + 6000
    await main.answerRead(idleMain(4, { settleUntil, settleGameKey: 'iracing' }))

    expect(api!.getRowLaunchState('iracing')).toEqual({
      phase: 'settling',
      isOwnGame: true,
      settleUntil
    })
    expect(describeProfileChangeRefusal(api!.launchLock.read(), 'iracing', 'iRacing', false)).toBe(
      'Launch is settling. Try again in 6s.'
    )
  })

  // Main does not push when its window lapses (a lapsed deadline is simply in
  // the past), so the hook re-renders on its own at the deadline.
  test("main's settle window ends on time without a push", async () => {
    const main = createFakeMain()
    await mountWithMain(main.source)
    await main.answerRead(idleMain(4, { settleUntil: Date.now() + 6000, settleGameKey: 'iracing' }))

    act(() => vi.advanceTimersByTime(5999))
    expect(api!.getRowLaunchState('iracing').phase).toBe('settling')
    act(() => vi.advanceTimersByTime(1))
    expect(api!.getRowLaunchState('iracing')).toEqual({
      phase: 'idle',
      isOwnGame: false,
      settleUntil: null
    })
    // Only a local launch's window speaks the "now running" cue.
    expect(onLaunchSettled).not.toHaveBeenCalled()
  })

  test('unmounting unsubscribes and leaves no timer behind', async () => {
    const main = createFakeMain()
    await mountWithMain(main.source)
    await main.answerRead(idleMain(4, { settleUntil: Date.now() + 6000, settleGameKey: 'iracing' }))

    act(() => root?.unmount())
    root = null

    expect(main.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
