import { readFileSync } from 'node:fs'

import { expect, test } from '@playwright/test'

import { canBreak, functions } from '../scripts/whole-vectors.mjs'

for (const name of ['libav.wasm', 'libav-jspi.wasm']) {
  test(`${name} has no function with vectors that Safari can break`, () => {
    const { bodies } = functions(readFileSync(new URL(`../build/${name}`, import.meta.url)))
    expect(bodies.length).toBeGreaterThan(5000)
    expect(bodies.filter(canBreak)).toHaveLength(0)
  })
}
