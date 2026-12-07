# AGENTS.md

This file provides guidance to agents when working with code in this repository.

## Overview

Electron desktop app for simracing enthusiasts — React + TypeScript + Tailwind CSS frontend, Electron + Vite build stack.

## Commands

- **Dev:** `npm run dev` (Vite dev server + Electron)
- **Build:** `npm run build`
- **Windows installer:** `npm run dist:win`
- **Lint:** `npm run lint`
- **Test:** `npm test` (Vitest)

## TypeScript / Frontend

- `strict: true` in [`tsconfig.json`](tsconfig.json)
- Tailwind CSS via `@tailwindcss/vite` — no `tailwind.config.js`; use `@theme` in CSS
- Components in `src/renderer/src/components/` — named exports
- Game and utility registries in `src/shared/domain/registries.ts` (`GAMES`, `BUILT_IN_UTILITIES`); `src/renderer/src/lib/config.ts` re-exports them alongside renderer-side profile helpers

## Electron

- Config in [`electron.vite.config.ts`](electron.vite.config.ts)
- Builder config in [`electron-builder.yml`](electron-builder.yml)
- Windows installer output: `dist/`

## Git Hooks

- Commit messages MUST reference an issue (`#N`); a `docs:` subject line is exempt
- Hook at [`.githooks/commit-msg`](.githooks/commit-msg) enforces only that reference, not the commit format
- Conventional Commits are enforced on the PR title by [`.github/workflows/pr-title.yml`](.github/workflows/pr-title.yml)
- A PR touching anything outside `tests/`, `docs/`, `.github/`, Markdown files, editor and tooling dotfiles, and tsconfig must tick one box in the **Smoke check** section of [`.github/pull_request_template.md`](.github/pull_request_template.md), enforced by [`.github/workflows/pr-smoke-note.yml`](.github/workflows/pr-smoke-note.yml). `Needs no manual check` is a normal answer, but **it is adjudicated against the diff at release time and a wrong one is named in the smoke closeout**, so write the honest reason rather than the one that goes green

## Architecture Notes

- Adding a new game: add an entry to `GAMES` in `src/shared/domain/registries.ts` and place a `<key>.png` icon in `assets/`. That is the whole recipe: `KNOWN_GAME_KEYS`, which the settings sanitizer checks saved paths against, is derived from `GAMES` rather than hand-maintained
- `src/shared/` is imported by all three processes, so it must stay free of Node and DOM APIs
- Config export/import handles user settings persistence

## Code documentation

- Comment the WHY, not the WHAT — explain non-obvious decisions, constraints, invariants, gotchas, and security-sensitive steps; never write comments that restate the code.
- Doc-comment public/exported items (TS JSDoc) where applicable. English only.
- Applies to AI agents too.

## Code-line budget

