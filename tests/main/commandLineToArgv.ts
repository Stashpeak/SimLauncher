/**
 * A strict reading of how the Microsoft C runtime and CommandLineToArgvW split
 * the arguments part of a command line (everything after the program). The
 * test oracle for `src/main/processes/windowsCommandLine.ts` (#1098).
 *
 * Deliberately NOT `parseCommandLineArgs`: that one bends the rules for quoted
 * paths that end in a backslash (#504), so it would agree with a quoting bug
 * exactly where one is most likely.
 *
 * The rules, from Microsoft's "Parsing C++ command-line arguments":
 * - a space or tab outside quotes separates arguments;
 * - an unescaped `"` opens or closes a quoted part, and is not kept;
 * - 2n backslashes before a `"` give n backslashes, and the quote acts as one;
 * - 2n + 1 backslashes before a `"` give n backslashes and a literal `"`;
 * - backslashes anywhere else are literal.
 *
 * The parsers disagree on `""` inside a quoted part, and on a quote left open
 * at the end. Both throw here: a correct quoter never writes either, so meeting
 * one is already a failure.
 */
export function commandLineToArgv(line: string): string[] {
  const args: string[] = []
  let current = ''
  let inQuotes = false
  // An argument can be empty (`""`), so "something was read" is tracked apart
  // from the text itself.
  let started = false
  let index = 0

  while (index < line.length) {
    const char = line[index]

    if (char === '\\') {
      let count = 0
      while (line[index] === '\\') {
        count += 1
        index += 1
      }
      if (line[index] === '"') {
        current += '\\'.repeat(Math.floor(count / 2))
        if (count % 2 === 1) {
          current += '"'
          index += 1
        }
        // Even run: the quote is left for the next pass, where it toggles.
      } else {
        current += '\\'.repeat(count)
      }
      started = true
      continue
    }

    if (char === '"') {
      if (inQuotes && line[index + 1] === '"') {
        throw new Error(
          `"" inside a quoted part at ${index}, read differently by each parser: ${line}`
        )
      }
      inQuotes = !inQuotes
      started = true
      index += 1
      continue
    }

    if ((char === ' ' || char === '\t') && !inQuotes) {
      if (started) {
        args.push(current)
        current = ''
        started = false
      }
      index += 1
      continue
    }

    current += char
    started = true
    index += 1
  }

  if (inQuotes) {
    throw new Error(`quote left open at the end: ${line}`)
  }
  if (started) {
    args.push(current)
  }
  return args
}
