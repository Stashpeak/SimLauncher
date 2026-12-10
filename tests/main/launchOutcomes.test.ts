import { expect, test } from 'vitest'

import { describeLaunchOutcomes, type ElevatedFate } from '../../src/main/processes/launchOutcomes'
import type { AppLaunchResult } from '../../src/main/processes/types'

// The fates `launchProfileApps` resolves an elevated handoff to. The two ends of
// the sequence that reach here through a real launch, a failed spawn and an
// unanswered prompt, are pinned in processes.test.ts; the rest is this mapping.
const entry = (n: number) => ({ key: `customapp${n}`, path: `C:/Tools/App${n}.exe` })
const elevated = (n: number, handoffId: number): AppLaunchResult => ({
  status: 'elevated',
  appPath: entry(n).path,
  warning: 'requested administrator permission',
  confirmed: false,
  handoffId
})

test('an elevated start counts only once Windows reported it, and a cancelled one not at all (#879)', () => {
  const fates: Record<number, ElevatedFate> = {
    1: 'survived',
    2: 'unknown',
    3: 'failed',
    4: 'cancelled'
  }

  const outcomes = describeLaunchOutcomes(
    [entry(1), entry(2), entry(3), entry(4)],
    [elevated(1, 1), elevated(2, 2), elevated(3, 3), elevated(4, 4)],
    (result) => fates[result.handoffId]
  )

  expect(outcomes).toEqual([
    { ...entry(1), status: 'started' },
    { ...entry(2), status: 'awaiting' },
    { ...entry(3), status: 'failed' }
  ])
})

// The loop stops at the first entry it does not reach, so the entries after the
// last result have no outcome, and a cancelled start is not one either.
test('entries the sequence never reached have no outcome (#879)', () => {
  const outcomes = describeLaunchOutcomes(
    [entry(1), entry(2), entry(3)],
    [
      { status: 'launched', appPath: entry(1).path },
      { status: 'cancelled', appPath: entry(2).path }
    ],
    () => 'survived'
  )

  expect(outcomes).toEqual([{ ...entry(1), status: 'started' }])
})

// CodeRabbit on #1137: a prompt refused after the grace window is a failure the
// sequence learns late, and the late outcome carries the sentence a Launch
// shows. The switch's toast uses it, as it does for a failure the loop saw.
test('a late elevated failure keeps its sentence (#879)', () => {
  const outcomes = describeLaunchOutcomes(
    [entry(1)],
    [elevated(1, 7)],
    () => 'failed',
    (handoffId) =>
      handoffId === 7
        ? {
            appPath: entry(1).path,
            outcome: 'failed',
            error: 'it needs administrator permission, and Windows did not start it.',
            reason: 'elevation_failed'
          }
        : undefined
  )

  expect(outcomes).toEqual([
    {
      ...entry(1),
      status: 'failed',
      error: 'it needs administrator permission, and Windows did not start it.'
    }
  ])
})
