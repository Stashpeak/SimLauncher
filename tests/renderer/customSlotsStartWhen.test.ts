import { describe, expect, test } from 'vitest'

import { shiftProfileCustomSlots } from '../../src/renderer/src/components/settings/customSlots'

// #987: removing a custom slot in Settings renumbers the slots above it in
// every profile of every game, and the result is written back through
// save-profiles. A utility's startWhen has to ride along with its renumbered
// id, or removing slot 1 would quietly move slot 2's overlay back to Launch.
describe('shiftProfileCustomSlots keeps startWhen (#987)', () => {
  test('a renumbered slot and an untouched one both keep their group', () => {
    const shifted = shiftProfileCustomSlots(
      {
        activeProfileId: 'p1',
        profiles: [
          {
            id: 'p1',
            name: 'Race',
            utilities: [
              { id: 'crewchief', enabled: true, startWhen: 'gameRunning' },
              { id: 'customapp1', enabled: true },
              { id: 'customapp2', enabled: true, startWhen: 'gameRunning' },
              { id: 'customapp3', enabled: false, startWhen: 'gameRunning' }
            ]
          }
        ]
      },
      1,
      3
    )

    expect(shifted).toEqual({
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Race',
          utilities: [
            { id: 'crewchief', enabled: true, startWhen: 'gameRunning' },
            { id: 'customapp1', enabled: true, startWhen: 'gameRunning' },
            { id: 'customapp2', enabled: false, startWhen: 'gameRunning' }
          ]
        }
      ]
    })
  })
})
