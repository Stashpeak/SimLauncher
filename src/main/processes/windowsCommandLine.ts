/**
 * Turning an argv array back into the one command-line string Windows passes
 * to a process. Kept out of `spawn.ts` so the rule can be pinned on its own
 * terms and the sequence stays inside its code-line budget (#918). Exported
 * for `spawn.ts` and its unit tests, not part of the processes barrel surface.
 */

/**
 * Quote one argument so the MSVC runtime and CommandLineToArgvW, which is how
 * almost every Windows program splits its command line, read it back as
 * exactly this string.
 *
 * This is the rule libuv's `quote_cmd_arg` applies when Node spawns with an
 * args array, so an elevated launch hands an app the same command line as a
 * normal one (#1098):
 * - an empty argument becomes `""`, or it would vanish;
 * - one without a space, tab or `"` goes through verbatim;
 * - anything else is wrapped in quotes. Inside them, a run of n backslashes
 *   before a `"` becomes 2n + 1 backslashes and the quote, and a run of n
 *   backslashes at the very end becomes 2n, so the closing quote stays a
 *   closing quote. Backslashes anywhere else are literal and stay as they are.
 */
export function quoteWindowsArgument(argument: string): string {
  if (argument.length === 0) {
    return '""'
  }
  if (!/[ \t"]/.test(argument)) {
    return argument
  }

  let quoted = ''
  let backslashes = 0
  for (const char of argument) {
    if (char === '\\') {
      backslashes += 1
      continue
    }
    quoted +=
      char === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${char}`
    backslashes = 0
  }
  return `"${quoted}${'\\'.repeat(backslashes * 2)}"`
}

/**
 * The arguments part of a command line (everything after the program), each
 * argument quoted by `quoteWindowsArgument` and separated by one space.
 *
 * The elevated launch needs this because PowerShell's `Start-Process` joins an
 * `-ArgumentList` array with spaces and quotes nothing, so `C:\My Path\`
 * arrived as two arguments (#1098). Handing it one finished string bypasses
 * that join: a single string is passed through as is.
 */
export function buildWindowsArgumentLine(args: readonly string[]): string {
  return args.map(quoteWindowsArgument).join(' ')
}
