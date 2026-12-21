import type { VideoInfo } from './worker'

type RGB = [number, number, number]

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
/** What to multiply a pixel in nits by, from its brightest channel, so that 203 nits and below keep their colour. */
const toneScale = (peak: number) => {
  if (peak <= 0) return 0
  const e = Math.min(nitsToPq(peak) / E_MAX, 1)
  if (e <= KNEE) return 1 / 203
  const t = (e - KNEE) / (1 - KNEE)
  const curve = (2 * t ** 3 - 3 * t ** 2 + 1) * KNEE
    + (t ** 3 - 2 * t ** 2 + t) * (1 - KNEE)
    + (-2 * t ** 3 + 3 * t ** 2) * MAX_LUM
  return pqToNits(curve * E_MAX) / (peak * 203)
}

/**
 * How to show this video's R'G'B' values (0 to 1) on an SDR screen, or undefined when they already are SDR BT.709.
 *
 * PQ and HLG are tone mapped with BT.2390 and BT.2020 colours are moved to BT.709. The values have to be the file's own:
 * a browser that converted them already would have them converted twice.
 */
export const sdrMapper = ({ colorTransfer, colorPrimaries, colorMatrix }: Pick<VideoInfo, 'colorTransfer' | 'colorPrimaries' | 'colorMatrix'>) => {
  const pq = colorTransfer === 'smpte2084'
  const hdr = pq || colorTransfer === 'arib-std-b67'
  const wide = colorPrimaries === 'bt2020' || (hdr && colorPrimaries === 'unknown' && colorMatrix === 'bt2020nc')
  if (!hdr && !wide) return undefined
  const linear = (r: number, g: number, b: number): RGB => {
    if (pq) return [pqToNits(r), pqToNits(g), pqToNits(b)]
    if (!hdr) return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)]
    const scene = [hlgToScene(r), hlgToScene(g), hlgToScene(b)] as const
    const luminance = wide
      ? 0.2627 * scene[0] + 0.678 * scene[1] + 0.0593 * scene[2]
      : 0.2126 * scene[0] + 0.7152 * scene[1] + 0.0722 * scene[2]
    const gain = 1000 * luminance ** 0.2
    return [scene[0] * gain, scene[1] * gain, scene[2] * gain]
  }
  return (red: number, green: number, blue: number): RGB => {
    let [r, g, b] = linear(red, green, blue)
    const scale = hdr ? toneScale(Math.max(r, g, b)) : 1
    r *= scale
    g *= scale
    b *= scale
    if (wide) {
      [r, g, b] = [
        1.660491 * r - 0.5876411 * g - 0.0728499 * b,
        -0.1245505 * r + 1.1328999 * g - 0.0083494 * b,
        -0.0181508 * r - 0.1005789 * g + 1.1187297 * b,
      ]
    }
    return [linearToSrgb(r), linearToSrgb(g), linearToSrgb(b)]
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
 * though a browser may lack VideoFrame or refuse the names of these colours: this runs while a file opens.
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
