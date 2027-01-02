import { test } from '@playwright/test'
import { withPersistentContext } from '../e2e/workspace'

// In WebKit an in-memory profile cannot open OPFS and can lose Cache Storage on reload.
export const persistentTest = test.extend({
  context: async (
    { playwright, browserName, baseURL, launchOptions, hasTouch, viewport, reducedMotion },
    use,
  ) =>
    withPersistentContext(
      playwright[browserName],
      { ...launchOptions, baseURL, hasTouch, viewport, reducedMotion },
      use,
    ),
  page: async ({ context }, use) => use(context.pages()[0] ?? (await context.newPage())),
})
