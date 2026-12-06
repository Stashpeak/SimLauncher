/**
 * isGameExeRunning decides whether the green "Running" dot on a game and the
 * "<game> is now running" announcement fire. Both must mean the GAME ITSELF is
 * running — not merely that a companion (e.g. SimHub) under the same profile is
 * up, which is what the runningStatus[key] aggregate would wrongly report (#587).
 *
 * Since #874/#946 the answer comes from the `role` main sets on every entry, not
 * from a path comparison against the configured game path, so a repointed game
 * path and a "Secondary executables to watch" entry both still count.
 */

import { describe, expect, test } from 'vitest'

import { findGameExeRunningApp, isGameExeRunning } from '../../src/renderer/src/lib/runningGame'

const acGame = { path: 'C:\\Games\\AssettoCorsa\\acs.exe', gameKey: 'ac', role: 'game' as const }
const simhub = {
  path: 'C:\\Program Files\\SimHub\\SimHubWPF.exe',
  gameKey: 'ac',
  role: 'companion' as const
}

describe('isGameExeRunning', () => {
  test('true when an entry with the game role is running for its key', () => {
    expect(isGameExeRunning([acGame, simhub], 'ac')).toBe(true)
  })

  test('false when only a companion under the same key is running (#587)', () => {
    expect(isGameExeRunning([simhub], 'ac')).toBe(false)
  })

  test('false when nothing for the game is running', () => {
    expect(isGameExeRunning([], 'ac')).toBe(false)
  })

  test('requires the gameKey to match, not just the role', () => {
    expect(isGameExeRunning([{ ...acGame, gameKey: 'acc' }], 'ac')).toBe(false)
  })

  // The two cases a path comparison got wrong. Neither path equals the game
  // path configured now, and both are the game.
  test('true for a game whose configured path was repointed mid-session (#874)', () => {
    expect(isGameExeRunning([{ ...acGame, path: 'C:\\Old\\acs.exe' }], 'ac')).toBe(true)
  })

  test('true for a secondary named by image name, such as acs.exe behind Content Manager (#946)', () => {
    expect(isGameExeRunning([{ path: 'acs.exe', gameKey: 'ac', role: 'game' }], 'ac')).toBe(true)
  })
})

// findGameExeRunningApp underpins isGameExeRunning but returns the matching entry
// itself, so the game icon can read that entry's warning + dismiss path for the
// stuck-dot Dismiss menu (#737).
describe('findGameExeRunningApp', () => {
  test('returns the matching entry, preserving its extra fields', () => {
    const warned = { ...acGame, warning: 'stub exited' }
    expect(findGameExeRunningApp([simhub, warned], 'ac')).toBe(warned)
  })

  test('returns undefined when only a companion is running (#587)', () => {
    expect(findGameExeRunningApp([simhub], 'ac')).toBeUndefined()
  })

  test('requires the gameKey to match, not just the role', () => {
    expect(findGameExeRunningApp([{ ...acGame, gameKey: 'acc' }], 'ac')).toBeUndefined()
  })

  // A launcher stub's warning and a secondary that was already up at launch can
  // stand together (#984). The warning is what the Dismiss menu has to reach.
  test('prefers the game entry carrying a warning over one without', () => {
    const secondary = { path: 'acs.exe', gameKey: 'ac', role: 'game' as const }
    const warned = { ...acGame, path: 'C:\\Games\\Stub.exe', warning: 'stub exited' }
    expect(findGameExeRunningApp([secondary, warned], 'ac')).toBe(warned)
  })

  test('returns the first game entry when none carries a warning', () => {
    const secondary = { path: 'acs.exe', gameKey: 'ac', role: 'game' as const }
    expect(findGameExeRunningApp([secondary, acGame], 'ac')).toBe(secondary)
  })
})
