#!/usr/bin/env node
import fs from 'node:fs'
import { isMainModule } from './isMainModule.mjs'
import {
  ATTEMPTS,
  FETCH_FLAGS,
  annotate,
  isAuditAnswer,
  isAuditReport,
  retryUntilUsable,
  runNpmJson
} from './auditShippedRuntime.mjs'

// Release gate on the production dependency tree, `npm audit --omit=dev`
// with the outcome classified. See #920.
//
// The bare `npm audit --omit=dev` it replaces exited 1 both for a real
// advisory and for a registry it could not reach, so on release day a 503
// stopped the release looking exactly like a vulnerability. The decision of
// 2026-09-04 on #920 was to keep the gate and make it tell the two apart:
//
// - FAIL (exit 1) when the report lists any vulnerable production package.
//   That is the bare command's own rule (npm's default audit level fails on
//   any finding), kept as it was: this change is about outages, not about
//   what counts as a finding.
// - COULD NOT CHECK (exit 2) when npm gives no usable answer after the
//   retries, or answers in a form this script cannot read. Never a pass: the
//   release stops, but says why, and the runtime audit that follows reads the
//   same endpoint, so an outage would stop it there anyway.
//
// Same transport rules as auditShippedRuntime.mjs, imported rather than
// copied: npm never retries the audit POST, so the retry lives here, each
// attempt is bounded by a short fetch-timeout, and an answer is told from an
// outage by `auditReportVersion`, never by an error string.
//
// Usage: npm run audit:prod. Judges the project in the current directory;
// needs only package-lock.json.

/**
 * The question put to npm. Exported so a test pins the flags: losing
 * `--omit=dev` would judge build tooling that never ships, and losing a fetch
 * flag brings back the five-minute single attempt.
 */
export const PRODUCTION_AUDIT_QUERY = {
  args: ['audit', '--json', '--omit=dev', ...FETCH_FLAGS],
  isAnswer: isAuditAnswer
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** One line per vulnerable package: severity, and the advisories or dependency behind it. */
function describeVulnerability(name, entry) {
  const via = Array.isArray(entry?.via) ? entry.via : []
  const advisories = via
    .filter(isObject)
    .map(
      (advisory) => `${advisory.title ?? 'advisory'} (${advisory.url ?? advisory.source ?? '?'})`
    )
  const through = via.filter((item) => typeof item === 'string')
  const parts = [...new Set(advisories)]
  if (through.length > 0) parts.push(`through ${through.join(', ')}`)
  return `${name} [${entry?.severity ?? 'unknown'}]${parts.length ? `: ${parts.join('; ')}` : ''}`
}

/**
 * The whole decision, pure, so it is tested on captured npm output without a
 * registry.
 *
 * @param {unknown} audit parsed `npm audit --json --omit=dev`, or undefined if npm printed no JSON
 * @returns {{ exitCode: 0 | 1 | 2, errors: string[], unchecked: string[], unreadable: string[], report: string[] }}
 */
export function evaluateProductionAudit(audit) {
  const errors = []
  const unchecked = []
  const unreadable = []
  const report = []

  if (!isAuditAnswer(audit)) {
    const message = isObject(audit) ? (audit.message ?? audit.error?.summary) : undefined
    unchecked.push(
      audit === undefined
        ? 'npm audit printed no JSON'
        : `npm audit returned no report${message ? `: ${message}` : ''}`
    )
  } else if (!isAuditReport(audit)) {
    unreadable.push(
      `npm audit returned a report this script does not understand (version ${JSON.stringify(audit.auditReportVersion)})\n` +
        '  npm answered, so re-running will not help: update scripts/auditProductionDeps.mjs to read it'
    )
  } else {
    const vulnerable = Object.entries(audit.vulnerabilities)
    for (const [name, entry] of vulnerable) errors.push(describeVulnerability(name, entry))
    const dependencies = audit.metadata?.dependencies?.prod
    report.push(
      vulnerable.length === 0
        ? `no vulnerable production packages${Number.isInteger(dependencies) ? ` (${dependencies} checked)` : ''}`
        : `${vulnerable.length} vulnerable production package(s)`
    )
  }

  const exitCode = errors.length > 0 ? 1 : unchecked.length > 0 || unreadable.length > 0 ? 2 : 0
  return { exitCode, errors, unchecked, unreadable, report }
}

const LABELS = { 0: 'PASS', 1: 'FAIL', 2: 'COULD NOT CHECK' }

function print(result) {
  const inActions = Boolean(process.env.GITHUB_ACTIONS)
  const log = (prefix, message) =>
    console.log(inActions ? annotate('error', message) : `${prefix}: ${message}`)

  console.log('Production dependency audit (#920)')
  for (const line of result.report) console.log(`  ${line}`)
  for (const message of result.errors) log('FAIL', message)
  for (const message of result.unchecked) log('COULD NOT CHECK', message)
  for (const message of result.unreadable) log('COULD NOT READ', message)

  console.log(`\nResult: ${LABELS[result.exitCode]}`)
  if (result.exitCode === 1) {
    console.log(
      'A production dependency has an advisory. Update it (npm audit fix, or an override\n' +
        'in package.json), merge the fix, then move the tag onto it: a re-run checks out\n' +
        'the same tagged commit. See "Release production audit" in AGENTS.md.'
    )
  } else if (result.unchecked.length > 0) {
    console.log(
      `npm gave no usable answer after ${ATTEMPTS} attempts (its error is above). This says\n` +
        'nothing about the dependencies. Re-run once the registry recovers (#920).'
    )
  } else if (result.unreadable.length > 0) {
    console.log(
      'npm answered in a form this script cannot read (see above), so a re-run returns\n' +
        'the same answer: update scripts/auditProductionDeps.mjs.'
    )
  }

  // #920: which outcome happened belongs in the job summary, so a stopped
  // release is diagnosable without opening the log.
  if (process.env.GITHUB_STEP_SUMMARY) {
    const item = (text) => `- ${text.replace(/</g, '&lt;')}`
    const bullets = (title, items) =>
      items.length ? `\n**${title}**\n\n${items.map(item).join('\n')}\n` : ''
    const summary =
      `### Production dependency audit: ${LABELS[result.exitCode]}\n\n` +
      result.report.map(item).join('\n') +
      '\n' +
      bullets('Vulnerable production packages', result.errors) +
      bullets('Could not check (npm gave no answer)', result.unchecked) +
      bullets('Could not read (npm answered in an unknown form)', result.unreadable)
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
    } catch {
      // The summary is a convenience; the annotations and exit code carry the result.
    }
  }
}

async function main() {
  const { args, isAnswer } = PRODUCTION_AUDIT_QUERY
  const audit = await retryUntilUsable(() => runNpmJson(args), isAnswer, {
    onRetry: (attempt) =>
      console.log(`npm audit: no usable answer on attempt ${attempt} of ${ATTEMPTS}, retrying`)
  })
  const result = evaluateProductionAudit(audit)
  print(result)
  process.exitCode = result.exitCode
}

// Importing this module for its rules must not run the check.
if (isMainModule(import.meta.url)) {
  await main()
}
