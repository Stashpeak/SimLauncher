import { beforeEach, describe, expect, test, vi } from 'vitest'

const storeData: Record<string, unknown> = {}

vi.mock('../../src/main/store', () => ({
  getStoredStringRecord: vi.fn((key: string) => {
    const value = storeData[key]
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, string>)
      : {}
  }),
  store: {
    get: vi.fn((key: string) => storeData[key])
  }
}))

// utils.isValidExePath checks fs.existsSync; pretend every .exe exists except
// paths containing "missing", so trackable-path tests stay host-independent.
//
// Except exactly what a bare image name resolves to: isValidExePath resolves
// its input first, so `name.exe` arrives here as `<cwd>/name.exe`, and a mock
// that said yes would let a bare name pass an existence check it can never
// pass for real (#929). Judged as "resolving the basename alone lands on the
// same path" rather than as "anything under the CWD": on a POSIX host
// `path.resolve('C:/Games/acs.exe')` is under the CWD too, and the wider rule
// rejected every configured game path there (CodeRabbit on #931).
vi.mock('fs', async () => {
  const path = await import('node:path')
  return {
    default: {
      existsSync: (filePath: unknown) =>
        typeof filePath === 'string' &&
        /\.exe$/i.test(filePath) &&
        !filePath.toLowerCase().includes('missing') &&
        path.resolve(path.basename(filePath)) !== filePath
    }
  }
})

import {
  buildActiveProfileLaunchEntries,
  buildNamedProfileLaunchEntries,
  getActiveStoredProfile,
  getNamedProfileLeavingKeys,
  getProfileLaunchEntryId,
  getProfileTrackablePaths,
  hasGameRunningUtilities,
  resolveActiveProfile,
  type StoredProfileEntry
} from '../../src/main/profiles'

function seedProfile(profileFields: Record<string, unknown>) {
  storeData.gamePaths = { iracing: 'C:/Games/iRacingUI.exe' }
  storeData.appPaths = {
    simhub: 'C:/Tools/SimHub.exe',
    crewchief: 'C:/Tools/CrewChief.exe'
  }
  storeData.customSlots = 1
  storeData.profiles = {
    iracing: {
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Default',
          utilities: [
            { id: 'simhub', enabled: true },
            { id: 'crewchief', enabled: true }
          ],
          ...profileFields
        }
      ]
    }
  }
}

beforeEach(() => {
  Object.keys(storeData).forEach((key) => delete storeData[key])
})

test('game launches first by default (no gamePosition)', () => {
  seedProfile({})

  expect(buildActiveProfileLaunchEntries('iracing').map((entry) => entry.key)).toEqual([
    'iracing',
    'simhub',
    'crewchief'
  ])
})

test('gamePosition last launches the game after all companion apps (#471)', () => {
  seedProfile({ gamePosition: 'last' })

  expect(buildActiveProfileLaunchEntries('iracing').map((entry) => entry.key)).toEqual([
    'simhub',
    'crewchief',
    'iracing'
  ])
})

test('gamePosition last with disabled game launch yields utilities only (#471)', () => {
  seedProfile({ gamePosition: 'last', launchAutomatically: false })

  expect(buildActiveProfileLaunchEntries('iracing').map((entry) => entry.key)).toEqual([
    'simhub',
    'crewchief'
  ])
})

test('invalid gamePosition values fall back to game-first (#471)', () => {
  seedProfile({ gamePosition: 'banana' })

  expect(buildActiveProfileLaunchEntries('iracing').map((entry) => entry.key)).toEqual([
    'iracing',
    'simhub',
    'crewchief'
  ])
})

test('buildNamedProfileLaunchEntries honors gamePosition last (#471)', () => {
  seedProfile({ gamePosition: 'last' })

  expect(buildNamedProfileLaunchEntries('iracing', 'p1').map((entry) => entry.key)).toEqual([
    'simhub',
    'crewchief',
    'iracing'
  ])
})

