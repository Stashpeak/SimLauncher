import { describe, expect, test } from 'vitest'

import {
  MAX_LAUNCH_ARGS_LENGTH,
  getEffectiveGameArgs,
  getLaunchArgsRejectReason,
  getStorableLaunchArgs,
  normalizeLaunchArgs
} from '../../src/shared/launchArgs'

// #861: the one rule for an arguments string, shared by the profile editor and
// the store. Characters are built from their code points so the test source
// shows which one is meant; a pasted invisible character is the very thing
// being tested and would be invisible here too.
const ch = (codePoint: number) => String.fromCharCode(codePoint)

describe('normalizeLaunchArgs', () => {
  // All of these already separate arguments today (`parseCommandLineArgs`
  // splits on JS \s), so turning them into a space changes nothing that runs,
  // only what the import preview shows.
  test.each([
    ['tab', 0x09],
    ['line feed', 0x0a],
    ['vertical tab', 0x0b],
    ['form feed', 0x0c],
    ['carriage return', 0x0d],
    ['line separator', 0x2028],
    ['paragraph separator', 0x2029],
    ['byte order mark', 0xfeff]
  ])('turns a %s into a space', (_name, codePoint) => {
    expect(normalizeLaunchArgs(`+X${ch(codePoint)}R`)).toBe('+X R')
    expect(getLaunchArgsRejectReason(`+X${ch(codePoint)}R`)).toBeNull()
  })

  test('trims after normalizing, so a pasted trailing newline is not stored', () => {
    expect(normalizeLaunchArgs(`  +XR${ch(0x0d)}${ch(0x0a)}`)).toBe('+XR')
  })
})

describe('getLaunchArgsRejectReason', () => {
  test.each([
    ['right-to-left override', 0x202e],
    ['left-to-right embedding', 0x202a],
    ['zero-width space', 0x200b],
    ['zero-width joiner', 0x200d],
    ['soft hyphen', 0x00ad],
    ['NUL', 0x00],
    ['escape', 0x1b],
    ['next line (C1)', 0x85],
    ['lone surrogate', 0xd800]
  ])('rejects a %s as an invalid character', (_name, codePoint) => {
    expect(getLaunchArgsRejectReason(`-dx11${ch(codePoint)}`)).toBe('invalid-character')
    expect(getStorableLaunchArgs(`-dx11${ch(codePoint)}`)).toBeUndefined()
  })

  // Visible, and legal in a Windows file name, so changing them could point a
  // quoted path somewhere else.
  test.each([
    ['no-break space', 0x00a0],
    ['ideographic space', 0x3000],
    ['em space', 0x2003]
  ])('keeps a %s as it is', (_name, codePoint) => {
    const value = `"C:/My${ch(codePoint)}Games/config.ini"`
    expect(getLaunchArgsRejectReason(value)).toBeNull()
    expect(getStorableLaunchArgs(value)).toBe(value)
  })

  test('measures the length after normalizing and trimming', () => {
    const atLimit = 'x'.repeat(MAX_LAUNCH_ARGS_LENGTH)
    expect(getLaunchArgsRejectReason(atLimit)).toBeNull()
    expect(getLaunchArgsRejectReason(`   ${atLimit}${ch(0x0a)}`)).toBeNull()
    expect(getLaunchArgsRejectReason(`${atLimit}x`)).toBe('too-long')
  })

  test('accepts an empty value as "no arguments", which is not stored', () => {
    expect(getLaunchArgsRejectReason('')).toBeNull()
    expect(getStorableLaunchArgs('   ')).toBeUndefined()
  })

  test('rejects a value that is not a string', () => {
    expect(getLaunchArgsRejectReason(42)).toBe('invalid-character')
    expect(getStorableLaunchArgs(42)).toBeUndefined()
  })
})

describe('getEffectiveGameArgs', () => {
  test('is the stored value when the profile launches the game', () => {
    expect(getEffectiveGameArgs({ gameArgs: '+XR' })).toBe('+XR')
    expect(getEffectiveGameArgs({ launchAutomatically: true, gameArgs: '+XR' })).toBe('+XR')
  })

  test('is empty when the profile does not launch the game, even with a stored value', () => {
    expect(getEffectiveGameArgs({ launchAutomatically: false, gameArgs: '+XR' })).toBe('')
  })

  test('is empty for a missing or rejected value', () => {
    expect(getEffectiveGameArgs({})).toBe('')
    expect(getEffectiveGameArgs({ gameArgs: `+XR${ch(0x202e)}` })).toBe('')
  })
})
