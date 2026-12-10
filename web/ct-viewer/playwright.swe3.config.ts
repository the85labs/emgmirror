// LOCAL ONLY (swe-3): the same as playwright.config.ts but on its own port, so a run never reuses another worktree's
// `vite preview` server on 4173 (tech-lead's / swe-1's / swe-2's). Not committed.
import { defineConfig } from '@playwright/test'

const args = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']
const PORT = Number(process.env.SWE3_PORT ?? 4373) // 4173 tech-lead, 4273 swe-2

export default defineConfig({
  testDir: 'tests',
  timeout: 120_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}/`,
    trace: 'off',
    launchOptions: { args, executablePath: process.env.PW_CHROMIUM || undefined },
  },
  webServer: {
    command: `npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
