import { test as base } from '@playwright/test'

export { expect } from '@playwright/test'

/**
 * Chrome compiles the module again for every page, which takes longer than most of the tests. A page that another one
 * has opened runs in the same process, and shares what is compiled there for as long as the first one holds it.
 */
export const test = base.extend({
  opener: [async ({ browser }, use, { project }) => {
    const opener = await browser.newPage({ baseURL: project.use.baseURL })
    await opener.goto('/')
    await opener.evaluate(async () => {
      window.modules = await Promise.all(['libav.wasm', 'libav-jspi.wasm'].map(name => WebAssembly.compileStreaming(fetch(`/build/${name}`))))
    })
    await use(opener)
    await opener.close()
  }, { scope: 'worker' }],
  page: async ({ opener }, use) => {
    const [page] = await Promise.all([opener.waitForEvent('popup'), opener.evaluate(() => { window.open('about:blank') })])
    await use(page)
    await page.close()
  },
})