test('resolveActiveProfile falls back through stale ids, invalid entries, and legacy shapes', () => {
  expect(resolveActiveProfile(undefined)).toEqual({ id: 'default', name: 'Default' })

  // Stale activeProfileId (profile was deleted) → first valid profile.
  expect(
    resolveActiveProfile({
      activeProfileId: 'deleted',
      profiles: [{ id: 'p1', name: 'Race' }]
    })
  ).toEqual({ id: 'p1', name: 'Race' })

  // Corrupted entries are skipped when picking the fallback.
  expect(
    resolveActiveProfile({
      activeProfileId: 'deleted',
      profiles: [null, { name: 'no-id' }, { id: 'p2', name: 'Valid' }]
    } as unknown as StoredProfileEntry)
  ).toEqual({ id: 'p2', name: 'Valid' })

  // A set with no valid profiles still yields a usable default.
  expect(
    resolveActiveProfile({
      activeProfileId: 'x',
      profiles: [{ name: 'no-id' }]
    } as unknown as StoredProfileEntry)
  ).toEqual({ id: 'default', name: 'Default' })

  // Legacy flat profile (pre-named-sets) keeps its fields under the default id.
  expect(resolveActiveProfile({ launchAutomatically: false })).toEqual({
    id: 'default',
    name: 'Default',
    launchAutomatically: false
  })
})

test('getActiveStoredProfile resolves sets, stale ids, and legacy flat entries', () => {
  expect(getActiveStoredProfile(undefined)).toBeUndefined()

  const active = { id: 'p2', name: 'Race', trackingEnabled: true }
  expect(
    getActiveStoredProfile({
      activeProfileId: 'p2',
      profiles: [{ id: 'p1', name: 'Default' }, active]
    })
  ).toBe(active)

  expect(
    getActiveStoredProfile({
      activeProfileId: 'deleted',
      profiles: [{ id: 'p1', name: 'Default' }]
    })
  ).toEqual({ id: 'p1', name: 'Default' })

  const legacyProfile = { simhub: true }
  expect(getActiveStoredProfile(legacyProfile)).toBe(legacyProfile)
})

// Close-all and tracking both consume this list: a disabled utility leaking in
// means SimLauncher would kill processes the profile explicitly left alone.
test('getProfileTrackablePaths includes only the game, enabled utilities, and extra watched paths', () => {
  const profile = {
    utilities: [
      { id: 'simhub', enabled: true },
      { id: 'crewchief', enabled: false }
    ],
    trackedProcessPaths: ['C:/Tools/Extra.exe', 'c:\\tools\\extra.exe', 'C:/Tools/MissingTool.exe']
  }

  expect(
    getProfileTrackablePaths(
      'iracing',
      profile,
      { simhub: 'C:/Tools/SimHub.exe', crewchief: 'C:/Tools/CrewChief.exe' },
      { iracing: 'C:/Games/iRacingUI.exe' }
    )
  ).toEqual([
    // Game first, then enabled utilities, then extra watched paths — with the
    // disabled crewchief excluded, the separator/case duplicate deduped, and
    // the non-existent exe dropped.
    'C:/Games/iRacingUI.exe',
    'C:/Tools/SimHub.exe',
    'C:/Tools/Extra.exe'
  ])
})

// #929: the phantom-exit warning tells the user to add the child's image NAME
// from Task Manager under Secondary executables. A bare name is never a file
// relative to the CWD, so the existence check that guards path-scoped entries
// dropped it silently, and the app's own repair instruction could not work.
test('getProfileTrackablePaths keeps a bare secondary exe name, deduped by name (#929)', () => {
  const profile = {
    trackedProcessPaths: [
      'BeamNG.drive.x64.exe',
      'beamng.drive.x64.EXE',
      'notes.txt',
      'C:/Tools/MissingTool.exe'
    ]
  }

  expect(
    getProfileTrackablePaths('beamng', profile, {}, { beamng: 'C:/Games/BeamNG.drive.exe' })
  ).toEqual([
    // The game, then the bare name once: its case variant is the same image,
    // the .txt is not an executable of any shape, and a path-scoped entry is
    // still held to existence.
    'C:/Games/BeamNG.drive.exe',
    'BeamNG.drive.x64.exe'
  ])
})

test('getProfileTrackablePaths tolerates a missing profile and missing path records', () => {
  expect(
    getProfileTrackablePaths('iracing', undefined, undefined, {
      iracing: 'C:/Games/iRacingUI.exe'
    })
  ).toEqual(['C:/Games/iRacingUI.exe'])

  expect(getProfileTrackablePaths('iracing', undefined, undefined, undefined)).toEqual([])
})

