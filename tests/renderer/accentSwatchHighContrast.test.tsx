/**
 * #960: in a Windows Contrast theme the accent swatches rendered as empty
 * circles (forced colours replace their background fills, and the fill is the
 * whole point of the control) and the open profile menu had no edge (its only
 * edge was a box-shadow hairline, which forced colours strip).
 *
 * jsdom applies no media queries, so, as in gameIconDismiss.test.tsx (#737),
 * both ends are pinned: the hooks on the components, and the rules inside the
 * forced-colors block that key on them. A class name in a component and a
 * selector in a stylesheet drift apart silently otherwise. The rendering
 * itself is measured on a packaged build with forced colours emulated.
 *
 * #1164: the selected Theme, UI Scale and Launch delay option differed from
 * its neighbours only by the hue of a 1px border, and the selected swatch's
 * ring only by its colour. Same two ends pinned for the fill and the heavier
 * rings that replace that.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { AccentSwatchRow } from '../../src/renderer/src/components/AccentSwatchRow'
import { ThemeModeControl } from '../../src/renderer/src/components/ThemeModeControl'
import { ZoomControl } from '../../src/renderer/src/components/ZoomControl'
import { BehaviorSection } from '../../src/renderer/src/components/settings/BehaviorSection'
import { BehaviorContext } from '../../src/renderer/src/components/settings/BehaviorContext'

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let root: Root | null = null
let container: HTMLElement | null = null

async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  container = host
  await act(async () => {
    root = createRoot(host)
    root.render(element)
  })
  return host
}

function mounted(): HTMLElement {
  if (!container) throw new Error('nothing mounted')
  return container
}

async function renderRow(isCustomColor: boolean): Promise<void> {
  await mount(
    <AccentSwatchRow
      accentPreset={isCustomColor ? 'custom' : '#008c99'}
      accentCustom="#123456"
      isCustomColor={isCustomColor}
      onAccentChange={vi.fn()}
      onCustomColorChange={vi.fn()}
    />
  )
}

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
})

const presets = () =>
  Array.from(mounted().querySelectorAll<HTMLButtonElement>('button[aria-label^="Accent color "]'))
const customSwatch = () =>
  mounted().querySelector<HTMLButtonElement>('button[aria-label^="Custom accent color"]')!

// The forced-colors block of App.css, as one string.
function forcedColorsCss(): string {
  const css = readFileSync(path.join(process.cwd(), 'src/renderer/src/App.css'), 'utf8')
  const start = css.indexOf('@media (forced-colors: active)')
  expect(start).toBeGreaterThan(-1)
  return css.slice(start)
}

function ruleBody(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  expect(at, `no "${selector}" rule in the forced-colors block`).toBeGreaterThan(-1)
  return css.slice(at, css.indexOf('}', at))
}

describe('accent swatches in High Contrast (#960)', () => {
  test('every swatch carries the hook, and the selected one says so without a new role', async () => {
    await renderRow(false)
    expect(presets().length).toBeGreaterThan(0)
    for (const preset of presets()) expect(preset.classList).toContain('accent-swatch')
    const selected = presets().filter((preset) => preset.getAttribute('aria-pressed') === 'true')
    expect(selected).toHaveLength(1)

    const custom = customSwatch()
    expect(custom.classList).toContain('accent-swatch')
    expect(custom.hasAttribute('data-selected')).toBe(false)
    // Already a popup trigger with an expanded state: aria-pressed would give
    // it a second, conflicting role (the first take on #968 added one).
    expect(custom.hasAttribute('aria-pressed')).toBe(false)
    // Its colour layers are inset-0, so a border on the button would shrink
    // the swatch in every theme (also the first take on #968). The ring is the
    // inner layer.
    expect(custom.className).not.toMatch(/(^|\s)border(-|\s|$)/)
    expect(custom.querySelector('.accent-swatch-ring')).not.toBeNull()
  })

  test('the custom swatch marks itself selected for the ring rule', async () => {
    await renderRow(true)
    expect(customSwatch().getAttribute('data-selected')).toBe('true')
    expect(presets().every((preset) => preset.getAttribute('aria-pressed') === 'false')).toBe(true)
  })

  test('the forced-colors block keeps the fills and draws system-colour rings, Highlight on the selected one', () => {
    const css = forcedColorsCss()
    expect(ruleBody(css, '.accent-swatch')).toContain('forced-color-adjust: none')
    expect(ruleBody(css, '.accent-swatch,\n  .accent-swatch-ring')).toContain(
      'border-color: CanvasText !important'
    )
    expect(
      ruleBody(
        css,
        ".accent-swatch[aria-pressed='true'],\n  .accent-swatch[data-selected='true'] .accent-swatch-ring"
      )
    ).toContain('border-color: Highlight !important')
    // Never the accent: under forced-color-adjust: none it resolves to the live
    // accent, invisible against the commonest selected swatch, an accent fill.
    expect(css.slice(0, css.indexOf('/* Toggle switch'))).not.toMatch(
      /accent-swatch[^}]*var\(--accent\)/
    )
  })
})

describe('the profile menu has an edge in High Contrast (#960)', () => {
  test('.dropdown-surface gets a CanvasText border in the forced-colors block', () => {
    expect(ruleBody(forcedColorsCss(), '.dropdown-surface')).toContain(
      'border: 1px solid CanvasText !important'
    )
    // And the profile menu's panel is the element that class sits on.
    const menuSource = readFileSync(
      path.join(process.cwd(), 'src/renderer/src/components/game-list/GameRowProfileMenu.tsx'),
      'utf8'
    )
    expect(menuSource).toMatch(/className=\{`dropdown-surface /)
  })
})

function behaviorSection(launchDelayMs: number): ReactElement {
  return (
    <BehaviorContext.Provider
      value={{
        startWithWindows: false,
        startMinimized: false,
        minimizeToTray: false,
        showTrayIcon: true,
        gracefulCloseEnabled: false,
        launchDelayMs,
        onStartWithWindowsChange: vi.fn(),
        onStartMinimizedChange: vi.fn(),
        onMinimizeToTrayChange: vi.fn(),
        onShowTrayIconChange: vi.fn(),
        onGracefulCloseEnabledChange: vi.fn(),
        onLaunchDelayMsChange: vi.fn()
      }}
    >
      <BehaviorSection />
    </BehaviorContext.Provider>
  )
}

function group(host: HTMLElement, label: string): HTMLElement {
  const found = host.querySelector<HTMLElement>(`[role="group"][aria-label="${label}"]`)
  if (!found) throw new Error(`no "${label}" group rendered`)
  return found
}

describe('the selected option is filled, not only outlined, in High Contrast (#1164)', () => {
  // The onboarding modal mounts ThemeModeControl and ZoomControl themselves,
  // so these cover it too.
  test.each([
    ['Theme', () => <ThemeModeControl themeMode="system" onThemeModeChange={vi.fn()} />],
    ['UI scale', () => <ZoomControl zoomFactor={1.25} onZoomFactorChange={vi.fn()} />],
    ['Launch delay between apps', () => behaviorSection(1500)]
  ])('%s: only the pressed option carries the fill hooks', async (label, element) => {
    const host = await mount(element())
    const options = Array.from(group(host, label).querySelectorAll('button'))
    expect(options.length).toBeGreaterThan(1)
    const pressed = options.filter((option) => option.getAttribute('aria-pressed') === 'true')
    expect(pressed).toHaveLength(1)
    for (const option of options) {
      expect(option.hasAttribute('aria-pressed')).toBe(true)
      expect(option.classList.contains('selected-surface')).toBe(option === pressed[0])
    }
  })

  test('a custom launch delay marks its pill, which has no aria-pressed for the fill to catch', async () => {
    const host = await mount(behaviorSection(4200))
    const delays = group(host, 'Launch delay between apps')
    for (const preset of Array.from(delays.querySelectorAll('button'))) {
      expect(preset.getAttribute('aria-pressed')).toBe('false')
    }
    const pill = delays.querySelector('.settings-control-pill-input')!
    expect(pill.classList).toContain('selected-surface')
    expect(pill.hasAttribute('aria-pressed')).toBe(false)
  })

  test('the forced-colors block fills a pressed option with the system selection pair', () => {
    const css = forcedColorsCss()
    const fill = ruleBody(css, ".selected-surface[aria-pressed='true']")
    expect(fill).toContain('background: Highlight !important')
    expect(fill).toContain('color: HighlightText !important')
    // Never on the bare class: it also sits on the custom launch-delay pill,
    // around a live number input, and on the profile menu's checked item.
    const bare = ruleBody(css, ".selected-surface,\n  .dropdown-item[aria-checked='true']")
    expect(bare).not.toMatch(/background/)
  })

  test('the forced-colors block gives the selected custom launch-delay pill a heavier edge', () => {
    // Heavier than the 1px ButtonText edge on every other pill, and than the
    // 1px Highlight one the bare .selected-surface rule gives.
    const edge = ruleBody(forcedColorsCss(), '.settings-control-pill-input.selected-surface')
    expect(edge).toContain('border: 2px solid Highlight !important')
  })

  test('the selected swatch ring is at least twice as heavy as every ring, and a border', async () => {
    await renderRow(true)
    // The ring every swatch draws in the component: border-2, 2px.
    for (const preset of presets()) expect(preset.classList).toContain('border-2')
    expect(customSwatch().querySelector('.accent-swatch-ring')?.classList).toContain('border-2')

    const ring = ruleBody(
      forcedColorsCss(),
      ".accent-swatch[aria-pressed='true'],\n  .accent-swatch[data-selected='true'] .accent-swatch-ring"
    )
    const width = /border-width: (\d+)px !important/.exec(ring)
    expect(width, 'the selected swatch ring sets no width of its own').not.toBeNull()
    expect(Number(width?.[1])).toBeGreaterThanOrEqual(2 * 2)
    // Not an outline: the 2px focus outline sits just outside the swatch.
    expect(ring).not.toMatch(/outline/)
  })
})
