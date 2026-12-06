import { describe, expect, test } from 'vitest'

import {
  buildWindowsArgumentLine,
  quoteWindowsArgument
} from '../../src/main/processes/windowsCommandLine'
import { commandLineToArgv } from './commandLineToArgv'

// #1098: the elevated launch hands Start-Process one finished command line, so
// the quoting has to survive the parser every Windows program uses on it.

describe('quoteWindowsArgument', () => {
  // The expected input/output pairs from the comment on libuv's
  // quote_cmd_arg, which quotes Node's normal spawn. Matching them is what
  // makes an elevated launch and a normal one hand an app the same line.
  test.each([
    [String.raw`hello"world`, String.raw`"hello\"world"`],
    [String.raw`hello""world`, String.raw`"hello\"\"world"`],
    [String.raw`hello\world`, String.raw`hello\world`],
    [String.raw`hello\\world`, String.raw`hello\\world`],
    [String.raw`hello\"world`, String.raw`"hello\\\"world"`],
    [String.raw`hello\\"world`, String.raw`"hello\\\\\"world"`],
    // A plain string: a raw template cannot end in a backslash.
    ['hello world\\', '"hello world\\\\"']
  ])('quotes %s as libuv does', (argument, expected) => {
    expect(quoteWindowsArgument(argument)).toBe(expected)
  })

  test('keeps an empty argument as "" instead of dropping it', () => {
    expect(quoteWindowsArgument('')).toBe('""')
    expect(commandLineToArgv(buildWindowsArgumentLine(['', '-x', '']))).toEqual(['', '-x', ''])
  })

  test('quotes a tab as well as a space', () => {
    expect(quoteWindowsArgument('a\tb')).toBe('"a\tb"')
  })
})

describe('buildWindowsArgumentLine', () => {
  test('is empty for no arguments, so the caller can leave -ArgumentList out', () => {
    expect(buildWindowsArgumentLine([])).toBe('')
  })

  // The six Custom Args measured in #1098, as `parseCommandLineArgs` hands
  // them over. On main all but the last arrived split.
  test.each([
    [['--path', 'C:/Users/Driver/Sim Configs', '--vr']],
    [['C:\\My Path\\', '--flag']],
    [['\\\\server\\share dir\\', '-x']],
    [['--key=C:\\a b\\', 'next']],
    [['--name', 'Lap " time']],
    [['+XR']]
  ])('round-trips %j through a strict Windows parser', (args) => {
    expect(commandLineToArgv(buildWindowsArgumentLine(args))).toEqual(args)
  })

  test('round-trips arbitrary arguments built from the characters that matter', () => {
    // Seeded (mulberry32), so a failure names the same input on every run. Not
    // a plain LCG: its low bits repeat every few draws, and with one this test
    // stayed green on a quoter that left tabs unquoted.
    let seed = 0x1098
    const next = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return (t ^ (t >>> 14)) >>> 0
    }
    const alphabet = ['a', ' ', '\t', '\\', '"', 'é', ':', '=']

    for (let run = 0; run < 3000; run += 1) {
      const args = Array.from({ length: next() % 5 }, () =>
        Array.from({ length: next() % 9 }, () => alphabet[next() % alphabet.length]).join('')
      )
      const line = buildWindowsArgumentLine(args)
      expect({ args, parsed: commandLineToArgv(line) }).toEqual({ args, parsed: args })
    }
  })

  // The oracle has to be able to fail. Fed main's old behaviour, a plain
  // space join, it reads the measured case back split.
  test('the oracle catches the plain space join this replaces', () => {
    expect(commandLineToArgv(['C:\\My Path\\', '--flag'].join(' '))).toEqual([
      'C:\\My',
      'Path\\',
      '--flag'
    ])
  })
})
