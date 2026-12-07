import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  PRODUCTION_AUDIT_QUERY,
  evaluateProductionAudit
  // @ts-expect-error - plain .mjs repo tooling, no type declarations by design
} from '../../scripts/auditProductionDeps.mjs'
// @ts-expect-error - plain .mjs repo tooling, no type declarations by design
import { retryUntilUsable } from '../../scripts/auditShippedRuntime.mjs'

/**
 * Guards the release audit of production dependencies (#920): a finding and
 * an outage must no longer leave through the same exit code.
 *
 * Every payload below is real `npm audit --json --omit=dev` output captured on
 * 2026-12-07 (trimmed to the fields the script reads): this repository's tree,
 * a throwaway project locking lodash 4.17.20 and minimist 1.2.5, and the same
 * command against a registry that refuses the connection. #920 asked for a
 * captured failure payload rather than one inferred from npm's source.
 */

type Result = {
  exitCode: 0 | 1 | 2
  errors: string[]
  unchecked: string[]
  unreadable: string[]
  report: string[]
}

const evaluate = (audit: unknown): Result => evaluateProductionAudit(audit)

const healthy = {
  auditReportVersion: 2,
  vulnerabilities: {},
  metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
    dependencies: { prod: 52, dev: 534, optional: 111, peer: 0, peerOptional: 0, total: 605 }
  }
}

const vulnerable = {
  auditReportVersion: 2,
  vulnerabilities: {
    lodash: {
      name: 'lodash',
      severity: 'high',
      isDirect: true,
      via: [
        {
          source: 1106913,
          name: 'lodash',
          dependency: 'lodash',
          title: 'Command Injection in lodash',
          url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm',
          severity: 'high',
          range: '<4.17.21'
        }
      ]
    },
    minimist: {
      name: 'minimist',
      severity: 'critical',
      isDirect: true,
      via: [
        {
          source: 1097678,
          name: 'minimist',
          dependency: 'minimist',
          title: 'Prototype Pollution in minimist',
          url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h',
          severity: 'critical',
          range: '>=1.0.0 <1.2.6'
        }
      ]
    }
  },
  metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 1, total: 2 },
    dependencies: { prod: 3, dev: 5, optional: 1, peer: 0, peerOptional: 0, total: 7 }
  }
}

// npm exits 1 with this on stdout, the same exit code as `vulnerable`.
const outage = {
  message:
    'request to http://127.0.0.1:9/-/npm/v1/security/advisories/bulk failed, reason: connect ECONNREFUSED 127.0.0.1:9',
  error: { summary: '', detail: '' }
}

describe('evaluateProductionAudit', () => {
  it('passes a tree with no vulnerable production package', () => {
    const result = evaluate(healthy)
    expect(result.exitCode).toBe(0)
    expect(result.report).toEqual(['no vulnerable production packages (52 checked)'])
  })

  it('fails on a vulnerable production package and names each one with its advisory', () => {
    const result = evaluate(vulnerable)
    expect(result.exitCode).toBe(1)
    expect(result.errors).toEqual([
      expect.stringMatching(/^lodash \[high\]: .*GHSA-35jh-r3h4-6jhm/),
      expect.stringMatching(/^minimist \[critical\]: .*GHSA-xvch-5gv4-984h/)
    ])
  })

  it('names a package flagged only through a dependency', () => {
    const result = evaluate({
      ...healthy,
      vulnerabilities: { parent: { name: 'parent', severity: 'moderate', via: ['child'] } }
    })
    expect(result.exitCode).toBe(1)
    expect(result.errors).toEqual(['parent [moderate]: through child'])
  })

  it('reports an outage as could not check, not as a finding', () => {
    const result = evaluate(outage)
    expect(result.exitCode).toBe(2)
    expect(result.errors).toEqual([])
    expect(result.unchecked).toEqual([expect.stringContaining('ECONNREFUSED')])
  })

  it('reports no JSON at all as could not check', () => {
    expect(evaluate(undefined)).toMatchObject({
      exitCode: 2,
      unchecked: ['npm audit printed no JSON']
    })
  })

  it('reports a report it cannot read separately, since a re-run only repeats it', () => {
    const result = evaluate({ auditReportVersion: 3, advisories: {} })
    expect(result.exitCode).toBe(2)
    expect(result.unchecked).toEqual([])
    expect(result.unreadable).toEqual([
      expect.stringContaining('update scripts/auditProductionDeps.mjs')
    ])
  })
})

describe('the question put to npm', () => {
  it('audits production dependencies only, with short attempts and no npm retries', () => {
    expect(PRODUCTION_AUDIT_QUERY.args).toEqual(
      expect.arrayContaining([
        'audit',
        '--json',
        '--omit=dev',
        '--fetch-timeout=30000',
        '--fetch-retries=0',
        '--offline=false'
      ])
    )
  })

  it('retries an outage and stops at the first report', async () => {
    const answers = [outage, undefined, vulnerable]
    const result = await retryUntilUsable(() => answers.shift(), PRODUCTION_AUDIT_QUERY.isAnswer, {
      sleep: async () => {}
    })
    expect(result).toBe(vulnerable)
    expect(answers).toEqual([])
  })
})

describe('release.yml', () => {
  it('runs the classified audit, and no bare npm audit that conflates the two', () => {
    const workflow = fs.readFileSync(
      new URL('../../.github/workflows/release.yml', import.meta.url),
      'utf8'
    )
    const runs = workflow.split('\n').filter((line) => /^\s*run:/.test(line))
    expect(runs).toContainEqual(expect.stringContaining('npm run audit:prod'))
    expect(runs.filter((line) => /npm audit\b/.test(line))).toEqual([])
  })
})
