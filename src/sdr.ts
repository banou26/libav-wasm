import type { VideoInfo } from './worker'

type RGB = [number, number, number]
type Colors = Pick<VideoInfo, 'colorTransfer' | 'colorPrimaries' | 'colorMatrix'>

const PQ_M1 = 0.1593017578125
const PQ_M2 = 78.84375
const PQ_C1 = 0.8359375
const PQ_C2 = 18.8515625
const PQ_C3 = 18.6875
const HLG_A = 0.17883277
const HLG_B = 0.28466892
const HLG_C = 0.55991073
// BT.2390 from a 1000 nit master to 203 nit SDR white: PQ(1000), PQ(203) / PQ(1000), and the knee 1.5 * that - 0.5
const E_MAX = 0.751827096247041
const MAX_LUM = 0.7723702483460422
const KNEE = 0.6585553725190634

const clamp = (v: number) => Math.min(Math.max(v, 0), 1)
const pqToNits = (code: number) => {
  const p = clamp(code) ** (1 / PQ_M2)
  return 10_000 * (Math.max(p - PQ_C1, 0) / (PQ_C2 - PQ_C3 * p)) ** (1 / PQ_M1)
}
const nitsToPq = (nits: number) => {
  const y = clamp(nits / 10_000) ** PQ_M1
  return ((PQ_C1 + PQ_C2 * y) / (1 + PQ_C3 * y)) ** PQ_M2
}
const hlgToScene = (code: number) => {
  const x = clamp(code)
  return x <= 0.5 ? x * x / 3 : (Math.exp((x - HLG_C) / HLG_A) + HLG_B) / 12
}
const srgbToLinear = (code: number) => {
  const x = clamp(code)
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
}
const linearToSrgb = (linear: number) => {
  const x = clamp(linear)
  return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055
}

// Only skip the round trip to PQ well below the knee, where rounding cannot change which side a value falls on.
const BELOW_KNEE = Math.floor(pqToNits(KNEE * E_MAX))

/** What to multiply a pixel in nits by, from its brightest channel, so that 203 nits and below keep their colour. */
const toneScale = (peak: number) => {
  if (peak <= 0) return 0
  if (peak < BELOW_KNEE) return 1 / 203
  const e = Math.min(nitsToPq(peak) / E_MAX, 1)
  if (e <= KNEE) return 1 / 203
  const t = (e - KNEE) / (1 - KNEE)
  const curve = (2 * t ** 3 - 3 * t ** 2 + 1) * KNEE
    + (t ** 3 - 2 * t ** 2 + t) * (1 - KNEE)
    + (-2 * t ** 3 + 3 * t ** 2) * MAX_LUM
  return pqToNits(curve * E_MAX) / (peak * 203)
}

const conversion = ({ colorTransfer, colorPrimaries, colorMatrix }: Colors) => {
  const pq = colorTransfer === 'smpte2084'
  const hlg = colorTransfer === 'arib-std-b67'
  const wide = colorPrimaries === 'bt2020' || ((pq || hlg) && colorPrimaries === 'unknown' && colorMatrix === 'bt2020nc')
  if (pq || hlg || wide) return { pq, hlg, wide, decode: pq ? pqToNits : hlg ? hlgToScene : srgbToLinear }
}

const scaleRgb = (r: number, g: number, b: number, scale: number): RGB => [r * scale, g * scale, b * scale]

const hlgToSdr = (r: number, g: number, b: number, wide: boolean): RGB => {
  const luminance = wide
    ? 0.2627 * r + 0.678 * g + 0.0593 * b
    : 0.2126 * r + 0.7152 * g + 0.0722 * b
  const gain = 1000 * luminance ** 0.2
  r *= gain
  g *= gain
  b *= gain
  return scaleRgb(r, g, b, toneScale(Math.max(r, g, b)))
}

const to709 = (r: number, g: number, b: number): RGB => [
  1.660491 * r - 0.5876411 * g - 0.0728499 * b,
  -0.1245505 * r + 1.1328999 * g - 0.0083494 * b,
  -0.0181508 * r - 0.1005789 * g + 1.1187297 * b,
]

