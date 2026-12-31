# Contributing to SimLauncher

Thanks for your interest in SimLauncher. Small fixes are welcome. This page covers how to report a problem, how to propose a change, and the agreement an outside contribution needs before it can be merged.

**Requirements:** Node.js 24+
**Stack:** Electron, React 19, TypeScript, Tailwind CSS v4, electron-vite

## Reporting a bug or requesting a feature

- Open a [GitHub issue](https://github.com/Stashpeak/SimLauncher/issues/new/choose) and pick the bug report or feature request form.
- For questions and setup help, check the [FAQ](https://simlauncher.com/#faq) or ask on the [SimLauncher Discord](https://discord.gg/37BPprjazF).
- Do not report a security vulnerability in a public issue. See [SECURITY.md](SECURITY.md).

## Submitting an app to the directory

The app directory on simlauncher.com lists sim-racing companion apps. To suggest an app, or to correct an existing listing, use the "Submit an app to the directory" or "Correct a listing" form on the [new issue page](https://github.com/Stashpeak/SimLauncher/issues/new/choose). No code and no agreement is needed for that.

An app is considered for a listing once it has three months of dated public releases, counted from its own first release. After that it is reviewed like any other submission, and a listing is still a judgement call.

A closed-source Windows app that costs money, or has a paid plan, also needs a code-signed installer or a store listing (Microsoft Store, for example) before it is listed. The directory links people straight to a download.

## Proposing a code change

1. Open an issue first, or comment on an existing one, and say what you want to change. This avoids work on something that will not be merged. A typo or another docs-only fix can go straight to a pull request. A code change needs an issue, however small, because the commit hook asks for its number (step 5).
2. Keep the pull request small and focused: one feature or fix per pull request.
3. Run the checks under [Code style](#code-style) before you push. CI runs the same checks, plus `npm run size:check` and `npm audit --omit=dev`.
4. Give the pull request a [Conventional Commits](https://www.conventionalcommits.org/) title, for example `fix: correct label alignment`. A workflow checks the title.
5. Reference the issue in every commit message, for example `refs #29`. The commit hook rejects a commit without one. Commits with a `docs:` subject are exempt.
6. Fill in the pull request template. If the pull request touches anything other than files under `tests/`, `docs/`, `.github/` or `.vscode/`, Markdown files, `tsconfig*.json`, or the dotfiles `.gitignore`, `.gitattributes`, `.editorconfig`, `.prettierrc*` and `.npmrc`, tick one box in its "Smoke check" section and write the text after it. "Needs no manual check" with a reason is a normal answer for an internal change.
7. If you are not the maintainer, agree to the [Contributor License Agreement](#contributor-license-agreement). A pull request cannot be merged without it.

## AI assistance

SimLauncher itself is developed with AI assistance and human review on every change, and says so openly. Contributions made with AI tools are welcome on the same terms:

- Say in the pull request description that you used an AI tool, and which one.
- Read, understand and test the change yourself before you submit it. You are responsible for it.
- The confirmations you make in the Contributor License Agreement apply to AI-assisted code as well.

## Contributor License Agreement

SimLauncher is released under GPL-3.0, and every version released under it stays available under it. Outside contributors are asked to agree to a Contributor License Agreement (CLA). You keep the copyright in your contribution and give the maintainer a broad licence to it. This lets the maintainer keep the ability to license the project under other terms in addition to GPL-3.0, and to defend the licence.

The full text is in [CLA.md](../CLA.md). It is for individuals. Please read it before you agree. By agreeing you confirm that you are at least 18 years old, or that your parent or legal guardian has agreed on your behalf.

To agree, paste this statement into the description of your first pull request and fill in your name:

```text
I have read the SimLauncher Individual Contributor License Agreement, version 1.0
(CLA.md), and I agree to it. It applies to this contribution and to my future
contributions to SimLauncher.

Full name:
```

If you are under 18, open the pull request first without the statement, have your parent or legal guardian add the comment below, and then add your own statement to the description. The guardian's comment carries their full name and the sentence "I am the parent or legal guardian of the contributor and I agree to the SimLauncher Individual Contributor License Agreement, version 1.0, on their behalf."

You only need to do this once. A pull request from an outside contributor cannot be merged without it, however small the change. Issues, app directory submissions and comments do not need it.

### Code you did not write

If part of your pull request was not written by you, for example code copied from another project, say so in the pull request description. Name the source, the author and the licence. Do not submit code that you have no right to contribute, including code that belongs to your employer unless your employer has approved it.

## Dev setup

```bash
git clone https://github.com/Stashpeak/SimLauncher
cd SimLauncher
npm install
npx install-electron   # Electron >=42 no longer downloads its binary via postinstall
npm run dev
```

## Adding a new game

1. Add an entry to `GAMES` in `src/renderer/src/lib/config.ts`:

   ```ts
   { key: 'mygame', name: 'My Game', icon: 'assets/mygame.png' }
   ```

2. Place a PNG icon named `mygame.png` in `assets/`.

## Adding a new utility

1. Add an entry to `BUILT_IN_UTILITIES` in `src/renderer/src/lib/config.ts`:

   ```ts
   { key: 'myutil', name: 'My Utility' }
   ```

   Built-in utilities go in `BUILT_IN_UTILITIES`. The user's custom slots are
   generated automatically as `customapp<N>` keys by `getUtilities(customSlots)`
   and must not be authored by hand.

2. Mirror the new key (same key set, same order) in the two places that
   duplicate `BUILT_IN_UTILITIES` for the main process:
   - `BUILT_IN_UTILITY_KEYS` in `src/main/profiles.ts` — order here is the
     default launch order for legacy flat-boolean profiles.
   - `KNOWN_UTILITY_KEYS` in `src/main/store.ts` — the config-import allowlist;
     forgetting a key here silently drops that utility's saved exe path.

3. Optionally bundle a curated icon: set `icon: 'assets/myutil.png'` on the
   config entry and place the PNG in `assets/`. For a built-in slot the app
   identity is known, so once an entry declares `icon`, that bundled asset is
   shown **first** — ahead of the Windows shell-extracted icon from the
   user's configured exe, with shell extraction only as a fallback and
   initials last (#652, precedence flipped in #727). Shell icon extraction is
   unreliable across app versions/icon formats and can "succeed" with a
   broken image (it did for Crew Chief — a black-square alpha artifact),
   which shell-first would keep forever once cached. Built-ins that don't
   declare `icon` (e.g. Second Monitor, no asset yet) and custom app slots
   keep the original shell → initials order.

## Code style

- Run `npm test`, `npm run build`, `npm run typecheck`, `npm run lint`, and `npm run format:check` before submitting a PR (CI gates all five).
- Keep changes focused, with one feature or fix per PR.
- Keep renderer code in React and TypeScript.

## Building the installer

```bash
# Build an unsigned Windows installer (.exe) — the right command for
# building from source; no signing credentials needed
npm run dist:win:unsigned
```

Output will appear in `dist/`. The installer works normally; Windows just
reports it as unsigned ("NotSigned"). It uses `electron-builder.unsigned.yml`,
which extends the base config with signing disabled.

`npm run dist:win` (the signed variant) uses `electron-builder.yml` directly,
which carries the Azure Artifact Signing options — those credentials only
exist in CI, so it fails locally with `Unable to find valid azure env field
AZURE_TENANT_ID`. CI's release build is the only place that needs it.

## Pull requests

- Target the `main` branch unless the issue says otherwise.
- Describe what changed and why in the PR description.
- For new games or utilities, include any required icon files in the PR.
- Outside contributors: include the [Contributor License Agreement](#contributor-license-agreement) statement in your first PR.
