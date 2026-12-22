import { readFileSync } from 'node:fs'

import { expect, test } from '@playwright/test'

// GitHub keeps one waiting run per concurrency group and cancels the one that waited before it. With one group for
// everything, the run of a pull request cancelled the waiting run for main on 2026-12-22, and a release that waited
// there would have been lost without an error.
test('a pull request cannot cancel a release that waits its turn', () => {
  test.skip(test.info().project.name === 'no-jspi', 'one project is enough')
  const workflow = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8')
  expect(workflow.match(/^concurrency:\n {2}group: (.*)$/m)?.[1]).toContain('github.ref')
})
