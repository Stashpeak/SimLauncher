import { describe, expect, test } from 'vitest'

import { getSwitchGameArgsNote } from '../../src/renderer/src/lib/switchGameArgsNote'

// #861: a profile switch never restarts the game, so when the incoming profile
// would give the game different arguments, the switch toast says when they
// apply. The note is a sentence folded into that one toast (GameRow).
const LMU = { name: 'Le Mans Ultimate' }
const NOTE = 'New game arguments apply the next time Le Mans Ultimate launches.'

describe('getSwitchGameArgsNote', () => {
  test('notes different arguments while the game runs', () => {
    expect(getSwitchGameArgsNote(true, { gameArgs: '' }, { gameArgs: '+XR' }, LMU)).toBe(NOTE)
    expect(getSwitchGameArgsNote(true, { gameArgs: '+XR' }, {}, LMU)).toBe(NOTE)
  })

  test('says nothing when the game is not running', () => {
    expect(getSwitchGameArgsNote(false, {}, { gameArgs: '+XR' }, LMU)).toBeNull()
  })

  test('says nothing when the arguments match, compared normalized', () => {
    expect(getSwitchGameArgsNote(true, { gameArgs: '+XR' }, { gameArgs: ' +XR ' }, LMU)).toBeNull()
  })

  // A profile that does not launch the game passes nothing, whatever it keeps.
  test('compares what each profile would actually pass', () => {
    expect(
      getSwitchGameArgsNote(
        true,
        { launchAutomatically: false, gameArgs: '+XR' },
        { gameArgs: '+XR' },
        LMU
      )
    ).toBe(NOTE)
    expect(
      getSwitchGameArgsNote(true, {}, { launchAutomatically: false, gameArgs: '+XR' }, LMU)
    ).toBeNull()
  })
})