`npm run size:check` runs in the required `build` job and fails when a file that is already large gets larger. Ceilings live in [`scripts/size-budget.json`](scripts/size-budget.json); any `src/` TypeScript file at or above 300 lines of code needs an entry there, or an exclusion with a written reason. CSS is not covered, so `App.css` is invisible to the gate today (#921). It counts **code** only, so blank and comment-only lines are free: add the comment. **Raising a ceiling is allowed — edit the number in the same PR**, because the gate does not forbid growth, it makes growth show up in a diff. The current numbers are not an endorsement; `GameRow.tsx` was cut to 403 lines by #340 and is over 800 today. A refactor PR should lower its file's number, and nothing forces it to. See #918.

## Release production audit

`npm run audit:prod` runs in `release.yml` right after `npm ci`, ahead of the runtime audit below. It is `npm audit --omit=dev` with the outcome classified, because the bare command exited 1 both for an advisory and for a registry it could not reach, so a 503 on release day stopped the release looking like a vulnerability (#920). Same transport rules as the runtime audit: three short attempts, and an answer is told from an outage by `auditReportVersion`, never by the error text.

- **Exit 1: a production dependency has an advisory.** Same rule as the bare command, any finding fails. Update the package (`npm audit fix`, or an `overrides` entry), merge, then move the tag as described below; a re-run checks out the same commit.
- **Exit 2: could not check.** npm gave no answer, which says nothing about the dependencies: re-run once the registry recovers. If it says npm answered in a form the script cannot read, a re-run repeats it, so update `scripts/auditProductionDeps.mjs`.

The `audit` job in `ci.yml` still runs the bare command. It is not a required check, so an outage there turns nothing red that blocks a merge.

## Release runtime audit

`npm run audit:runtime` runs in `release.yml` after `npm ci` and before anything is built or signed. Run it at the start of a smoke run too, so a new advisory surfaces before the smoke rather than at the tag. `electron` is a devDependency, so the `npm audit --omit=dev` steps never see it, yet it is the runtime the installer ships: 1.2.3 went out with five high advisories past a green audit (#998). It runs `npm audit --json` with devDependencies included and forced online, since an `omit=dev` or `offline` setting would otherwise return an empty report that reads as a pass, and judges only advisories filed against the `electron` package itself. It is deliberately not in `ci.yml`, where an upstream advisory would turn every open PR red at once (#993).

- **Exit 1: an electron advisory is not accepted.** Bump `electron` to a patched release of its major, or, when the advisory's "affected only if" conditions cannot occur in SimLauncher, add `{ "id": "GHSA-...", "reason": "...", "issue": N }` to [`scripts/runtime-audit-accepted.json`](scripts/runtime-audit-accepted.json). An entry without a reason or an issue fails the gate. Then restart the release by moving the tag, because re-running the failed job does not help: `release.yml` runs only on a tag push and checks out the tagged commit, so a re-run judges the same lockfile and fails the same way. Merge the fix to `main`, then `git fetch origin`, `git tag -f vX.Y.Z origin/main`, `git push origin :refs/tags/vX.Y.Z`, `git push origin vX.Y.Z`. Nothing has been uploaded at that point, since this step runs before the draft release is created.
- **Exit 2: could not check.** The output says which of two causes it was. npm gave no usable answer after three attempts: that says nothing about the runtime, so re-run the job once the registry recovers (#920). Or npm answered in a form the script cannot read: a re-run returns the same answer, so update `scripts/auditShippedRuntime.mjs` instead.
- **Warnings never fail it**, but read them: electron behind the newest patch of its major, a major past end of life, or an accepted entry npm no longer reports (delete it). Chromium and V8 fixes reach users only through those patch bumps and never appear in `npm audit`.

## Tooling facts that get guessed wrong

- The package manager is **npm**. There is no pnpm and no yarn; `package-lock.json` is the only lockfile. Never generate a `pnpm-lock.yaml`.
- Dependency pins live in the `overrides` block of [`package.json`](package.json), which is npm-specific. `npm audit --omit=dev` runs in CI's `audit` job, which is not required, and as `npm run audit:prod` before every release, where a finding stops the release.
- This is a fixed-size desktop window, not a website. Skip-to-content links, breadcrumbs, viewport breakpoints and mobile responsive behaviour do not apply.
- There is no database, no HTTP API and no server. N+1 queries, indexes, pagination, connection pooling and payload compression have nothing to point at here.
- Do not create `.jules/` or `.Jules/` scratch files. They are gitignored, so they only add noise to a diff.

## Rejected approaches

Do not re-propose these. Each was tried and closed, and the reasoning is recorded on the linked issue.

- **`React.memo` on `GameList` rows or `RunningAppsStrip`.** Proposed five times (PRs #650, #744, #786, #791, #807) and closed every time. The memos cannot bail out, because `GameList` rebuilds `runningAppIcons` and the row callbacks on every render, so the shallow prop comparison always fails. Stabilizing those props is the actual fix and is tracked in #651, behind a profiling gate. `React.memo` on its own is inert here.
- **A descriptive `alt` on an icon that sits next to its own name.** The name is already adjacent text, so a descriptive `alt` makes a screen reader announce it twice. Use `alt=""`. The named form (`alt={game.name}`) is only for an icon that _is_ the label, with no adjacent text repeating it. See `AppsSection.tsx` versus `GameIcon.tsx`.
- **A parked restore target in `useFocusTrap`** (verify that the restore took, and hand a failed one to the next trap that opens from `<body>`). Measured on the built app for #869: once the opener stays focusable it changes no user-visible outcome, it does nothing for `OnboardingModal`, and its single app-wide slot handed focus to a stale, unrelated control. The rule instead: a control that holds focus must never become natively `disabled` across its own action; use `aria-disabled` plus a handler guard, as `GameRowActions.tsx` does (#830, #869, #979).
- **Running a formatter across files you touched.** Prettier already runs with its own config, and a reformat buries the real change in noise.

## Work that automated agents should not open a PR for

Comment on the issue instead. Nothing here can be satisfied by reading code:

- profiling, benchmarks, or any before/after measurement
- verification with a real screen reader
- a copy, product, or design decision
- anything gated on a smoke test or a check against an installed build
