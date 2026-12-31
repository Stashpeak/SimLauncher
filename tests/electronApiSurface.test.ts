import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'vitest'

const root = process.cwd()

function read(relativePath: string) {
  return readFileSync(path.join(root, relativePath), 'utf8')
}

function listFiles(directory: string): string[] {
  return readdirSync(path.join(root, directory)).flatMap((entry) => {
    const relativePath = path.join(directory, entry)
    const absolutePath = path.join(root, relativePath)

    return statSync(absolutePath).isDirectory() ? listFiles(relativePath) : relativePath
  })
}

function matches(source: string, pattern: RegExp) {
  return [...source.matchAll(pattern)].map((match) => match[1])
}

function toPosix(relativePath: string) {
  return relativePath.replace(/\\/g, '/')
}

test('every invoked IPC channel has a main-process handler and no stale handler remains', () => {
  const sourceFiles = listFiles('src').filter(
    (file) => file.endsWith('.ts') || file.endsWith('.tsx')
  )
  const source = sourceFiles.map(read).join('\n')
  const invokedChannels = new Set(matches(source, /ipcRenderer\.invoke\(\s*'([^']+)'/g))
  // The launch-family handlers register through `handleWithSettleWindow`, which
  // calls `ipcMain.handle` and puts main's settle window on the reply (#875).
  const handledChannels = new Set(
    matches(source, /(?:ipcMain\.handle|handleWithSettleWindow)\(\s*'([^']+)'/g)
  )

  assert.deepEqual(
    [...invokedChannels].filter((channel) => !handledChannels.has(channel)).sort(),
    []
  )
  assert.deepEqual(
    [...handledChannels].filter((channel) => !invokedChannels.has(channel)).sort(),
    []
  )
  assert.ok(invokedChannels.has('restart-app'))
  // Main's launch state is read on mount (#987).
  assert.ok(invokedChannels.has('get-launch-state'))
  // The row gives back a profile switch's claim on an exit that does not commit (#987).
  assert.ok(invokedChannels.has('release-profile-switch'))
})

test('preload declarations stay aligned with exposed Electron APIs', () => {
  const preload = read('src/preload/index.ts')
  const declarations = read('src/preload/api.ts')
  const exposedApiNames = new Set(matches(preload, /^\s{2}([A-Za-z]\w*):/gm))
  const electronApiBody =
    declarations.match(/export interface ElectronAPI \{([\s\S]*)\n\}/)?.[1] ?? ''
  const declaredApiNames = new Set(matches(electronApiBody, /^\s{2}([A-Za-z]\w*):/gm))

  assert.deepEqual(
    [...exposedApiNames].filter((apiName) => !declaredApiNames.has(apiName)).sort(),
    []
  )
  assert.deepEqual(
    [...declaredApiNames].filter((apiName) => !exposedApiNames.has(apiName)).sort(),
    []
  )
  assert.ok(exposedApiNames.has('restartApp'))
  // Main's launch state: a read on mount and a push on change (#987).
  assert.ok(exposedApiNames.has('getLaunchState'))
  assert.ok(exposedApiNames.has('onLaunchStateChanged'))
  assert.ok(exposedApiNames.has('releaseProfileSwitch'))
  // The game watcher's launch result, pushed with no call waiting for it (#987).
  assert.ok(exposedApiNames.has('onGameWatcherLaunchResult'))
})

// A push channel has no handler for the test above to pair it with, so a rename
// on one side only would leave the renderer listening to nothing (#987).
test('the launch state push channel is the one main sends on', () => {
  const preload = read('src/preload/index.ts')
  const mainSource = listFiles('src/main')
    .filter((file) => file.endsWith('.ts'))
    .map(read)
    .join('\n')

  assert.ok(/ipcRenderer\.on\(\s*'launch-state-changed'/.test(preload))
  assert.ok(mainSource.includes("'launch-state-changed'"))
  assert.ok(/ipcRenderer\.on\(\s*'game-watcher-launch-result'/.test(preload))
  assert.ok(mainSource.includes("'game-watcher-launch-result'"))
})

test('renderer wrapper exports are called outside their wrapper modules', () => {
  const wrapperFiles = ['src/renderer/src/lib/electron.ts', 'src/renderer/src/lib/store.ts']
  const wrappers = wrapperFiles.map(read).join('\n')
  const wrapperExportNames = new Set(matches(wrappers, /export const ([A-Za-z]\w*)/g))
  const rendererSource = listFiles('src/renderer/src')
    .filter((file) => {
      const normalizedFile = toPosix(file)

      return (
        (normalizedFile.endsWith('.ts') || normalizedFile.endsWith('.tsx')) &&
        !wrapperFiles.includes(normalizedFile)
      )
    })
    .map(read)
    .join('\n')

  assert.deepEqual(
    [...wrapperExportNames]
      .filter((apiName) => !new RegExp(`\\b${apiName}\\b`).test(rendererSource))
      .sort(),
    []
  )
})
