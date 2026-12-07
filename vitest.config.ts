import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

const rendererTests = [
  'tests/settingsSaveRace.test.ts',
  'tests/renderer/**/*.test.ts',
  'tests/renderer/**/*.test.tsx'
]
const mainProcessTests = ['tests/electronApiSurface.test.ts', 'tests/main/**/*.test.ts']
// Repo-tooling tests: they exercise files under .github/, not the app, so they
// get their own project rather than pretending to be main-process tests.
const ciTests = ['tests/ci/**/*.test.ts']

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [react()],
        test: { name: 'renderer', environment: 'jsdom', include: rendererTests, pool: 'vmThreads' }
      },
      {
        test: {
          name: 'main',
          environment: 'node',
          include: mainProcessTests,
          alias: {
            electron: fileURLToPath(new URL('./tests/main/electronMock.ts', import.meta.url))
          },
          // Run through vitest rather than loaded by Node, so its own
          // `import electron` gets the mock above. Loaded natively it reaches
          // the real `electron` package, which downloads the binary when it is
          // missing, as it is on CI after `npm ci` (storeRealConf.test.ts, #1081).
          server: { deps: { inline: ['electron-store'] } },
          pool: 'vmThreads'
        }
      },
      {
        test: { name: 'ci', environment: 'node', include: ciTests, pool: 'vmThreads' }
      }
    ]
  }
})
