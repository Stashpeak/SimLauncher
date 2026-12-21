// Process-agnostic profile domain model (#692).
//
// A "profile" is one game's saved launch configuration. It is persisted in the
// electron-store `profiles` map (keyed by game key) and travels renderer <-> main
// over IPC unchanged, so both processes must agree on its shape. Before #692 the
// renderer (renderer/src/lib/config.ts) and the main process (main/profiles.ts)
// each declared their own structurally-identical copy under different names
// (Game* vs Stored*); the two had already drifted (killControlsEnabled /
// relaunchControlsEnabled were typed on the renderer side only). This module is
// the single source of truth; the old names are kept as re-exported aliases in
// those files so existing importers do not change.

// When a profile's app starts (#987): with Launch, or once the game's own
// process is running. Also its lifetime: a 'gameRunning' app closes with the
// game's own process, a 'launch' app with the launcher.
export type UtilityStartWhen = 'launch' | 'gameRunning'

export interface ProfileUtility {
  id: string
  enabled: boolean
  // Absent means 'launch', which is what every profile did before #987, and
  // only 'gameRunning' is ever stored. Read it with `isGameRunningUtility` and
  // rebuild an entry with `toProfileUtility` (shared/domain/profileUtility.ts),
  // never field by field, or the field is lost on that path.
  startWhen?: UtilityStartWhen
}

// Where the game sits in the launch sequence relative to its utilities. Anything
// other than an explicit 'last' means 'first' — the behavior before #471.
export type GamePosition = 'first' | 'last'

export interface Profile {
  // Index signature preserved so that legacy flat keys (e.g. 'simhub': true) can
  // coexist with the typed properties during migration. Any code reading a known
  // key should use the typed property, not the index signature.
  [key: string]: unknown
  utilities?: ProfileUtility[]
  launchAutomatically?: boolean
  // Extra command-line arguments for the game itself, on the profile rather
  // than the game, so a VR flag does not follow the player into their monitor
  // profile (#861). Stored normalized (src/shared/launchArgs.ts); absent when
  // empty. Kept while `launchAutomatically` is off, but not passed then.
  gameArgs?: string
  gamePosition?: GamePosition
  trackingEnabled?: boolean
  // Opt-in auto-close of this profile's companions when the game exits (#204).
  // The ONLY profile boolean that defaults to OFF, so every read is `=== true`
  // rather than the `!== false` the others use: closing a user's apps is
  // destructive, so absent configuration must never mean "yes".
  closeAppsOnGameExit?: boolean
  // Start this profile's 'gameRunning' apps when the game is started outside
  // SimLauncher too (#987). Opt-in, so read as `=== true` like
  // `closeAppsOnGameExit`. Stored ahead of the feature that reads it, so that
  // feature needs no schema change and a profile saved in between keeps it.
  startOnOutsideLaunch?: boolean
  killControlsEnabled?: boolean
  relaunchControlsEnabled?: boolean
  trackedProcessPaths?: string[]
}

// A profile plus its identity within a profile set.
export interface NamedProfile extends Profile {
  id: string
  name: string
}

export interface ProfileSet {
  activeProfileId: string
  profiles: NamedProfile[]
}

// The on-disk representation for a single game can be either the old flat-profile
// format (Profile) or the newer profile-set format (ProfileSet). Callers should
// normalise (normalizeGameProfileSet in the renderer, resolveActiveProfile in the
// main process) before operating on individual profiles.
export type ProfileEntry = Profile | ProfileSet

export type Profiles = Record<string, ProfileEntry>
