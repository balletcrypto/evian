// Golden browser check: loads build/index.html over file://, like an offline user.
const { defineConfig, devices } = require('@playwright/test')

module.exports = defineConfig({
  testDir: 'e2e',
  timeout: 180000,
  // Every test opens its own page on file:// and only reads snapshots, so they can run side by side.
  fullyParallel: true,
  snapshotPathTemplate: '{testDir}/golden/{arg}{ext}',
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