/**
 * How to show this video's R'G'B' values (0 to 1) on an SDR screen, or undefined when they already are SDR BT.709.
 *
 * PQ and HLG are tone mapped with BT.2390 and BT.2020 colours are moved to BT.709. The values have to be the file's own:
 * a browser that converted them already would have them converted twice.
 */
export const sdrMapper = (info: Colors) => {
  const source = conversion(info)
  if (!source) return undefined
  const { decode, pq, hlg, wide } = source
  return (red: number, green: number, blue: number): RGB => {
    let r = decode(red), g = decode(green), b = decode(blue)
    if (hlg) [r, g, b] = hlgToSdr(r, g, b, wide)
    if (pq) [r, g, b] = scaleRgb(r, g, b, toneScale(Math.max(r, g, b)))
    if (wide) [r, g, b] = to709(r, g, b)
    return [linearToSrgb(r), linearToSrgb(g), linearToSrgb(b)]
  }
}

const BINS = 8192
let gamma: Uint8ClampedArray

// Rounded sRGB bytes never decrease. Only intervals whose ends give different bytes need the full calculation.
const srgbByte = (x: number) => {
  if (x <= 0) return 0
  if (x >= 1) return 255
  const i = Math.floor(x * BINS)
  return gamma[i] === gamma[i + 1] ? gamma[i] : linearToSrgb(x) * 255
}

/** The worker's in-place conversion of 8-bit RGBA. Build the tables only when a preview needs software conversion. */
export const sdrImageMapper = (info: Colors) => {
  const source = conversion(info)
  if (!source) return undefined
  const { decode, pq, hlg, wide } = source
  let linear: Float64Array
  let scales: Float64Array | undefined
  return (data: Uint8ClampedArray) => {
    if (!linear) {
      gamma ??= Uint8ClampedArray.from({ length: BINS + 1 }, (_, i) => linearToSrgb(i / BINS) * 255)
      linear = Float64Array.from({ length: 256 }, (_, i) => decode(i / 255))
      // PQ's brightest byte determines the scale. HLG depends on all three channels.
      if (pq) scales = linear.map(toneScale)
    }
    for (let i = 0; i < data.length; i += 4) {
      const red = data[i], green = data[i + 1], blue = data[i + 2]
      let r = linear[red], g = linear[green], b = linear[blue]
      if (hlg) [r, g, b] = hlgToSdr(r, g, b, wide)
      if (scales) [r, g, b] = scaleRgb(r, g, b, scales[Math.max(red, green, blue)])
      if (wide) [r, g, b] = to709(r, g, b)
      data[i] = srgbByte(r)
      data[i + 1] = srgbByte(g)
      data[i + 2] = srgbByte(b)
    }
  }
}

/** The colours of an RGB picture taken from this video. TypeScript's DOM types still lack the BT.2020 and HDR names. */
export const pictureColors = ({ colorTransfer, colorPrimaries }: VideoInfo) => ({
  primaries: colorPrimaries === 'bt709' ? 'bt709' : 'bt2020',
  transfer: colorTransfer === 'smpte2084' ? 'pq' : colorTransfer === 'arib-std-b67' ? 'hlg' : 'bt709',
  matrix: 'rgb', fullRange: true,
}) as VideoColorSpaceInit

/**
 * Whether drawing a picture of these colours on a canvas converts it to SDR, as Chromium 151 and Safari 27 do, and
 * Firefox and Safari 26 do not (2026-12-22). Asked with a grayish red, which PQ, HLG and BT.2020 all move. Never throws,
 * though a browser may lack VideoFrame or refuse the names of these colours.
 */
export const convertsColors = (colorSpace: VideoColorSpaceInit) => {
  try {
    const pixel = [200, 60, 60, 255]
    const frame = new VideoFrame(new Uint8Array([...pixel, ...pixel, ...pixel, ...pixel]), {
      format: 'RGBA', codedWidth: 2, codedHeight: 2, timestamp: 0, colorSpace,
    })
    const context = new OffscreenCanvas(2, 2).getContext('2d')!
    context.drawImage(frame, 0, 0)
    frame.close()
    return Math.abs(context.getImageData(0, 0, 1, 1).data[0]! - pixel[0]!) > 10
  } catch {
    return false
  }
}
