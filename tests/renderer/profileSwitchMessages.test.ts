import { describe, expect, test } from 'vitest'

import {
  describeSwitchConfirmation,
  describeSwitchOutcome,
  getToastDuration,
  joinNames
} from '../../src/renderer/src/lib/profileSwitchMessages'
import { switchPlan } from './switchPlanFixtures'

// The sentences behind the switch's question and toast (#879). The row tests
// pin where they appear; these pin the shapes only lists of three or more, and
// the plurals, reach.

describe('joinNames', () => {
  test('every name, with "and" before the last and no "N more"', () => {
    expect(joinNames([])).toBe('')
    expect(joinNames(['SimHub'])).toBe('SimHub')
    expect(joinNames(['SimHub', 'Crew Chief'])).toBe('SimHub and Crew Chief')
    expect(joinNames(['SimHub', 'Crew Chief', 'Garage 61', 'Trading Paints'])).toBe(
      'SimHub, Crew Chief, Garage 61 and Trading Paints'
    )
  })
})

describe('describeSwitchConfirmation', () => {
  test('plurals for apps waiting for permission and apps that may run as administrator', () => {
    const plan = {
      close: [
        { id: 'a', name: 'SimHub', elevated: true },
        { id: 'b', name: 'Crew Chief', elevated: true }
      ],
      cancelPrompts: switchPlan({ cancelPrompts: ['Garage 61', 'Trading Paints'] }).cancelPrompts,
      start: []
    }

    expect(describeSwitchConfirmation(plan, 'iRacing', false)).toBe(
      'This closes SimHub and Crew Chief. ' +
        'Garage 61 and Trading Paints are waiting for administrator permission and will not start. ' +
        'If SimHub and Crew Chief are running as administrator, close them manually or run SimLauncher as administrator.'
    )
  })

  test('a question about a prompt alone still says what the switch starts', () => {
    const plan = switchPlan({ cancelPrompts: ['SimHub'], start: ['OpenKneeboard'] })

    expect(describeSwitchConfirmation(plan, 'iRacing', true)).toBe(
      'This starts OpenKneeboard. SimHub is waiting for administrator permission and will not start. iRacing keeps running.'
    )
  })
})

describe('describeSwitchOutcome', () => {
  const game = { key: 'iracing', name: 'iRacing' }

  test('several failed starts are named together', () => {
    const { message, type } = describeSwitchOutcome({
      destinationName: 'VR',
      result: {
        success: false,
        closePhaseRan: true,
        failedToStart: [
          { name: 'SimHub', error: 'the file could not be found.' },
          { name: 'Crew Chief' }
        ]
      },
      game,
      gameArgsNote: null,
      strandedConsentPrompts: 0
    })

    expect([message, type]).toEqual([
      'Switched to VR. SimHub and Crew Chief failed to start.',
      'error'
    ])
  })
})

describe('getToastDuration', () => {
  test('the usual time for a short toast, longer for a long one, never forever', () => {
    expect(getToastDuration('Switched to VR', 'success')).toBe(3000)
    expect(getToastDuration('Switched to VR', 'warn')).toBe(5000)
    expect(getToastDuration('x'.repeat(100), 'success')).toBe(7000)
    expect(getToastDuration('x'.repeat(1000), 'error')).toBe(15000)
  })
})