// #591: tracking is ON unless the user turned it off, matching every profile
// boolean except closeAppsOnGameExit. Pinned explicitly because the difference
// between `!== false` and `=== true` is invisible in behavioural tests that all
// set the key: nobody has it set, so an inverted predicate would silently make
// every existing profile untracked, and the launch path would stop recording
// anything for anyone.
test('isProcessTrackingEnabled treats an absent flag as tracking ON (#591)', async () => {
  const { isProcessTrackingEnabled } = await import('../../src/main/profiles')

  expect(isProcessTrackingEnabled({})).toBe(true)
  expect(isProcessTrackingEnabled(undefined)).toBe(true)
  expect(isProcessTrackingEnabled({ trackingEnabled: true })).toBe(true)
  expect(isProcessTrackingEnabled({ trackingEnabled: false })).toBe(false)
})

test('getActiveProfileForGame resolves the active member of a profile set (#591)', async () => {
  const { getActiveProfileForGame } = await import('../../src/main/profiles')
  storeData.profiles = {
    ac: {
      activeProfileId: 'race',
      profiles: [
        { id: 'default', name: 'Default', trackingEnabled: false },
        { id: 'race', name: 'Race', trackingEnabled: true }
      ]
    }
  }

  expect(getActiveProfileForGame('ac')).toMatchObject({ id: 'race', trackingEnabled: true })
  expect(getActiveProfileForGame('unknown')).toBeUndefined()
})

// Moved here from launch.test.ts when the helper moved out of ipc/launch.ts
// (#782). That suite mocks this module, so its copy was answering: these have to
// run against the real implementation to mean anything.
test('getProfileLaunchEntryId distinguishes utility slots that share an executable path', () => {
  // Two custom-app slots configured with the same .exe but different keys (e.g.
  // one carries `--mode debug`, the other `--mode silent`). Everything that
  // diffs two profiles has to treat these as different entries, or a slot swap
  // neither stops nor relaunches, and a leaving slot's pending UAC handoff is
  // read as retained (regression for #397, follow-up to #357, reused by #782).
  const slot1 = { key: 'customapp1', path: 'C:/Tools/Shared Utility.exe' }
  const slot2 = { key: 'customapp2', path: 'C:/Tools/Shared Utility.exe' }

  expect(getProfileLaunchEntryId(slot1)).not.toBe(getProfileLaunchEntryId(slot2))
})

test('getProfileLaunchEntryId is case-insensitive for the executable path', () => {
  expect(getProfileLaunchEntryId({ key: 'customapp1', path: 'C:/Tools/Shared Utility.exe' })).toBe(
    getProfileLaunchEntryId({ key: 'customapp1', path: 'c:/Tools/shared utility.exe' })
  )
})

// #861: the game's arguments are taken from the profile the entries are built
// for, by key, and travel on the game entry only.
test('the game entry carries the profile game arguments, and only the game entry', () => {
  seedProfile({ gameArgs: '+XR' })
  storeData.appPaths = {
    simhub: 'C:/Tools/SimHub.exe',
    // #357: a slot may point at the game exe; it is still a utility and gets
    // nothing from the profile's game arguments.
    crewchief: 'C:/Games/iRacingUI.exe'
  }

  const entries = buildActiveProfileLaunchEntries('iracing')

  expect(entries).toEqual([
    { key: 'iracing', path: 'C:/Games/iRacingUI.exe', args: '+XR' },
    { key: 'simhub', path: 'C:/Tools/SimHub.exe' },
    { key: 'crewchief', path: 'C:/Games/iRacingUI.exe' }
  ])
})

test('a named launch uses the arguments of the profile it names (#861)', () => {
  seedProfile({ gameArgs: '+XR' })
  const profileSet = (storeData.profiles as Record<string, { profiles: unknown[] }>).iracing
  profileSet.profiles.push({ id: 'p2', name: 'Monitor', utilities: [], gameArgs: '-windowed' })

  expect(buildNamedProfileLaunchEntries('iracing', 'p2')[0]).toEqual({
    key: 'iracing',
    path: 'C:/Games/iRacingUI.exe',
    args: '-windowed'
  })
})

test('no game arguments means no args field, so nothing extra reaches argv (#861)', () => {
  seedProfile({ gameArgs: '   ' })

  expect(buildActiveProfileLaunchEntries('iracing')[0]).toEqual({
    key: 'iracing',
    path: 'C:/Games/iRacingUI.exe'
  })
})

