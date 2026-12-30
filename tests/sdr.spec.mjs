import { expect, test } from '@playwright/test'

import { sdrImageMapper, sdrMapper } from '../src/sdr.ts'

test('a BT.709 preview needs no software colour conversion', () => {
  expect(sdrImageMapper({ colorTransfer: 'bt709', colorPrimaries: 'bt709', colorMatrix: 'bt709' })).toBeUndefined()
})

test('the public mapper distinguishes colours within one byte step', () => {
  const pixel = sdrMapper({ colorTransfer: 'smpte2084', colorPrimaries: 'bt709', colorMatrix: 'bt709' })
  expect(pixel(0.5022, 0, 0)[0]).toBeGreaterThan(pixel(0.5021, 0, 0)[0])
})

for (const [colorTransfer, colorPrimaries] of [
  ['smpte2084', 'bt2020'],
  ['smpte2084', 'bt709'],
  ['arib-std-b67', 'unknown'],
  ['arib-std-b67', 'bt709'],
  ['bt709', 'bt2020'],
]) {
  test(`preview bytes match the full precision mapper for ${colorTransfer} with ${colorPrimaries} primaries`, () => {
    const info = { colorTransfer, colorPrimaries, colorMatrix: 'bt2020nc' }
    const pixel = sdrMapper(info)
    const image = sdrImageMapper(info)
    const rgba = new Uint8ClampedArray(256 * 4)
    const expected = new Uint8ClampedArray(rgba.length)
    for (let r = 0; r < 256; r++) {
      for (let g = 0; g < 256; g++) {
        const b = r === g ? r : (3 * r + 19 * g) & 255
        const alpha = r ^ g
        rgba.set([r, g, b, alpha], g * 4)
        const [red, green, blue] = pixel(r / 255, g / 255, b / 255)
        expected.set([red * 255, green * 255, blue * 255, alpha], g * 4)
      }
      image(rgba)
      expect(rgba.findIndex((byte, i) => byte !== expected[i]), `red code ${r}, first different byte`).toBe(-1)
    }
  })
}
