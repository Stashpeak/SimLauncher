import { describe, expect, test } from 'vitest'

import { syncProfileUtilitiesWithSettings } from '../../src/renderer/src/lib/profileEditorSettingsSync'

describe('syncProfileUtilitiesWithSettings', () => {
  test('adds a newly configured custom app without resetting existing profile utility state', () => {
    const currentUtilities = [
      { id: 'simhub', enabled: true },
      { id: 'customapp1', enabled: true }
    ]

    const result = syncProfileUtilitiesWithSettings(
      currentUtilities,
      2,
      {
        customapp1: 'C:/Apps/First.exe',
        customapp2: 'C:/Apps/Second.exe'
      },
      {}
    )

    expect(result.utilities.some((utility) => utility.key === 'customapp2')).toBe(true)
    expect(result.profileUtilities).toContainEqual({ id: 'simhub', enabled: true })
    expect(result.profileUtilities).toContainEqual({ id: 'customapp1', enabled: true })
    expect(result.profileUtilities).toContainEqual({ id: 'customapp2', enabled: false })
  })

  test('keeps renamed custom app slots in resolved utilities', () => {
    const result = syncProfileUtilitiesWithSettings(
      [{ id: 'customapp1', enabled: false }],
      1,
      {},
      { customapp1: 'Telemetry Overlay' }
    )

    expect(result.utilities.some((utility) => utility.key === 'customapp1')).toBe(true)
    expect(result.profileUtilities).toContainEqual({ id: 'customapp1', enabled: false })
  })

  // #987: the re-sync rebuilds every entry, so a field it does not carry is a
  // field a Settings change in another window drops from the open editor.
  test('the settings sync keeps startWhen', () => {
    const result = syncProfileUtilitiesWithSettings(
      [
        { id: 'crewchief', enabled: true, startWhen: 'gameRunning' },
        { id: 'simhub', enabled: true },
        { id: 'customapp1', enabled: false, startWhen: 'gameRunning' }
      ],
      2,
      { customapp1: 'C:/Apps/Overlay.exe', customapp2: 'C:/Apps/Second.exe' },
      {}
    )

    expect(result.profileUtilities.slice(0, 3)).toEqual([
      { id: 'crewchief', enabled: true, startWhen: 'gameRunning' },
      { id: 'simhub', enabled: true },
      { id: 'customapp1', enabled: false, startWhen: 'gameRunning' }
    ])
    // A slot the profile has never seen starts with Launch, as every app did.
    expect(result.profileUtilities).toContainEqual({ id: 'customapp2', enabled: false })
  })
})