test('the arguments are not part of a launch entry identity (#861)', () => {
  expect(
    getProfileLaunchEntryId({ key: 'iracing', path: 'C:/Games/iRacingUI.exe', args: '+XR' })
  ).toBe(getProfileLaunchEntryId({ key: 'iracing', path: 'C:/Games/iRacingUI.exe' }))
})

// #873: the switch handler cancels the leaving slots' prompts before the store
// knows which profile is active, so it names both profiles. Slot membership,
// not launch entries: a slot whose path was cleared builds no entry, yet its
// prompt still belongs to the profile being left (CodeRabbit on #1128).
test('getNamedProfileLeavingKeys names the slots only the outgoing profile enables', () => {
  storeData.appPaths = { simhub: 'C:/Tools/SimHub.exe' }
  storeData.customSlots = 1
  storeData.profiles = {
    iracing: {
      activeProfileId: 'quiet',
      profiles: [
        {
          id: 'quiet',
          name: 'Quiet',
          utilities: [
            { id: 'simhub', enabled: true },
            // No path configured any more, and still leaving.
            { id: 'customapp1', enabled: true }
          ]
        },
        { id: 'loud', name: 'Loud', utilities: [{ id: 'simhub', enabled: true }] }
      ]
    }
  }

  expect(getNamedProfileLeavingKeys('iracing', 'quiet', 'loud')).toEqual(['customapp1'])
  expect(getNamedProfileLeavingKeys('iracing', 'loud', 'quiet')).toEqual([])
  expect(getNamedProfileLeavingKeys('iracing', 'quiet', 'quiet')).toEqual([])
})

