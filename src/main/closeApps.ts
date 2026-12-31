import { dialog } from 'electron'

import { writeMainErrorLog } from './errorLog'
import { killLaunchedApps } from './processes'
import type { KillFailure } from './processes'
import { formatStrandedConsentPrompts } from '../shared/strandedConsentPrompts'

// Guards against a second tray click while a kill is in flight: concurrent
// killLaunchedApps runs race each other's WMI/taskkill calls and produce false
// failures. Cheap to hit now that the action is one click with no confirmation
// step to slow it down.
let isCloseAppsActive = false

function formatCloseFailures(failures: KillFailure[]): string {
  const names = failures.map((failure) => failure.appName).join(', ')
  // access_denied is by far the common case (elevated/admin apps), so lead with
  // the actionable hint rather than the raw reason codes.
  return `These apps could not be closed and may need to be closed manually (some require administrator rights): ${names}`
}

/**
 * Tray "Close Apps" action (#519): terminate every running companion app across
 * every profile. The game itself is never touched, see killLaunchedApps.
 *
 * This is the ONLY caller that passes no gameKey, which is what made #772 a
 * blocker: with the target map keyed by exe basename, a utility shared across
 * profiles was attributed to whichever profile was enumerated last, so a failed
 * close surfaced under a game the user had not been playing. The item was pulled
 * hours before 1.0.0 for exactly that (`40c5d18`) and is re-landed here now that
 * attribution is correct.
 *
 * No confirmation step, per the re-land plan on #519: it only closes companions,
 * so making the tray a genuine one-click action matches the per-row button,
 * which has never confirmed either.
 *
 * The item is dimmed while there is nothing for this to do (#883,
 * `processes/closeAppsAvailability.ts`), from state main already has, so the
 * tray still needs no background polling. That decides only whether the click is
 * offered. Whenever main cannot be sure, the item stays enabled, so a click can
 * still find nothing, and then we simply say so afterwards.
 *
 * Native dialogs rather than the renderer's, because the tray menu can be
 * triggered with the window hidden in the tray, where a React modal rendered
 * into that window's DOM would not be visible. Native dialogs also match the
 * boot-error precedent in index.ts.
 */
export async function closeAppsFromTray(): Promise<void> {
  if (isCloseAppsActive) {
    return
  }
  isCloseAppsActive = true

  try {
    // Kill FIRST, then decide what to say, rather than checking whether anything
    // is closable and bailing out early (Codex P1 on #819).
    //
    // The check could only see processes. A launch that is still in its pre-spawn
    // scan, in an inter-app delay, or parked on an unanswered UAC prompt has
    // nothing visible yet, so the check said "nothing is running" and returned.
    // But `killLaunchedApps`' prologue is what calls `abortActiveLaunches` and
    // `cancelPendingElevatedHandoffs`, so skipping it left the launch free to
    // carry on and start companions moments after the user had been told there
    // were none. Reaching the kill unconditionally is the only way the tray gets
    // the same #670 cancellation guarantee the row button has.
    const result = await killLaunchedApps()
    // A cancelled elevated handoff leaves its consent prompt on screen (#809).
    // The row button appends this to its toast; the tray has no toast, and the
    // window may not even be visible, so it goes in the dialog or gets its own.
    const strandedNote = formatStrandedConsentPrompts(result.strandedConsentPrompts)

    if (result.failures.length > 0) {
      dialog.showErrorBox(
        'Some apps could not be closed',
        [formatCloseFailures(result.failures), strandedNote].filter(Boolean).join('\n\n')
      )
      return
    }

    if (result.closedCount === 0) {
      // Says what the action does rather than asserting what it found. A launch
      // in flight is aborted by the kill above and leaves no closed count
      // behind, so "nothing was running" would not always be true.
      await dialog.showMessageBox({
        type: 'info',
        title: 'Close Apps',
        message: 'No companion apps to close.',
        detail: [
          'SimLauncher closes the overlays, telemetry tools and other utilities it launched, and stops any launch still in progress.',
          strandedNote
        ]
          .filter(Boolean)
          .join('\n\n')
      })
      return
    }

    if (strandedNote) {
      await dialog.showMessageBox({
        type: 'info',
        title: 'Close Apps',
        message: 'Companion apps closed.',
        detail: strandedNote
      })
    }
  } catch (error) {
    writeMainErrorLog('closeAppsFailure', error)
    dialog.showErrorBox('Close Apps failed', error instanceof Error ? error.message : String(error))
  } finally {
    isCloseAppsActive = false
  }
}