// #987: a profile's apps split into the ones that start with Launch and the
// ones that wait for the game's own process. Nothing calls a phase yet, so the
// first test pins that every existing caller still gets exactly what it got
// before: the snapshots were written against the 1.3.1 code (main at 153b57d).
describe('launch phases (#987)', () => {
  function seedSplitProfile(profileFields: Record<string, unknown>) {
    storeData.gamePaths = { ac: 'C:/Games/ContentManager.exe' }
    storeData.appPaths = {
      garage61: 'C:/Tools/Garage61.exe',
      simhub: 'C:/Tools/SimHub.exe',
      crewchief: 'C:/Tools/CrewChief.exe',
      customapp1: 'C:/Tools/Overlay.exe'
    }
    storeData.customSlots = 1
    storeData.profiles = {
      ac: {
        activeProfileId: 'vr',
        profiles: [
          {
            id: 'vr',
            name: 'VR',
            gameArgs: '-vr',
            utilities: [
              { id: 'crewchief', enabled: true, startWhen: 'gameRunning' },
              { id: 'simhub', enabled: true },
              { id: 'customapp1', enabled: true, startWhen: 'gameRunning' },
              { id: 'garage61', enabled: false }
            ],
            ...profileFields
          }
        ]
      }
    }
  }

  const keys = (entries: { key: string }[]) => entries.map((entry) => entry.key)

  test('without a phase every entry is returned as today', () => {
    seedSplitProfile({ gamePosition: 'first' })
    expect(buildActiveProfileLaunchEntries('ac')).toMatchInlineSnapshot(`
      [
        {
          "args": "-vr",
          "key": "ac",
          "path": "C:/Games/ContentManager.exe",
        },
        {
          "key": "crewchief",
          "path": "C:/Tools/CrewChief.exe",
        },
        {
          "key": "simhub",
          "path": "C:/Tools/SimHub.exe",
        },
        {
          "key": "customapp1",
          "path": "C:/Tools/Overlay.exe",
        },
      ]
    `)
    expect(buildNamedProfileLaunchEntries('ac', 'vr')).toEqual(
      buildActiveProfileLaunchEntries('ac')
    )

    seedSplitProfile({ gamePosition: 'last' })
    expect(buildActiveProfileLaunchEntries('ac')).toMatchInlineSnapshot(`
      [
        {
          "key": "crewchief",
          "path": "C:/Tools/CrewChief.exe",
        },
        {
          "key": "simhub",
          "path": "C:/Tools/SimHub.exe",
        },
        {
          "key": "customapp1",
          "path": "C:/Tools/Overlay.exe",
        },
        {
          "args": "-vr",
          "key": "ac",
          "path": "C:/Games/ContentManager.exe",
        },
      ]
    `)
    expect(buildNamedProfileLaunchEntries('ac', 'vr')).toEqual(
      buildActiveProfileLaunchEntries('ac')
    )
  })

  test('phase launch returns the game and the with-Launch utilities in order', () => {
    seedSplitProfile({
      gamePosition: 'first',
      utilities: [
        { id: 'simhub', enabled: true },
        { id: 'crewchief', enabled: true, startWhen: 'gameRunning' },
        { id: 'garage61', enabled: true }
      ]
    })
    expect(keys(buildActiveProfileLaunchEntries('ac', 'launch'))).toEqual([
      'ac',
      'simhub',
      'garage61'
    ])
    // The game keeps its arguments in its phase.
    expect(buildActiveProfileLaunchEntries('ac', 'launch')[0]).toEqual({
      key: 'ac',
      path: 'C:/Games/ContentManager.exe',
      args: '-vr'
    })

    seedSplitProfile({
      gamePosition: 'last',
      utilities: [
        { id: 'simhub', enabled: true },
        { id: 'crewchief', enabled: true, startWhen: 'gameRunning' },
        { id: 'garage61', enabled: true }
      ]
    })
    expect(keys(buildActiveProfileLaunchEntries('ac', 'launch'))).toEqual([
      'simhub',
      'garage61',
      'ac'
    ])
    expect(keys(buildNamedProfileLaunchEntries('ac', 'vr', 'launch'))).toEqual([
      'simhub',
      'garage61',
      'ac'
    ])
  })

  test('phase gameRunning never returns the game', () => {
    for (const gamePosition of ['first', 'last']) {
      seedSplitProfile({ gamePosition })
      // Stored order, and a disabled app is not started in either phase.
      expect(keys(buildActiveProfileLaunchEntries('ac', 'gameRunning'))).toEqual([
        'crewchief',
        'customapp1'
      ])
      expect(keys(buildNamedProfileLaunchEntries('ac', 'vr', 'gameRunning'))).toEqual([
        'crewchief',
        'customapp1'
      ])
    }
  })

  test('gamePosition first with launchAutomatically off is not read as consent to wait', () => {
    // A 1.3.1 profile: nothing in it says "wait for the game".
    seedSplitProfile({
      gamePosition: 'first',
      launchAutomatically: false,
      utilities: [
        { id: 'simhub', enabled: true },
        { id: 'crewchief', enabled: true }
      ]
    })
    const profile = resolveActiveProfile(
      (storeData.profiles as Record<string, StoredProfileEntry>).ac
    )

    expect(hasGameRunningUtilities(profile)).toBe(false)
    expect(buildActiveProfileLaunchEntries('ac', 'gameRunning')).toEqual([])
    expect(keys(buildActiveProfileLaunchEntries('ac', 'launch'))).toEqual(['simhub', 'crewchief'])
    expect(buildActiveProfileLaunchEntries('ac', 'launch')).toEqual(
      buildActiveProfileLaunchEntries('ac')
    )
  })

  test('a legacy flat-boolean profile starts everything with Launch', () => {
    storeData.gamePaths = { ac: 'C:/Games/acs.exe' }
    storeData.appPaths = { simhub: 'C:/Tools/SimHub.exe' }
    storeData.customSlots = 1
    storeData.profiles = { ac: { simhub: true } }

    expect(keys(buildActiveProfileLaunchEntries('ac', 'launch'))).toEqual(['ac', 'simhub'])
    expect(buildActiveProfileLaunchEntries('ac', 'gameRunning')).toEqual([])
    expect(hasGameRunningUtilities({ simhub: true })).toBe(false)
  })

  test('hasGameRunningUtilities counts only an enabled app that waits for the game', () => {
    expect(hasGameRunningUtilities({})).toBe(false)
    expect(hasGameRunningUtilities({ utilities: [{ id: 'simhub', enabled: true }] })).toBe(false)
    expect(
      hasGameRunningUtilities({
        utilities: [{ id: 'crewchief', enabled: false, startWhen: 'gameRunning' }]
      })
    ).toBe(false)
    expect(
      hasGameRunningUtilities({
        utilities: [{ id: 'crewchief', enabled: true, startWhen: 'launch' }]
      })
    ).toBe(false)
    expect(
      hasGameRunningUtilities({
        utilities: [
          { id: 'simhub', enabled: true },
          { id: 'crewchief', enabled: true, startWhen: 'gameRunning' }
        ]
      })
    ).toBe(true)
  })
})
