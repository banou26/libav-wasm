// Test media, synthesized rather than committed. Nothing here is anyone's content, so there is no
// copyright question and no multi-megabyte blob in git history. What matters for a remuxer is a file's
// STRUCTURE, and every fixture below exists because a real bug needed exactly that structure to show up.
//
// The trick that makes decoded frames assertable: each frame's colour is a function of its timestamp, so
// a thumbnail can be checked back to the second it came from. Without it the only available assertion is
// "some bytes came back", which is how hevc thumbnails silently returned frame one for every timestamp.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'

const run = promisify(execFile)

export const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url))

/** red channel carries the second, in steps of 4 so h264 on a flat colour cannot blur two seconds together */
export const SECOND_STEP = 4
export const secondFromRed = (red) => Math.round(red / SECOND_STEP)

const WIDTH = 320
const HEIGHT = 240
const FPS = 10
/** keyframe every 2s, so a 60s fixture has 30 of them to seek between */
const GOP = FPS * 2

const colourByTime = `geq=r='mod(floor(T)*${SECOND_STEP},256)':g='mod(floor(T)*16,256)':b='mod(floor(T)*64,256)'`

/** ffmpeg wants every input before any output option, so the two halves are kept apart deliberately */
const inputs = (size = `${WIDTH}x${HEIGHT}`, fps = FPS) => [
  '-f', 'lavfi', '-i', `color=c=black:s=${size}:r=${fps}`,
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
]

const encode = (gop = GOP) => [
  '-filter:v', colourByTime,
  '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0',
]

/**
 * Two editions, as in Judas's batch files: Crunchyroll's events first, then the group's own. Every title is
 * unique to its edition, and the second edition's last chapter starts after the first edition's last one,
 * which is the only kind of chapter FFmpeg's join lets through.
 */
const TWO_EDITIONS = [
  [['Prologue', '00:00:00.000'], ['Opening', '00:00:02.000'], ['Episode', '00:00:03.250'], ['Credits Start', '00:00:06.500'], ['Credits End', '00:00:08.000']],
  [['Cold Open', '00:00:00.000'], ['OP', '00:00:02.500'], ['Part A', '00:00:03.500'], ['Ending', '00:00:05.490'], ['Epilogue', '00:00:08.500']],
]

/** Four 10-bit gray bands: PQ codes for 0, 100, 203 and 1000 nits, tagged BT.2020 PQ. */
const pqBandsAlong = (at) => [
  '-filter:v', `format=yuv420p10le,geq=lum='if(lt(${at},1/4),64,if(lt(${at},1/2),509,if(lt(${at},3/4),573,723)))':cb=512:cr=512,`
    + 'setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv',
  '-g', String(GOP), '-pix_fmt', 'yuv420p10le',
]
const pqBands = pqBandsAlong('X/W')

/** Quarters of red, lime, blue and yellow, clockwise from the top left, which say how a picture is turned. */
const quarters = "geq=r='255*lt(X,W/2)':g='255*mod(gte(X,W/2)+gte(Y,H/2),2)':b='255*gte(X,W/2)*gte(Y,H/2)'"

/**
 * H.264 whose pictures are two fields each, as television has them and x264 cannot write: 32x32, 25 a second, a keyframe every
 * 2 s, and every second one needed by no other. Its blocks are stored as they are (I_PCM), so each field is one gray.
 */
const fieldCodedH264 = (seconds) => {
  const unit = (header, write) => {
    let bits = ''
    write({
      u: (value, length = 1) => { bits += value.toString(2).padStart(length, '0') },
      ue: (value) => { const code = (value + 1).toString(2); bits += code.padStart(2 * code.length - 1, '0') },
      block: (gray) => { bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0') + gray.toString(2).padStart(8, '0').repeat(256) + '10000000'.repeat(128) },
    })
    bits += '1'
    const bytes = [0, 0, 0, 1, header]
    for (let at = 0, zeros = 0; at < bits.length; at += 8) {
      const byte = parseInt(bits.slice(at, at + 8).padEnd(8, '0'), 2)
      if (zeros === 2 && byte <= 3) { bytes.push(3); zeros = 0 }
      zeros = byte ? 0 : zeros + 1
      bytes.push(byte)
    }
    return Buffer.from(bytes)
  }
  const units = []
  for (let picture = 0; picture < seconds * 25; picture++) {
    const inGroup = picture % 50
    if (!inGroup) {
      units.push(
        // main profile, 8 bits for the number and the order of a picture, one reference, two blocks by one pair of rows, fields
        unit(0x67, ({ u, ue }) => { u(77, 8); u(0, 8); u(30, 8); ue(0); ue(4); ue(0); ue(4); ue(1); u(0); ue(1); ue(0); u(0); u(0); u(1); u(0); u(0) }),
        // no arithmetic coding, one reference at most, no weights, and slices that say whether they are deblocked
        unit(0x68, ({ u, ue }) => { ue(0); ue(0); u(0); u(0); ue(0); ue(0); ue(0); u(0); u(0, 2); ue(0); ue(0); ue(0); u(1); u(0); u(0) }),
      )
    }
    for (const bottom of [0, 1]) {
      const key = !inGroup && !bottom, needed = inGroup % 2 === 0
      units.push(unit((needed ? 0x60 : 0) | (key ? 5 : 1), ({ u, ue, block }) => {
        ue(0); ue(key ? 7 : 5); ue(0); u(Math.ceil(inGroup / 2), 8); u(1); u(bottom)
        if (key) ue(picture / 50 % 2)
        u(2 * inGroup + bottom, 8)
        // the default references, as they are
        if (!key) u(0, 2)
        if (needed) u(0, key ? 2 : 1)
        ue(0); ue(1)
        for (let i = 0; i < 2; i++) {
          if (!key) ue(0)
          ue(key ? 25 : 30)
          block(bottom ? 235 - picture % 100 : 16 + picture % 100)
        }
      }))
    }
  }
  return Buffer.concat(units)
}

/** VC-1 of 16x16, which ffmpeg cannot write: 10 pictures a second and a keyframe every 2 s, each of another gray. The others show it again. */
const grayVc1 = (seconds, from = 0) => Buffer.concat(Array.from({ length: seconds * 10 }, (_, i) => {
  const picture = from + i
  const unit = (type, bits) => [0, 0, 1, type, ...`${bits}1`.match(/.{1,8}/g).map((byte) => parseInt(byte.padEnd(8, '0'), 2))]
  // no part of it has bits to code but the first block: how far its gray is from the middle
  const gray = ['010', '00010', '000010', '001010', '001110'][picture / 20 % 5]
  return Buffer.from(picture % 20
    ? unit(0x0d, '0001001' + '1' + '1010' + '0' + '0000' + '00')
    : [
        ...unit(0x0f, '11' + '000' + '01' + '000000000' + '000000000111'.repeat(2) + '00001' + '000'),
        ...unit(0x0e, '01' + '0'.repeat(14)),
        ...unit(0x0d, '1100' + '01001' + '00100' + '000' + '1' + gray + '111' + '0000'),
      ])
}))

/** Each second of a song begins with a beep of 0.1 s, and its pitch says which second: 400 Hz for the first, 100 more for each after it. */
const beepPitch = (second) => 400 + 100 * second
const BEEPS = ['-f', 'lavfi', '-i', "aevalsrc='0.5*sin(2*PI*(400+100*floor(t))*t)*lt(mod(t,1),0.1)':s=48000"]
const SONG_SECONDS = 12

/** The header of a WAV file with one channel. */
const waveHeader = ({ codec, rate, byteRate, block, bits, bytes }) => {
  const header = Buffer.alloc(44)
  header.write('RIFF    WAVEfmt ')
  header.write('data', 36)
  for (const [value, at] of [[codec, 20], [1, 22], [block, 32], [bits, 34]]) header.writeUInt16LE(value, at)
  for (const [value, at] of [[36 + bytes, 4], [16, 16], [rate, 24], [byteRate, 28], [bytes, 40]]) header.writeUInt32LE(value, at)
  return header
}

/** Silence in MSN Siren, as in the recordings of an old messenger. Its packets have no time, and do not say how long they last. */
const silentSiren = (seconds) => {
  const bytes = seconds * 2000
  return Buffer.concat([waveHeader({ codec: 0x28e, rate: 16000, byteRate: 2000, block: 40, bits: 0, bytes }), Buffer.alloc(bytes)])
}

/** Silence in AC-3 at 12 kHz, which ffmpeg cannot write: one frame of 0.128 s again and again, a header and a block that stores no sound. */
const silentAc3 = (seconds) => {
  const frame = Buffer.alloc(128)
  frame.write('0b77000000502f800b03df3e7cf9f3e20020', 'hex')
  // its checksum
  frame.write('d716', 126, 'hex')
  return Buffer.concat(Array(Math.ceil(seconds / 0.128)).fill(frame))
}

/**
 * The same song in Shorten, which ffmpeg cannot write: blocks of 256 samples, each silent or stored as it is. Nothing in it says how long it is,
 * or when a block is played.
 */
const shortenSong = (seconds) => {
  const rate = 8000
  let bits = ''
  // a 0 for every 2^k in the number, a 1, and the rest in k bits
  const put = (value, k) => { bits += '0'.repeat(value >> k) + '1' + (k ? (value % 2 ** k).toString(2).padStart(k, '0') : '') }
  const byte = (value) => value.toString(2).padStart(8, '0')
  // 16 bits little endian, one channel, the length of a block, no prediction, no mean and no bytes to skip: each after its own k
  for (const [value, k] of [[5, 2], [1, 0], [256, 8], [0, 0], [0, 0], [0, 0]]) { put(k, 2); put(value, k) }
  const wav = waveHeader({ codec: 1, rate, byteRate: 2 * rate, block: 2, bits: 16, bytes: 2 * rate * seconds })
  put(9, 2)
  put(wav.length, 5)
  for (const value of wav) put(value, 8)
  for (let at = 0; at < seconds * rate; at += 256) {
    const samples = Array.from({ length: 256 }, (_, i) => (at + i) / rate)
      .map((t) => t % 1 < 0.1 ? Math.round(16384 * Math.sin(2 * Math.PI * beepPitch(Math.floor(t)) * t)) : 0)
    if (!samples.some(Boolean)) { put(8, 2); continue }
    put(0, 2)
    put(14, 3)
    for (const sample of samples) put(sample < 0 ? -2 * sample - 1 : 2 * sample, 15)
  }
  put(4, 2)
  const packed = bits.match(/.{1,8}/g).map((part) => parseInt(part.padEnd(8, '0'), 2))
  return Buffer.concat([Buffer.from('ajkg\x02', 'latin1'), Buffer.from(packed)])
}

/** Silence in Musepack 8, which ffmpeg cannot write either, with an index that has an entry for every 128 packets, or 3.3 s. */
const silentMusepack = (seconds) => {
  const packets = Math.ceil(seconds * 44100 / 1152), size = 4
  // 7 bits in each byte, and whether another one follows
  const number = (value) => [...value > 127 ? number(value >> 7).map((byte) => byte | 128) : [], value & 127]
  const chunk = (tag, bytes) => [...Buffer.from(tag), 3 + bytes.length, ...bytes]
  const header = chunk('SH', [0, 0, 0, 1, 8, ...number(packets * 1152), 0, 0x00, 0x10])
  const index = (first) => {
    const entries = Math.ceil(packets / 128)
    const bits = [entries, 7, first, first + 128 * size].map((value, i) => i === 1
      ? value.toString(2).padStart(4, '0') : number(value).map((byte) => byte.toString(2).padStart(8, '0')).join('')).join('')
      // each further entry is as far from the last one as that is from the one before
      + '1000000000000'.repeat(entries - 2)
    return chunk('ST', bits.match(/.{1,8}/g).map((part) => parseInt(part.padEnd(8, '0'), 2)))
  }
  // where the index is, counted from here, comes before it
  const start = [...Buffer.from('MPCK'), ...header, ...chunk('SO', [4])]
  return Buffer.from([...start, ...index(start.length + index(128).length), ...Array(packets).fill(chunk('AP', [0])).flat(), ...chunk('SE', [])])
}

/**
 * Each entry names the bug it exists to catch. `strict` is for encoders ffmpeg marks experimental. `then` are the options of
 * further parts of a transport stream, each as long as the first and joined to it. `bytes` makes a file without ffmpeg.
 */
export const FIXTURES = [
  {
    name: 'dense-index.mp4',
    why: 'copying a large keyframe index into an embind result can grow the heap and detach the mp4 header',
    seconds: 12_500,
    inputs: ['-f', 'lavfi', '-i', 'color=c=black:size=32x32:r=24'],
    maps: ['-map', '0:v'],
    args: ['-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-g', '1', '-movflags', '+faststart'],
  },
  ...['yuv420p', 'yuv420p10le'].map((format, i) => ({
    name: i ? 'hi10-motion.mkv' : 'avc8-motion.mkv',
    why: 'moving chroma and unweighted B-frames exercise H.264 fractional motion compensation and rounded averages',
    seconds: 3,
    inputs: ['-f', 'lavfi', '-i', 'testsrc2=size=318x238:rate=12'],
    maps: ['-map', '0:v'],
    args: ['-c:v', 'libx264', '-pix_fmt', format, '-bf', '3', '-g', '18', '-x264-params', 'weightp=0:weightb=0:scenecut=0'],
  })),
  ...['yuv420p', 'yuv420p10le'].map((format, i) => ({
    name: `hevc${i ? 10 : 8}-motion.mkv`,
    why: 'HEVC prediction and sample adaptive offset filtering at cropped edges and across B-frames',
    seconds: 3,
    inputs: ['-f', 'lavfi', '-i', 'testsrc2=size=318x238:rate=12'],
    maps: ['-map', '0:v'],
    args: [
      '-c:v', 'libx265', '-pix_fmt', format, '-bf', '3', '-g', '18',
      '-x265-params', 'pools=2:frame-threads=1:sao=1:weightp=0:weightb=0:scenecut=0:log-level=error',
    ],
  })),
  {
    name: 'hi10-aac.mkv',
    why: '10-bit plane padding, B-frame drain, explicit colour and a non-square pixel aspect ratio',
    seconds: 8,
    subtitles: 'subrip',
    inputs: inputs('318x238'),
    args: [
      '-vf', "format=yuv420p10le,geq=lum='64+80*floor(T)':cb=384:cr=640,setsar=4/3",
      '-c:v', 'libx264', '-preset', 'veryfast', '-g', '20', '-bf', '3', '-sc_threshold', '0',
      '-pix_fmt', 'yuv420p10le', '-colorspace', 'bt709', '-color_primaries', 'bt709',
      '-color_trc', 'bt709', '-x264-params', 'colorprim=bt709:transfer=bt709:colormatrix=bt709', '-color_range', 'tv', '-c:a', 'aac',
    ],
  },
  {
    name: 'hi10-cut.mkv',
    why: 'white columns that the film cuts off at its left, too few to begin the rows at an address FFmpeg likes',
    seconds: 1,
    inputs: inputs(),
    maps: ['-map', '0:v'],
    args: [
      '-vf', "format=yuv420p10le,geq=lum='if(lt(X,26),940,64)':cb=512:cr=512",
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p10le', '-x264-params', 'crop-rect=26,0,0,0',
    ],
  },
  {
    name: 'mpeg4-dual.mkv',
    why: 'a non-MSE video track and two distinct audio paths for switching on seek',
    seconds: 6,
    inputs: inputs(),
    maps: ['-map', '0:v', '-map', '1:a', '-map', '1:a'],
    args: [...encode(), '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', '-c:a:0', 'aac', '-c:a:1', 'pcm_s16le'],
  },
  {
    name: 'mpeg2-only.mkv',
    why: 'a video-only file with full-height chroma and reordered frames',
    seconds: 4,
    inputs: inputs('318x238', 25),
    maps: ['-map', '0:v'],
    args: [...encode(25), '-c:v', 'mpeg2video', '-bf', '2', '-pix_fmt', 'yuv422p'],
  },
  ...[['dv-pal.dv', 'yuv420p', '720x576', 25], ['dv-ntsc.avi', 'yuv411p', '720x480', '30000/1001']].map(([name, layout, size, fps]) => ({
    name,
    why: `what a camcorder with DV tapes records, with ${layout} pictures`,
    seconds: 2,
    inputs: ['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=${fps}`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
    args: ['-c:v', 'dvvideo', '-pix_fmt', layout, '-c:a', 'pcm_s16le', '-ac', '2'],
  })),
  // what ffmpeg can write of older films, of film editing and of films without loss
  ...[
    ['rv10.rm', 'rv10'], ['rv20.rm', 'rv20'], ['ffv1.mkv', 'ffv1', 'yuv420p10le'], ['ffvhuff.avi', 'ffvhuff'], ['huffyuv.avi', 'huffyuv', 'yuv422p'],
    ['magicyuv.avi', 'magicyuv', 'yuv444p'], ['utvideo.avi', 'utvideo'], ['cfhd.mov', 'cfhd', 'yuv422p10le'], ['dnxhd.mov', 'dnxhd', 'yuv422p', '-profile:v', 'dnxhr_sq'],
    ['prores.mov', 'prores_ks', 'yuv422p10le', '-bsf:v', 'prores_metadata=color_primaries=unknown:color_trc=unknown:colorspace=unknown'],
  ].map(([name, encoder, layout = 'yuv420p', ...options]) => ({
    name,
    why: 'a format that no browser plays, in the layout it is mostly found in',
    seconds: 1,
    inputs: ['-f', 'lavfi', '-i', 'testsrc2=s=256x144:r=10'],
    maps: ['-map', '0:v'],
    args: ['-c:v', encoder, '-pix_fmt', layout, '-g', '5', ...options],
  })),
  ...[['svq1.mov', 'svq1', 'yuv410p', { packHeader: true }], ['cinepak.avi', 'cinepak', 'rgb24'], ['msvideo1.avi', 'msvideo1', 'rgb555le']].map(([name, encoder, layout, more]) => ({
    name,
    why: 'its pictures come in a layout that nothing can draw. The square on them is white and the rest black, which stay exact when they are converted',
    seconds: 1,
    inputs: ['-f', 'lavfi', '-i', "color=s=64x64:r=10,format=gray,geq=lum='255*eq(floor(X/16)+4*floor(Y/16),N)'"],
    maps: ['-map', '0:v'],
    args: ['-c:v', encoder, '-pix_fmt', layout, '-g', '5'],
    ...more,
  })),
  // x264 begins a scene with a picture that only looks like a keyframe
  ...[['divx3.avi', 'msmpeg4'], ['xvid.avi', 'mpeg4', '-bf', '2'], ['scenes.avi', 'libx264', '-x264-params', 'scenecut=40']].map(([name, ...codec]) => ({
    name,
    why: 'its index says where the keyframes are, and an unfinished download has none yet',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(100), '-c:v', ...codec, '-pix_fmt', 'yuv420p', '-c:a', 'libmp3lame'],
  })),
  ...['palette.avi', 'palette.mov'].map(name => ({
    name,
    why: 'a film in 8 bit has its colours in its header, and swscale turns them into those of BT.601, also above SD',
    seconds: 4,
    inputs: ['-f', 'lavfi', '-i', 'color=s=64x580:r=1:d=4,geq=r=200:g=40:b=40,split[a][b];[a]palettegen[p];[b][p]paletteuse'],
    maps: ['-map', '0:v'],
    args: ['-c:v', 'rawvideo'],
  })),
  ...['libvpx', 'flv', 'h263', 'wmv1', 'wmv2', 'msmpeg4v2', 'msmpeg4'].map(encoder => ({
    name: `${encoder}-only.mkv`,
    why: 'exercise software decoders outside the mp4 passthrough list',
    seconds: 1,
    inputs: inputs('176x144'),
    maps: ['-map', '0:v'],
    args: ['-c:v', encoder, '-pix_fmt', 'yuv420p'],
  })),
  {
    name: 'raw-queue.nut',
    why: 'a second of its pictures is more than the 32 MiB that a reader of the sound may keep of lighter ones',
    seconds: 1.6,
    inputs: inputs('1280x720', 30),
    args: ['-c:v', 'rawvideo', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-aac.mkv',
    why: 'baseline remux, thumbnails and seeking',
    seconds: 60,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-bframes-aac.mkv',
    why: "B-frames put a stream's first decode time 2 frames before its first picture, which moved every track",
    seconds: 20,
    // keyframes at 0 and 10.01 s, and veryfast is the fastest preset that writes B-frames
    inputs: inputs(`${WIDTH}x${HEIGHT}`, '24000/1001'),
    args: [...encode(240), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-unneeded.mkv',
    why: 'seven of eight pictures are B-frames no other one needs, which a decoder behind the sound leaves out',
    seconds: 5,
    inputs: inputs('640x360', 24),
    args: ['-vf', 'noise=alls=30:allf=t', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-g', '240', '-bf', '7', '-b_strategy', '0', '-sc_threshold', '0', '-x264-params', 'b-pyramid=none', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-fields.ts',
    why: 'a field of a picture is a packet of its own, and a decoder that gets only one of a pair spoils the next one too',
    seconds: 10,
    stream: fieldCodedH264,
    timePairs: true,
    inputs: ['-f', 'h264', '-framerate', '25'],
    maps: ['-map', '0:v'],
    args: ['-c:v', 'copy', '-bsf:v', 'setts=ts=N/(50*TB):duration=1/(50*TB)'],
  },
  {
    name: 'h264-many.mkv',
    why: 'more pictures than fit beside a reader of the sound, whose reads are then refused, with keyframes 10 s apart',
    seconds: 40,
    inputs: inputs('64x48', 500),
    args: ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '5000', '-keyint_min', '5000', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'no-frame-rate.webm',
    why: 'as browsers record: pictures at uneven times and no frame rate, which FFmpeg reads as a millisecond for each',
    seconds: 20,
    dropFrameRate: true,
    inputs: inputs(`${WIDTH}x${HEIGHT}`, 24),
    args: [
      '-vf', `${colourByTime},settb=1/1000,setpts='PTS+floor(random(1)*17)'`, '-fps_mode', 'passthrough', '-enc_time_base:v', '1/1000',
      '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-auto-alt-ref', '0', '-g', '240', '-keyint_min', '240', '-pix_fmt', 'yuv420p', '-c:a', 'libopus',
    ],
  },
  {
    name: 'h264-ac3.mkv',
    why: 'ac3 used to abort the whole module inside avformat_write_header',
    seconds: 30,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'ac3'],
  },
  {
    name: 'h264-eac3.mkv',
    why: 'the eac3 transcode path that ac3 now shares',
    seconds: 30,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'eac3'],
  },
  ...['ac3', 'eac3'].map(codec => ({
    name: `short-${codec}.mkv`,
    why: 'after the audio ends a seek still needs to play the remaining pictures',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-af', 'atrim=end=3', '-c:a', codec],
  })),
  {
    name: 'h264-aac51-pce.mkv',
    why: "5.1(side) aac names its layout in a program config element, and Chrome refuses the whole init segment for it",
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-af', 'pan=5.1(side)|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0', '-c:a', 'aac'],
  },
  {
    name: 'h264-aac51.mkv',
    why: 'the same 5.1 named by number, which every browser takes, so it still passes through',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-af', 'pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0', '-c:a', 'aac'],
  },
  {
    name: 'h264-aac71.mkv',
    why: "FFmpeg's aac encoder numbers 7.1 as 12, past the last layout Chrome knows, and Chrome refuses the whole init segment for it",
    seconds: 10,
    renumberAac71: true,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-af', 'pan=7.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0|c6=c0|c7=c0', '-c:a', 'aac'],
  },
  {
    name: 'hevc10-aac.mkv',
    why: 'hevc offers no prefer-software WebCodecs decoder, and a hardware one repeats frame one',
    seconds: 30,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none', '-crf', '18', '-pix_fmt', 'yuv420p10le', '-c:a', 'aac'],
  },
  {
    name: 'hevc10-opengop-aac.mkv',
    why: 'open-GOP HEVC CRA+RASL seeks emit unset DTS on the first two packets before lower DTSs, dropping reference pictures',
    seconds: 10,
    inputs: inputs(`${WIDTH}x${HEIGHT}`, 24),
    args: [
      '-vf', colourByTime,
      '-c:v', 'libx265', '-preset', 'medium', '-crf', '24', '-pix_fmt', 'yuv420p10le',
      '-x265-params', 'open-gop=1:radl=0:bframes=4:b-pyramid=1:keyint=24:min-keyint=24:scenecut=0:log-level=none',
      '-c:a', 'aac',
    ],
  },
  {
    name: 'hevc-layers.mkv',
    why: 'three temporal layers: HEVC marks a picture as unneeded that only pictures of a higher layer need',
    seconds: 4,
    layerHevc: true,
    inputs: inputs(`${WIDTH}x${HEIGHT}`, 24),
    args: [
      '-vf', "geq=lum='mod(X+4*N,256)':cb=128:cr=128",
      '-c:v', 'libx265', '-preset', 'fast', '-crf', '28', '-pix_fmt', 'yuv420p',
      '-x265-params', 'keyint=96:min-keyint=96:scenecut=0:bframes=3:b-adapt=0:b-pyramid=1:ref=1:info=0:repeat-headers=0:log-level=none',
      '-c:a', 'aac',
    ],
  },
  {
    name: 'h264-aac.mp4',
    why: 'mov time_base is not 1/1000, which is the only thing that made the unrescaled seek look correct',
    seconds: 30,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-video_track_timescale', '90000'],
  },
  {
    name: 'h264-aac-subs.mkv',
    why: 'the subtitle packet path, which leaked one AVPacket per dialogue line',
    seconds: 30,
    subtitles: true,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-aac-pgs.mkv',
    why: 'non-text PGS subtitle packets carry binary bytes and must bypass UTF-8 string conversion',
    seconds: 4,
    pgs: true,
    subtitles: true,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'marked-tracks.mkv',
    why: 'two sounds and two tracks of lines, each marked as something else, and a line that is on at the keyframe at 8 s',
    seconds: 20,
    inputs: inputs(),
    maps: ['-map', '0:v', '-map', '1:a', '-map', '1:a', '-map', '2:s'],
    args: [
      ...encode(FPS * 8), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-disposition:a:0', 'comment', '-disposition:a:1', 'default+original', '-disposition:s:0', 'forced', '-disposition:s:1', 'default+hearing_impaired',
    ],
    subtitles: 'srt',
  },
  {
    name: 'h264-aac-srt.mkv',
    why: 'a SubRip track has no ASS header and plain text lines, so the player dropped every line of it',
    seconds: 30,
    subtitles: 'srt',
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-aac-movtext.mp4',
    why: 'an mp4 subtitle track counts in its own timescale, 1/1000000 from ffmpeg, where matroska counts milliseconds',
    seconds: 20,
    subtitles: 'mov_text',
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-truehd.mkv',
    why: 'audio the mp4 muxer cannot write must drop to video only, not abort',
    seconds: 10,
    strict: true,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'truehd'],
  },

  // One per REASON a container used to fail, not one per extension. Nothing here is about the extension:
  // avi and mpegts fail for what they do to h264, webm for codecs nothing knew how to name.
  {
    name: 'h264-aac.avi',
    why: "avi tags h264 with its own fourcc, and the mp4 muxer refuses tags it does not recognise",
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-bframes.avi',
    why: 'an AVI says when a picture is decoded, and not when it is shown, which is another order here',
    seconds: 1,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-nellymoser.flv',
    why: 'its sound decoder is only in ffmpeg-inputs.flags, so a build that loses that list plays it silent',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'nellymoser', '-ar', '44100', '-ac', '1'],
  },
  {
    name: 'h264-aac.ts',
    why: 'mpegts carries Annex-B video and ADTS audio, and mp4 takes neither as-is',
    seconds: 20,
    // A broadcast capture's clock starts wherever the broadcast's did. mpegts already starts ~1.4s in on
    // its own, but that is inside one GOP, so a seek that never converts back to the input's clock still
    // lands on the right keyframe and looks correct. Ten minutes in, it cannot.
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-output_ts_offset', '600'],
    inputs: inputs(),
  },
  {
    name: 'shifted-aac.ts',
    why: 'as in many recordings, the frames of the sound run over the borders of packets, and the first and the last one are cut',
    seconds: 5,
    shiftSound: true,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'large-pictures.ts',
    why: 'FFmpeg hands out the first 200 KB of a picture before it has read the rest, which can be missing',
    seconds: 1,
    inputs: inputs('480x360'),
    args: ['-vf', 'noise=alls=100:allf=t', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '5', '-qp', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  ...[['front.mp4', '-movflags', '+faststart'], ['fragments.mp4', '-movflags', '+frag_keyframe+empty_moov'], ['h264-aac.flv']].map(([name, ...options]) => ({
    name,
    why: 'a download that is not finished ends in the middle of a picture, and these play without their end',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', ...options],
  })),
  ...[['reordered.mp4'], ['reordered-fragments.mp4', '-movflags', '+frag_keyframe+empty_moov'], ['reordered-negative.mp4', '-movflags', '+negative_cts_offsets']].map(([name, ...options]) => ({
    name,
    why: 'its index says when pictures are decoded, and a seek goes by when they are shown, 0.2 s later',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', ...options],
  })),
  ...[['hole-aac.mkv', 'aac'], ['hole-mp3.mkv', 'libmp3lame'], ['hole-opus.mp4', 'libopus']].map(([name, encoder]) => ({
    name,
    why: 'the sound from 4 to 6 s is missing, as after a bad reception, and what comes after it came 2 s early',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', encoder, '-bsf:a', "noise=drop='between(pts*tb,4,6)'"],
  })),
  {
    name: 'stalled-times.mkv',
    why: 'the clock of a live recording runs 0.4 s ahead of the sound at 5 s and is back with it at 5.5 s, and no sound is missing',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-bsf:a', "setts=ts='TS+between(TS*TB,5,5.5)*(5.5-TS*TB)*0.8/TB'"],
  },
  {
    name: 'late-wma.mkv',
    why: "a decoder of Windows Media is up to three frames late. FFmpeg's encoder never shows that, so here the times run 0.15 s ahead",
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'wmav2', '-bsf:a', "setts=ts='TS+gte(N,10)*0.15/TB'"],
  },
  {
    name: 'short-opus.mkv',
    why: 'Matroska counts milliseconds, and says that a packet of 2.5 ms lasts 2',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-frame_duration', '2.5', '-application', 'lowdelay'],
  },
  {
    name: 'opus.nut',
    why: 'NUT does not say how long a packet of opus lasts',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'libopus'],
  },
  {
    name: 'wrong-end.mkv',
    why: 'the last packet of the sound has a time 300 s too late',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'libmp3lame', '-bsf:a', "setts=ts='TS+gt(TS*TB,9.97)*300/TB'"],
  },
  {
    name: 'late-sound.mkv',
    why: 'the sound starts 3 s after the picture, and a browser does not play before it has both',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-bsf:a', "noise=drop='lt(pts*tb,3)'"],
  },
  {
    name: 'long-hole.mkv',
    why: 'the sound from 5 to 45 s is missing, and the worker answers nothing else while it encodes that much silence',
    seconds: 50,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'libmp3lame', '-bsf:a', "noise=drop='between(pts*tb,5,45)'"],
  },
  ...[
    ['joined-aac.mkv', 14.5, 'two recordings in one file: no picture from 4 to 14 s, and no sound from a little before to a little after'],
    ['joined-late.mkv', 17, 'the same, but the sound of the second one starts 3 s after its picture'],
    ['joined-bframes.mkv', 14.5, 'the same with pictures out of order: FFmpeg says that the first one behind the gap is stored before it', '-bf', '1', '-force_key_frames', '4,14'],
  ].map(([name, back, why, ...order]) => ({
    name,
    why,
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', ...order, '-pix_fmt', 'yuv420p', '-bsf:v', "noise=drop='between(pts*tb,4,13.99)'",
      '-c:a', 'aac', '-bsf:a', `noise=drop='between(pts*tb,3.5,${back})'`],
  })),
  {
    name: 'joined-mp3.mkv',
    why: 'two recordings in one file, whose clock jumps from 4 to 704 s',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-bsf:v', "setts=ts='TS+gte(TS*TB,4)*700/TB'",
      '-c:a', 'libmp3lame', '-bsf:a', "setts=ts='TS+gte(TS*TB,4)*700/TB'"],
  },
  {
    name: 'two-layouts.mkv',
    why: 'the second track has another layout and rate than the init segment, which stays that of the first',
    seconds: 10,
    maps: ['-map', '0:v', '-map', '1:a', '-map', '1:a'],
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac:a:0', '6', '-ac:a:1', '2', '-ar:a:1', '44100'],
  },
  {
    name: 'raw.264',
    why: 'has no times and no index, so FFmpeg read it to its end for a jump, and then said that there was none',
    seconds: 3,
    maps: ['-map', '0:v'],
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p'],
  },
  {
    name: 'raw-bframes.264',
    why: 'says as little of when a picture is shown as an AVI',
    seconds: 1,
    maps: ['-map', '0:v'],
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'],
  },
  {
    name: 'raw.hevc',
    why: 'names no frame rate, so a picture lasted for a tick of the clock of FFmpeg, and has B-frames',
    seconds: 3,
    maps: ['-map', '0:v'],
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none:no-vui-timing-info=1', '-crf', '28', '-pix_fmt', 'yuv420p'],
  },
  {
    name: 'animation.mov',
    why: 'the module has no decoder for its picture, and names it',
    seconds: 1,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'qtrle', '-c:a', 'aac'],
  },
  {
    name: 'far-keyframes.m2ts',
    why: 'a long recording names no place of a keyframe, and here one lies up to 2.5 MB before the place of a jump',
    seconds: 60,
    inputs: inputs(),
    args: [...encode(FPS * 10), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-muxrate', '2M'],
  },
  {
    name: 'hevc.mpg',
    why: 'any place in the middle of a program stream lies in a picture, and the rest of it comes first, with the next picture joined to it',
    seconds: 20,
    inputs: inputs(),
    args: ['-vf', 'noise=alls=20:allf=t', '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none:keyint=10:min-keyint=10:scenecut=0', '-crf', '28', '-pix_fmt', 'yuv420p', '-c:a', 'mp2', '-f', 'vob'],
  },
  {
    name: 'mpeg2.mpg',
    why: 'as on a DVD: a packet has the end of one picture and some whole ones, and FFmpeg knows the place of the first of them only',
    seconds: 20,
    inputs: inputs(undefined, 25),
    args: ['-filter:v', colourByTime, '-g', '25', '-bf', '2', '-sc_threshold', '1000000000', '-c:v', 'mpeg2video', '-q:v', '6', '-pix_fmt', 'yuv420p', '-c:a', 'mp2', '-f', 'vob'],
  },
  {
    name: 'vc1.ts',
    why: 'after a jump FFmpeg took pictures of VC-1 for keyframes that are none, and here the first two have the same decode time',
    seconds: 20,
    stream: grayVc1,
    inputs: ['-f', 'vc1', '-framerate', '10'],
    maps: ['-map', '0:v'],
    args: ['-c:v', 'copy'],
  },
  {
    name: 'vc1-cut.ts',
    why: 'begins between two keyframes, as recordings do. The first one is at 1 s',
    seconds: 4,
    stream: (seconds) => grayVc1(seconds, 10),
    inputs: ['-f', 'vc1', '-framerate', '10'],
    maps: ['-map', '0:v'],
    args: ['-c:v', 'copy'],
  },
  {
    name: 'clock-again.ts',
    why: 'the clock of a transport stream has 33 bits, and it starts again 2.3 s into this one',
    seconds: 8,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-output_ts_offset', '95440'],
  },
  {
    name: 'from-zero.ts',
    why: 'its first picture is at 0, so it is stored before that',
    seconds: 4,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-copyts', '-avoid_negative_ts', 'disabled', '-muxdelay', '0', '-muxpreload', '0'],
  },
  {
    name: 'trimmed.mp4',
    why: 'cut at 9 s without encoding: the pictures since the keyframe at 0 are in it, and an edit list hides them',
    seconds: 11,
    inputs: ['-ss', '9', '-i', join(FIXTURE_DIR, 'h264-bframes-aac.mkv')],
    maps: ['-map', '0'],
    args: ['-c', 'copy', '-movflags', '+frag_keyframe+empty_moov+delay_moov'],
  },
  ...['mp4', 'avi'].map((container) => ({
    name: `cut-start.${container}`,
    why: 'cut between two keyframes without encoding: the first 1.5 s have no picture, and FFmpeg refused to go there',
    seconds: 10,
    inputs: ['-ss', '0.5', '-i', join(FIXTURE_DIR, 'h264-aac.mkv')],
    maps: ['-map', '0'],
    // with the times as they are, FFmpeg 6 begins it at 21 ms, and then a place before its first picture is no problem
    args: ['-c', 'copy', '-copyinkf', '-copypriorss', '0', '-bsf:v', `${container === 'avi' ? 'h264_mp4toannexb,' : ''}setts=ts=TS-STARTPTS`],
  })),
  {
    name: 'trimmed-index.mp4',
    why: 'the same with an index, where FFmpeg marks the hidden pictures itself, cut at the last one before a keyframe: two of them are stored behind it',
    seconds: 11,
    inputs: ['-ss', '9.96', '-i', join(FIXTURE_DIR, 'h264-bframes-aac.mkv')],
    maps: ['-map', '0'],
    args: ['-c', 'copy'],
  },
  {
    name: 'two-cuts.mp4',
    why: 'an edit list with two parts, each between two keyframes, so there are hidden pictures and sound in the middle as well',
    seconds: 20,
    inputs: ['-i', join(FIXTURE_DIR, 'h264-bframes-aac.mkv')],
    maps: ['-map', '0'],
    args: ['-c', 'copy'],
    cuts: [[2, 4], [12, 14]],
  },
  {
    name: 'h264-opengop-aac.mkv',
    why: 'pictures behind a keyframe that are shown before it, and need ones from before it',
    seconds: 10,
    inputs: inputs(`${WIDTH}x${HEIGHT}`, 24),
    args: [
      '-c:v', 'libx264', '-preset', 'fast', '-pix_fmt', 'yuv420p',
      '-x264-params', 'open-gop=1:keyint=48:min-keyint=48:scenecut=0:bframes=3:b-adapt=0:ref=1:weightp=0', '-c:a', 'aac',
    ],
  },
  {
    name: 'h264-opengop-unmarked.mkv',
    why: 'the same without the message that a decoder can begin at such a keyframe, so only the container calls it one',
    seconds: 10,
    inputs: inputs(`${WIDTH}x${HEIGHT}`, 24),
    args: [
      '-vf', colourByTime, '-c:v', 'libx264', '-preset', 'fast', '-pix_fmt', 'yuv420p',
      '-x264-params', 'open-gop=1:keyint=48:min-keyint=48:scenecut=0:bframes=3:b-adapt=0:ref=3', '-bsf:v', 'filter_units=remove_types=6',
      '-c:a', 'aac',
    ],
  },
  ...[
    ['unmarked.mkv', 'marks no keyframe and has no list of them', (bytes, block) => { bytes[block + 3] &= 0x7f }],
    ['before-start.mkv', 'all of it lies before the time 0', (bytes, block) => { bytes.writeInt16BE(bytes.readInt16BE(block + 1) - 20_000, block + 1) }],
    ['marked-message.mkv', 'marks packets as keyframes that hold a message and no picture', (bytes, block) => {
      if (bytes[block] === 0x81 && bytes.readInt16BE(block + 1) === 1500) { bytes[block + 3] |= 0x80; bytes[block + 8] = 6 }
    }],
  ].map(([name, why, changeBlock]) => ({
    name, why, changeBlock,
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  })),
  {
    name: 'recording.mkv',
    why: 'begins anywhere, here with such a keyframe, so the pictures behind it lie before 0',
    seconds: 7,
    inputs: ['-ss', '4.3', '-i', join(FIXTURE_DIR, 'h264-opengop-aac.mkv')],
    maps: ['-map', '0'],
    args: ['-c', 'copy'],
  },
  {
    name: 'flash.flv',
    why: 'the sound starts 25 ms before the picture, and FFmpeg refuses to go to a time before the first picture of an flv',
    seconds: 6,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'flv1', '-pix_fmt', 'yuv420p', '-c:a', 'libmp3lame', '-ar', '44100'],
  },
  {
    name: 'news-film-news.ts',
    why: 'the aac goes from stereo to 5.1 and back, which a transport stream may do and an init segment cannot say',
    seconds: 4,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'],
    then: [['-ac', '6'], []],
  },
  {
    name: 'damaged.avi',
    why: 'the picture at 2 s is noise, which the decoder refuses, and so are those from 4.5 to 40 s, as in a download with a hole',
    seconds: 42,
    inputs: inputs(),
    maps: ['-map', '0:v'],
    args: ['-filter:v', colourByTime, '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-bsf:v', "noise=amount='eq(n,20)+between(n,45,400)'"],
  },
  {
    name: 'noise.avi',
    why: 'all of its pictures are noise, but they are so few that they could be the damaged start of a longer film',
    seconds: 2,
    inputs: inputs(),
    maps: ['-map', '0:v'],
    args: ['-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-bsf:v', 'noise=amount=1'],
  },
  {
    name: 'noise.mkv',
    why: 'all of its pictures are noise, and this decoder hands out nothing for them, but refuses none',
    seconds: 2,
    inputs: inputs(),
    maps: ['-map', '0:v'],
    args: ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-bsf:v', 'noise=amount=1'],
  },
  {
    name: 'hevc-aac.ts',
    why: 'the hevc profile_tier_level has to be read out of an Annex-B SPS, emulation prevention and all',
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'hevc-aac.mkv',
    why: 'the hvcC half of the pair: identical stream to hevc-aac.ts, so the two codec strings must match',
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'hevc-rext.mkv',
    why: 'the only hevc profile whose compatibility flags exceed 9, where a decimal printf stops matching hex',
    seconds: 5,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none', '-crf', '20', '-pix_fmt', 'yuv444p', '-c:a', 'aac'],
  },
  {
    name: 'hevc-pq.mkv',
    why: 'the usual HDR release: libav decodes its thumbnails, which came out as the PQ codes, gray and dim',
    seconds: 6,
    inputs: inputs(),
    args: [...pqBands, '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none:colorprim=9:transfer=16:colormatrix=9:range=limited', '-crf', '10', '-c:a', 'aac'],
  },
  {
    name: 'hevc-pq-phone.mp4',
    why: 'swscale rounds coarsely for an even width, which a turned preview has, and the HDR curve makes a darker picture of it',
    seconds: 2,
    inputs: ['-noautorotate', '-display_rotation', '90', ...inputs('320x180')],
    args: [...pqBandsAlong('Y/H'), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none:colorprim=9:transfer=16:colormatrix=9:range=limited', '-crf', '10', '-tag:v', 'hvc1', '-c:a', 'aac'],
  },
  {
    name: 'vp9-pq.webm',
    why: 'a VP9 stream says nothing about PQ, only the container does, so WebCodecs was never told',
    seconds: 6,
    inputs: inputs(),
    args: [...pqBands, '-c:v', 'libvpx-vp9', '-profile:v', '2', '-deadline', 'realtime', '-cpu-used', '8', '-crf', '10', '-b:v', '0', '-c:a', 'libopus'],
  },
  {
    name: 'av1-pq.webm',
    why: 'an AV1 stream does say PQ, so Chromium converted it with a curve of its own',
    seconds: 6,
    inputs: inputs(),
    args: [...pqBands, '-c:v', 'libsvtav1', '-preset', '10', '-crf', '10', '-c:a', 'libopus'],
  },
  {
    name: 'hevc-709.mkv',
    why: 'thumbnails libav decodes assumed BT.601, which shifts the colours of everything in HD',
    seconds: 6,
    inputs: inputs(),
    args: [
      '-filter:v', "geq=r=200:g=40:b=40,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
      '-g', String(GOP), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none:colorprim=1:transfer=1:colormatrix=1:range=limited', '-crf', '10', '-c:a', 'aac',
    ],
  },
  {
    name: 'hevc-untagged.mkv',
    why: 'a widescreen 720p film with no colour tags is BT.709 to every browser, though it is not above 576 lines',
    seconds: 4,
    inputs: inputs('1280x536'),
    args: [
      '-filter:v', 'geq=r=200:g=40:b=40,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown',
      '-g', String(GOP), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none', '-crf', '10', '-c:a', 'aac',
    ],
  },
  {
    name: 'hevc-container-pq.mkv',
    why: 'only the container says that this film is HDR, which FFmpeg forgets once it has read the stream',
    seconds: 6,
    inputs: inputs(),
    args: [
      ...pqBands, '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none:colorprim=9:transfer=16:colormatrix=9:range=limited', '-crf', '10',
      '-bsf:v', 'hevc_metadata=colour_primaries=2:transfer_characteristics=2:matrix_coefficients=2', '-c:a', 'aac',
    ],
  },
  {
    name: 'h264-untagged.mkv',
    why: 'a small film with no colour tags is BT.601 to every player, and to Chrome too, but not through MediaSource',
    seconds: 2,
    inputs: inputs(),
    args: [
      '-filter:v', 'geq=r=200:g=40:b=40,scale=out_color_matrix=bt601:out_range=tv,format=yuv420p,setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10', '-c:a', 'aac',
    ],
  },
  {
    name: 'two-shapes.ts',
    why: 'a broadcast goes from 16:9 to 4:3, and only its pictures say so',
    seconds: 2,
    inputs: inputs(),
    args: ['-c:v', 'mpeg2video', '-pix_fmt', 'yuv420p', '-aspect', '16:9', '-c:a', 'mp2'],
    then: [['-aspect', '4:3']],
  },
  {
    name: 'rgb.nut',
    why: 'swscale takes RGB through YUV and back, and used another matrix for each way above SD',
    seconds: 4,
    inputs: inputs('64x580', 1),
    args: ['-filter:v', 'geq=r=200:g=40:b=40,format=bgr24', '-c:v', 'rawvideo', '-pix_fmt', 'bgr24', '-c:a', 'aac'],
  },
  {
    name: 'rgb.mkv',
    why: 'what a screen recorder writes without loss: RGB in full range, which nothing can draw as it is',
    seconds: 1,
    inputs: inputs('64x64'),
    maps: ['-map', '0:v'],
    args: ['-filter:v', 'geq=r=200:g=40:b=40,format=bgr24', '-c:v', 'libx264rgb', '-qp', '0', '-color_range', 'pc', '-colorspace', 'rgb'],
  },
  {
    name: 'rgb-screen.mkv',
    why: 'full-range planar RGB with saturated colours, gray and two pixels after the last SIMD group',
    seconds: 1,
    inputs: inputs('66x54', 1),
    maps: ['-map', '0:v'],
    args: [
      '-vf', "geq=r='mod(X*37+Y*19,256)':g='mod(X*11+Y*23,256)':b='mod(X*7+Y*43,256)',format=bgr24",
      '-c:v', 'libx264rgb', '-qp', '0', '-color_range', 'pc', '-colorspace', 'rgb',
    ],
  },
  {
    name: 'vp9-opus.webm',
    why: 'vp9 stores its level nowhere, so it is derived from the picture size and rate',
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-crf', '40', '-b:v', '0', '-pix_fmt', 'yuv420p', '-c:a', 'libopus'],
  },
  {
    name: 'one-keyframe.mkv',
    why: 'a webcam sends one keyframe, and FFmpeg looks in all that follows for a later one',
    seconds: 20,
    inputs: inputs(),
    args: [...encode(1000), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'no-index.mkv',
    why: 'a recording handed out as it is made lists its keyframes nowhere',
    seconds: 20,
    inputs: ['-i', join(FIXTURE_DIR, 'h264-aac.mkv')],
    maps: ['-map', '0'],
    args: ['-c', 'copy', '-live', '1'],
  },
  {
    name: 'recorded.webm',
    why: 'a browser that hands out a recording piece by piece names no length in it, and only the last block tells that',
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '200k', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-live', '1'],
  },
  {
    name: 'container-shape.webm',
    why: 'only the container can say that the pixels of vp9 are not square, and the mp4 did not take it over',
    seconds: 2,
    inputs: inputs('200x160'),
    args: ['-vf', quarters, '-aspect', '12:5', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-crf', '20', '-b:v', '0', '-pix_fmt', 'yuv420p', '-c:a', 'libopus'],
  },
  {
    name: 'stream-shape.mkv',
    why: 'Matroska without a display size reads as square pixels, which must not hide the shape the stream has',
    seconds: 2,
    inputs: inputs('200x160'),
    args: ['-vf', quarters, '-c:v', 'libx264', '-preset', 'ultrafast', '-bsf:v', 'h264_metadata=sample_aspect_ratio=48/25', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'absurd-shape.mkv',
    why: 'Chrome refuses an mp4 whose picture would be over 32767 pixels wide, as a wrong shape in the container makes it',
    seconds: 2,
    // 140:1, for FFmpeg takes no pixel that is wider than the picture is high
    inputs: inputs('240x160'),
    args: ['-vf', quarters, '-aspect', '210:1', '-c:v', 'libx264', '-preset', 'ultrafast', '-bsf:v', 'h264_metadata=sample_aspect_ratio=1/1', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'side-by-side.mkv',
    why: 'FFmpeg doubles the width of a 3D film that has a half for each eye, which a 3D screen wants as it is stored',
    seconds: 2,
    inputs: inputs('320x180'),
    args: [
      '-vf', quarters, '-aspect', '32:9', '-metadata:s:v', 'stereo_mode=left_right',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-bsf:v', 'h264_metadata=sample_aspect_ratio=1/1', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    ],
  },
  {
    name: 'phone.mp4',
    why: 'a phone stores an upright film on its side, and beside it how far to turn it: here 90 degrees counterclockwise',
    seconds: 2,
    inputs: ['-noautorotate', '-display_rotation', '90', ...inputs('320x180')],
    args: ['-vf', quarters, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'mirrored.mp4',
    why: 'FFmpeg reads half a turn from a display matrix that only mirrors, which would stand the picture on its head',
    seconds: 2,
    inputs: ['-noautorotate', '-display_hflip', ...inputs('240x180')],
    args: ['-vf', quarters, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'av1-opus.webm',
    why: 'av1 keeps profile, level, tier and bit depth in its configuration record',
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libsvtav1', '-preset', '12', '-crf', '50', '-pix_fmt', 'yuv420p', '-c:a', 'libopus'],
  },
  {
    name: 'h264-flac.mkv',
    why: 'flac goes into mp4 untouched, but only with strict experimental set',
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'flac'],
  },
  {
    name: 'early-sound.mkv',
    why: 'the sound lies 2 s before its picture, as FFmpeg writes it behind an encoder that keeps 12 s of pictures to itself',
    seconds: 20,
    inputs: ['-i', join(FIXTURE_DIR, 'h264-flac.mkv')],
    maps: ['-map', '0'],
    args: ['-c', 'copy', '-bsf:v', "noise=drop='lt(pts*tb,2)',setts=ts='TS-2/TB'", '-max_interleave_delta', '1'],
  },
  {
    name: 'held-pictures.mkv',
    why: 'an encoder that kept all of its pictures until the end: FFmpeg had written 10 s of sound by then, and the first 10 s of pictures follow',
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-x264-params', 'sync-lookahead=250:threads=2', '-c:a', 'flac'],
  },
  {
    name: 'slides.mkv',
    why: 'pictures 4 s apart, fewer than the encoder keeps to itself, so all of the sound lies before the first of them',
    seconds: 40,
    inputs: inputs(undefined, '1/4'),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-x264-params', 'rc-lookahead=60', '-c:a', 'aac', '-max_interleave_delta', '1'],
  },
  {
    name: 'slides.mp4',
    why: 'pictures 12 s apart, all of them in its index',
    seconds: 48,
    inputs: inputs(undefined, '1/12'),
    args: [...encode(1), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  ...['aac', 'ac3'].map((codec) => ({
    name: `empty-${codec}.mkv`,
    why: 'a clip of half a second whose sound track has nothing in it, so there is no index of it either, and no frame that says what an mp4 has to about AC-3',
    seconds: 0.5,
    // FFmpeg waits for sound until its source ends
    inputs: [...inputs().slice(0, -1), 'sine=duration=1'],
    args: [...encode(), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-filter:a', 'aselect=0', '-c:a', codec],
  })),
  {
    name: 'real.rm',
    why: 'a film of RealPlayer, whose sound is spread over its pictures and runs by another clock',
    seconds: 60,
    inputs: inputs('64x48', 10),
    args: [...encode(10), '-c:v', 'rv20', '-c:a', 'ac3'],
    spreadSound: true,
  },
  ...[
    ['recording.mp4', 'with enough noise around its middle to be larger than what is read of its end', 'frag_keyframe'],
    [
      'recording-middle.mp4', 'whose pictures are shown in another order than decoded only from 8 to 16 s, so neither its first fragments nor its last ones show it',
      'negative_cts_offsets', '-bf', '1', '-frag_duration', '1000000', '-force_key_frames', 'expr:if(between(t,8,15.99),eq(t,floor(t)),1)',
    ],
  ].map(([name, why, flags, ...more]) => ({
    name,
    why: `a recording in fragments of a second with no list of them, ${why}`,
    seconds: 24,
    inputs: inputs('192x144'),
    maps: ['-map', '[v]', '-map', '1:a'],
    args: [
      '-filter_complex', `[0:v]split[a][b];[a]noise=alls=60:allf=t[c];[b]crop=64:64,${colourByTime}[d];[c][d]overlay=64:40[v]`,
      '-g', '10', '-sc_threshold', '0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-bf', '2', '-b_strategy', '0', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-movflags', `delay_moov+default_base_moof+${flags}`, ...more,
    ],
  })),
  ...[
    ['recording-apart.mp4', 'whose picture and sound have fragments of their own', '+frag_keyframe+separate_moof'],
    ['recording-short.mp4', 'in fragments that begin between its keyframes', '', '-frag_duration', '300000'],
    ['recording-listed.mp4', 'with a list of its fragments', '+frag_keyframe+global_sidx'],
    ['recording-dash.mp4', 'with a list before each fragment', '+frag_keyframe+dash'],
    ['recording-early.mp4', 'whose pictures can be shown before they are decoded', '+frag_keyframe+negative_cts_offsets'],
    ['recording-damaged.mp4', 'in short fragments, of which the 41st does not say its size', '', '-frag_duration', '300000'],
    ['recording-quiet.mp4', 'which ends after 5 s', '+frag_keyframe', '-bsf:a', "noise=drop='gt(pts*tb,5)'"],
    ['recording-quiet-listed.mp4', 'which ends after 5 s, and a list of its fragments', '+frag_keyframe+global_sidx', '-bsf:a', "noise=drop='gt(pts*tb,5)'"],
  ].map(([name, why, flags, ...more]) => ({
    name,
    why: `the same with the sound first, ${why}`,
    seconds: 24,
    inputs: ['-i', join(FIXTURE_DIR, 'recording.mp4')],
    maps: ['-map', '0:a', '-map', '0:v'],
    args: ['-c', 'copy', '-movflags', `delay_moov+default_base_moof${flags}`, ...more],
    damaged: name === 'recording-damaged.mp4' && 41,
  })),
  {
    name: 'recording-long.mp4',
    why: 'the same in fragments of 4 s, each with its pictures first and its sound behind them, as recorders write it',
    seconds: 24,
    inputs: ['-i', join(FIXTURE_DIR, 'recording.mp4')],
    maps: ['-map', '0'],
    args: ['-c', 'copy', '-movflags', 'delay_moov+default_base_moof', '-frag_duration', '4000000'],
  },
  {
    name: 'recording-ahead.mp4',
    why: 'the same in fragments for each track, with the sound 3 s ahead of the pictures in the file',
    seconds: 27,
    inputs: ['-itsoffset', '3', '-i', join(FIXTURE_DIR, 'recording.mp4'), '-i', join(FIXTURE_DIR, 'recording.mp4')],
    maps: ['-map', '1:a', '-map', '0:v'],
    args: ['-c', 'copy', '-movflags', 'delay_moov+default_base_moof+separate_moof', '-frag_duration', '1000000'],
    startTogether: true,
  },
  {
    name: 'recording-still.mp4',
    why: 'the picture stands still from 8 to 14 s, and as in what Chrome records the fragments of that time name its track, with a time of 0 and no samples',
    seconds: 24,
    inputs: ['-i', join(FIXTURE_DIR, 'recording.mp4')],
    maps: ['-map', '0'],
    args: ['-c', 'copy', '-bsf:v', "noise=drop='between(pts*tb,7.95,13.95)'", '-movflags', 'delay_moov+default_base_moof', '-frag_duration', '1000000'],
    nameMissing: true,
  },
  {
    name: 'film.ogm',
    why: 'the old form of Ogg, for DivX and Xvid. It says of a picture when it is decoded, and not when it is shown',
    seconds: 1,
    inputs: ['-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10'],
    maps: ['-map', '0:v'],
    args: ['-c:v', 'mpeg4', '-bf', '2', '-f', 'm4v'],
    intoOgm: true,
  },
  {
    name: 'left-out.avi',
    why: 'a recorder was too slow for half a second of pictures before the keyframe at 1.9 s. An AVI has an empty packet for each',
    seconds: 6,
    inputs: inputs(),
    args: [
      '-filter:v', `${colourByTime},select='not(between(t,1.4,1.85))'`, '-fps_mode', 'vfr', '-force_key_frames', 'expr:gte(t,n_forced*1.9)',
      '-g', '100', '-sc_threshold', '1000000000', '-c:v', 'mpeg4', '-q:v', '4', '-c:a', 'ac3',
    ],
  },
  {
    name: 'early-sound.mp4',
    why: 'the same with 8 s in an mp4, whose tracks FFmpeg reads side by side, however far apart they lie in the file',
    seconds: 20,
    inputs: ['-i', join(FIXTURE_DIR, 'h264-aac.mkv')],
    maps: ['-map', '0'],
    args: ['-c', 'copy', '-bsf:v', "noise=drop='lt(pts*tb,8)',setts=ts='TS-8/TB'", '-max_interleave_delta', '1'],
  },
  {
    name: 'unseen-start.mp4',
    why: 'trimmed, so an edit list hides its first second of pictures, which lies beside the first second of sound, and the first picture is too large to stay in memory',
    seconds: 5,
    inputs: ['-i', join(FIXTURE_DIR, 'h264-unneeded.mkv')],
    maps: ['-map', '0'],
    args: ['-c', 'copy', '-bsf:v', "setts=ts='TS-1/TB'", '-max_interleave_delta', '1'],
  },
  {
    name: 'h264-vorbis.mkv',
    why: 'mp4 cannot carry vorbis at all, so it has to re-encode rather than be dropped',
    seconds: 20,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'libvorbis'],
  },
  {
    name: 'cover-art.mp4',
    why: 'a poster marked attached_pic is a video stream too, and picking it thumbnails one frame forever',
    seconds: 20,
    cover: true,
    inputs: inputs(),
    // written out rather than reusing encode(), because every option here has to name stream 0: an
    // unqualified -filter:v or -c:v would be applied to the still as well
    args: [
      '-filter:v:0', colourByTime,
      '-g', String(GOP), '-keyint_min', String(GOP), '-sc_threshold', '0',
      '-c:v:0', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    ],
  },
  {
    name: 'audio-first.mkv',
    why: 'input and output stream numbering only agree while video comes first, and the map has to be applied',
    seconds: 20,
    maps: ['-map', '1:a', '-map', '1:a', '-map', '0:v'],
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-pcm.mkv',
    why: 'raw pcm decodes packed, at 16 bit, with no channel layout: none of what the aac encoder takes',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le'],
  },
  {
    name: 'h264-wavpack.mkv',
    why: 'a wavpack frame is 22050 samples, where the old staging buffer held 8192 and never checked',
    seconds: 10,
    inputs: inputs('320x240', 10),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'wavpack'],
  },
  {
    name: 'two-video.mkv',
    why: 'a trailing preview track must not decide the file is unplayable, so the first usable one wins',
    seconds: 10,
    maps: ['-map', '0:v', '-map', '0:v', '-map', '1:a'],
    inputs: inputs(),
    args: [
      '-filter:v:0', colourByTime,
      '-g', String(GOP), '-keyint_min', String(GOP), '-sc_threshold', '0',
      '-c:v:0', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt:v:0', 'yuv420p',
      // mjpeg's formats are the full-range yuvj ones, and an unqualified -pix_fmt reaches BOTH video
      // outputs. Left as yuv420p the encoder refuses to open at all on a stricter ffmpeg than this
      // machine's ("Non full-range YUV is non-standard"), which fails fixture generation and takes
      // every test in the suite with it. Naming the format per stream is the fix; lowering
      // strict_std_compliance would only hide it.
      '-c:v:1', 'mjpeg', '-pix_fmt:v:1', 'yuvj420p', '-c:a', 'aac',
    ],
  },
  {
    name: 'two-editions.mkv',
    why: "FFmpeg joins every chapter edition, so a second edition's late chapters reached the player",
    seconds: 10,
    chapters: TWO_EDITIONS,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'two-editions-default-second.mkv',
    why: 'the edition flagged default is the one a player shows, wherever it sits',
    seconds: 10,
    chapters: TWO_EDITIONS,
    defaultEdition: 1,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'h264-aac-font.mkv',
    why: 'a small font is in the first block of a film, where nothing has to be read for it',
    seconds: 30,
    inputs: inputs(),
    attachments: [300_000],
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'many-fonts.mkv',
    why: 'the fonts of a film stand in front of its first picture and can be many MB, and it should not wait for them',
    seconds: 10,
    inputs: inputs(),
    attachments: Array(40).fill(100_000),
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'attached-later.mkv',
    why: 'mkvpropedit puts what a finished film gets behind its pictures, where only the list of its parts leads to',
    seconds: 10,
    inputs: inputs(),
    attachments: [300_000],
    attachedLater: true,
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'attached-cover.mkv',
    why: 'the cover of a film is attached to it like a font',
    seconds: 10,
    inputs: inputs(),
    attachments: [5_000],
    attachedType: 'image/png',
    args: [...encode(), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  },
  {
    name: 'theora-vorbis.ogv',
    why: 'a video codec no browser can play has to say so, not abort or produce an mp4 nothing accepts',
    seconds: 10,
    inputs: inputs(),
    args: [...encode(), '-c:v', 'libtheora', '-q:v', '5', '-pix_fmt', 'yuv420p', '-c:a', 'libvorbis'],
  },
  {
    name: 'song.m4a',
    why: 'FFmpeg takes the cover of a song for a picture',
    seconds: SONG_SECONDS,
    inputs: [...BEEPS, '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=1:d=1'],
    maps: ['-map', '0:a', '-map', '1:v'],
    args: ['-c:a', 'alac', '-c:v', 'png', '-disposition:v', 'attached_pic'],
  },
  ...[
    ['song.flac', 'FFmpeg refuses to go to the places before a last block that is shorter than the others', 'flac', '-frame_size', '4096'],
    ['song.mp3', 'the first 25 ms that a decoder of MP3 makes are not of the song', 'libmp3lame'],
    ['voice.mp3', 'a packet needs bits of up to four before it, 0.3 s', 'libmp3lame', '-ar', '8000', '-b:a', '8k'],
    ['song.wma', 'its decoder is two frames late', 'wmav2'],
    ['song.wv', 'WavPack has no index, and FFmpeg reads on to a place', 'wavpack'],
    ['song.tta', 'its frames last a second, and a jump can only go to the start of one', 'tta'],
    ['song.ac3', 'a stream of nothing but sound, whose length FFmpeg guesses', 'ac3'],
    ['song.aiff', 'raw samples, which FFmpeg finds by counting', 'pcm_s16be'],
    ['song.wav', 'ffmpeg writes a wrong byte rate for G.722, and FFmpeg finds a place in WAV by it', 'g722', '-ar', '16000'],
    ['song.mka', 'Opus begins 7 ms before 0 in Matroska, and a jump to 0 lost its first packet', 'libopus'],
    ['song.opus', 'its header says that it was made from 24 kHz, and Chrome refuses anything but 48 kHz there', 'libopus', '-ar', '24000'],
    ['song.thd', 'raw TrueHD does not say how long it is', 'truehd', '-strict', '-2'],
    ['radio.ts', 'the clock of a radio recording starts at 600 s', 'aac', '-output_ts_offset', '600'],
  ].map(([name, why, encoder, ...options]) => ({
    name, why, seconds: SONG_SECONDS, inputs: BEEPS, maps: ['-map', '0:a'], args: ['-c:a', encoder, ...options],
  })),
  {
    name: 'voice-message.mka',
    why: 'Opus without the header that mp4 needs, as an iPhone stores its voice messages in CAF, which ffmpeg cannot write',
    seconds: SONG_SECONDS,
    dropOpusHeader: true,
    inputs: BEEPS,
    maps: ['-map', '0:a'],
    args: ['-c:a', 'libopus'],
  },
  {
    name: 'song.shn',
    why: 'Shorten has no index, no times and no length, and FFmpeg refuses every jump in it',
    seconds: SONG_SECONDS,
    bytes: shortenSong,
  },
  {
    name: 'song.ra',
    why: 'FFmpeg refuses every jump in the RealAudio of 1995, and its header is noise to who starts at the first byte',
    seconds: SONG_SECONDS,
    // version 3, 24 bytes more, 60000 bytes a minute, no names, and the four letters of its codec
    prepend: [0x2e, 0x72, 0x61, 0xfd, 0, 3, 0, 24, 0, 0, 0, 0, 0, 0, 0, 0, 0xea, 0x60, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0x6c, 0x70, 0x63, 0x4a],
    inputs: BEEPS,
    maps: ['-map', '0:a'],
    // without its first beep, which this encoder spoils
    args: ['-af', "volume=0:enable='lt(t,1)'", '-c:a', 'real_144', '-ar', '8000', '-f', 'data'],
  },
  {
    name: 'silence.wav',
    why: 'packets without a time, which only the place of a jump can give them',
    seconds: 8,
    bytes: silentSiren,
  },
  {
    name: 'silence.ac3',
    why: 'one of the lower rates of AC-3, which old RealMedia films have and no mp4 can name',
    seconds: 8,
    bytes: silentAc3,
  },
  {
    name: 'silence.mpc',
    why: 'FFmpeg takes the second entry in the index of a Musepack 8 file for the second packet',
    seconds: 8,
    bytes: silentMusepack,
  },
]

/**
 * Over 4 GB, so byte offsets exceed 2^32. Opt in with LIBAV_LARGE_FIXTURE=1.
 *
 * Uncompressed rather than encoded, because the only thing this fixture has to be is BIG: the test reads
 * index positions and never decodes a frame, so it needs no timestamp colour coding. Trying to reach 4 GB
 * by raising an encoder's bitrate does not work, since a flat colour compresses to nothing whatever the
 * target says. Raw yuv420p at 1080p is 3.1 MB per frame, so this is bytes on disk at write speed.
 */
export const LARGE_FIXTURE = {
  name: 'raw-large.mkv',
  why: 'Index::pos was 32 bits, so every keyframe past 4 GB reported a wrapped position',
  seconds: 50,
  inputs: inputs('1920x1080', 30),
  args: ['-c:v', 'rawvideo', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
}

// Two Blu-ray PGS display sets: a 2x2 object with non-UTF-8 sentinel bytes
// (0x00, 0x80, 0xC0, 0xAF, 0xFE, 0xFF) followed 1.5 s later by a clear PCS.
const PGS_TRACK = (() => {
  const segment = (pts90k, type, payload) => {
    const header = Buffer.alloc(13)
    header.write('PG', 0, 'ascii')
    header.writeUInt32BE(pts90k, 2)
    header.writeUInt32BE(0, 6)
    header.writeUInt8(type, 10)
    header.writeUInt16BE(payload.length, 11)
    return Buffer.concat([header, payload])
  }
  const pcs1 = Buffer.from([
    0x01, 0x40, 0x00, 0xf0, 0x10, 0x00, 0x01, 0x80, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x64, 0x00, 0x78,
  ])
  const wds1 = Buffer.from([0x01, 0x00, 0x00, 0x64, 0x00, 0x78, 0x00, 0x02, 0x00, 0x02])
  const pds1 = Buffer.from([
    0x00, 0x00,
    0x00, 0x10, 0x80, 0x80, 0x00,
    0x01, 0xeb, 0xaf, 0xfe, 0xff,
  ])
  const rle = Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x01, 0x00, 0x00])
  const ods1 = Buffer.from([
    0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 4 + rle.length,
    0x00, 0x02, 0x00, 0x02, ...rle,
  ])
  const pcs2 = Buffer.from([0x01, 0x40, 0x00, 0xf0, 0x10, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00])
  return Buffer.concat([
    segment(90_000, 0x16, pcs1),
    segment(90_000, 0x17, wds1),
    segment(90_000, 0x14, pds1),
    segment(90_000, 0x15, ods1),
    segment(90_000, 0x80, Buffer.alloc(0)),
    segment(225_000, 0x16, pcs2),
    segment(225_000, 0x80, Buffer.alloc(0)),
  ])
})()

const SUBTITLE_TRACK = `1
00:00:01,000 --> 00:00:05,000
first line

2
00:00:06,000 --> 00:00:10,000
second line

3
00:00:11,000 --> 00:00:15,000
third line
`

/** what a fixture with `attachments` carries: no fonts, only bytes a test can compare */
export const attachment = (size, index) => Buffer.from(Uint8Array.from({ length: size }, (_, i) => i * 31 + (i >> 8) + index))

/** FFmpeg's matroska muxer writes one edition, so mkvmerge writes the chapters */
const chaptersXml = (editions, defaultEdition) => `<?xml version="1.0" encoding="UTF-8"?>
<Chapters>
${editions.map((chapters, edition) => ` <EditionEntry>
  <EditionUID>${edition + 1}</EditionUID>${edition === defaultEdition ? '<EditionFlagDefault>1</EditionFlagDefault>' : ''}
${chapters.map(([title, start], index) => `  <ChapterAtom><ChapterUID>${(edition + 1) * 10 + index + 1}</ChapterUID><ChapterTimeStart>${start}</ChapterTimeStart><ChapterDisplay><ChapterString>${title}</ChapterString></ChapterDisplay></ChapterAtom>`).join('\n')}
 </EditionEntry>`).join('\n')}
</Chapters>
`

const source = readFileSync(fileURLToPath(import.meta.url), 'utf8')
const helpers = source.slice(0, source.indexOf('export const FIXTURES')) + source.slice(source.indexOf('export const LARGE_FIXTURE'))

/** A film is made again once its entry, a film that it is made from, or anything outside the list has changed. */
const specHash = ({ why, ...fixture }) => {
  const entry = JSON.stringify(fixture, (_, value) => typeof value === 'function' ? String(value) : value)
  const parents = FIXTURES.filter(({ name }) => entry.includes(`/${name}"`))
  return createHash('sha256').update([helpers, entry, ...parents.map(specHash)].join()).digest('hex').slice(0, 16)
}

/** an element id keeps its length marker, a size drops it */
const vint = (bytes, at, keepMarker) => {
  const length = Math.clz32(bytes[at]) - 23
  let value = keepMarker ? bytes[at] : bytes[at] & (0xff >> length)
  for (let i = 1; i < length; i++) value = value * 256 + bytes[at + i]
  return { value, end: at + length }
}

const children = (bytes, start, end, id) => {
  const found = []
  for (let at = start; at < end;) {
    const element = vint(bytes, at, true)
    const size = vint(bytes, element.end)
    const next = Math.min(size.end + size.value, end)
    found.push({ id: element.value, data: size.end, end: next })
    at = next
  }
  return id === undefined ? found : found.filter(element => element.id === id)
}

const MATROSKA = { segment: 0x18538067, tracks: 0x1654ae6b, trackEntry: 0xae, codecId: 0x86, codecPrivate: 0x63a2, crc32: 0xbf, cluster: 0x1f43b675, simpleBlock: 0xa3 }

/**
 * FFmpeg 6.1.6 and 7.1.5 number 7.1 aac as channel configuration 7 and 9.0.2 numbers it 12 (measured 2026-11-06).
 * Both carry the same syntactic elements in the same order, so a 7 becomes 12 and the fixture is the same whichever
 * ffmpeg built it.
 */
const renumberAac71 = async (path) => {
  const bytes = await readFile(path)
  const [segment] = children(bytes, 0, bytes.length, MATROSKA.segment)
  const [tracks] = children(bytes, segment.data, segment.end, MATROSKA.tracks)
  for (const entry of children(bytes, tracks.data, tracks.end, MATROSKA.trackEntry)) {
    const [codec] = children(bytes, entry.data, entry.end, MATROSKA.codecId)
    const [config] = children(bytes, entry.data, entry.end, MATROSKA.codecPrivate)
    if (!config || !bytes.toString('latin1', codec.data, codec.end).startsWith('A_AAC')) continue
    // AudioSpecificConfig: object type in 5 bits (31 escapes to 6 more), frequency index in 4 (15 escapes to 24 more), channels in 4
    let bits = [...bytes.subarray(config.data, config.end)].map(byte => byte.toString(2).padStart(8, '0')).join('')
    let at = parseInt(bits.slice(0, 5), 2) === 31 ? 11 : 5
    at += parseInt(bits.slice(at, at + 4), 2) === 15 ? 28 : 4
    if (bits.slice(at, at + 4) !== '0111') continue
    bits = bits.slice(0, at) + '1100' + bits.slice(at + 4)
    for (let i = 0; config.data + i < config.end; i++) bytes[config.data + i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2)
    // a CRC-32 first in Tracks covers the rest of it
    const [crc] = children(bytes, tracks.data, tracks.end)
    if (crc.id === MATROSKA.crc32) bytes.writeUInt32LE(crc32(bytes.subarray(crc.end, tracks.end)), crc.data)
    await writeFile(path, bytes)
  }
}

/** Turns the length of a picture, which FFmpeg's muxer always writes, into padding of the same size. */
const dropFrameRate = async (path) => {
  const bytes = await readFile(path)
  bytes.set([0xec, 0x86, 0, 0, 0, 0, 0, 0], bytes.indexOf(Buffer.from([0x23, 0xe3, 0x83, 0x84])))
  await writeFile(path, bytes)
}

/** Turns what Matroska keeps for the decoder into padding of the same size. */
const dropOpusHeader = async (path) => {
  const bytes = await readFile(path)
  bytes.set([0xec, 0x94], bytes.indexOf('OpusHead') - 3)
  await writeFile(path, bytes)
}

/**
 * Moves the B-pictures that others need into temporal layer 1 and those others into layer 2. No picture of layer 1 needs
 * them, so they get the type of pictures no other one needs.
 */
const layerHevc = async (path) => {
  const bytes = await readFile(path)
  const [segment] = children(bytes, 0, bytes.length, MATROSKA.segment)
  const [tracks] = children(bytes, segment.data, segment.end, MATROSKA.tracks)
  const [video] = children(bytes, tracks.data, tracks.end, MATROSKA.trackEntry)
  const [config] = children(bytes, video.data, video.end, MATROSKA.codecPrivate)
  // three layers, nested, with 4 bytes for the length of a NAL unit
  bytes[config.data + 21] = 0b00_011_1_11
  for (const cluster of children(bytes, segment.data, segment.end, MATROSKA.cluster)) {
    for (const { data } of children(bytes, cluster.data, cluster.end, MATROSKA.simpleBlock)) {
      // the track, the time and the flags take 4 bytes, and the length of the only NAL unit 4 more
      const nal = data + 8
      const needed = bytes[nal] === 1 << 1
      const isB = bytes[data] === 0x81 && bytes[nal] <= 1 << 1 && bytes[nal + 2] >> 5 === 0b111
      if (isB) bytes.set([0, needed ? 2 : 3], nal)
    }
  }
  await writeFile(path, bytes)
}

/** Changes each block of a Matroska film, and leaves out what comes behind the last one, its list of keyframes, and the element that says where that is. */
const changeBlocks = async (path, changeBlock) => {
  const bytes = await readFile(path)
  const [segment] = children(bytes, 0, bytes.length, MATROSKA.segment)
  bytes[segment.data + 3] ^= 1
  const clusters = children(bytes, segment.data, segment.end, MATROSKA.cluster)
  for (const cluster of clusters)
    for (const { data } of children(bytes, cluster.data, cluster.end, MATROSKA.simpleBlock)) changeBlock(bytes, data)
  await writeFile(path, bytes.subarray(0, clusters.at(-1).end))
}

/** Leaves the time of every second picture out of its header, as a transport stream does that keeps both fields together. */
const timePairs = async (path) => {
  const bytes = await readFile(path)
  let fields = 0
  for (let at = 0; at < bytes.length; at += 188) {
    const header = at + 4 + (bytes[at + 3] & 0x20 ? bytes[at + 4] + 1 : 0)
    if (bytes[at + 1] & 0x40 && bytes.readUInt32BE(header) === 0x1e0 && fields++ % 2) bytes[header + 7] &= 0x3f
  }
  await writeFile(path, bytes)
}

/** Moves the sound of a transport stream 100 bytes on in its packets. The last 100 bytes come first. */
const shiftSound = async (path) => {
  const bytes = await readFile(path)
  const places = []
  for (let packet = 0; packet < bytes.length; packet += 188) {
    const [, high, low, flags, adaptation] = bytes.subarray(packet)
    // ffmpeg gives the second stream the PID 0x101
    if ((high & 0x1f) !== 1 || low !== 1) continue
    let at = packet + 4 + (flags & 0x20 ? 1 + adaptation : 0)
    // past the header of a PES packet
    if (high & 0x40) at += 9 + bytes[at + 8]
    while (at < packet + 188) places.push(at++)
  }
  const sound = places.map(at => bytes[at])
  places.forEach((at, i) => { bytes[at] = sound.at(i - 100) })
  await writeFile(path, bytes)
}

/** Gives every track of an mp4 an edit list with these parts, in seconds. FFmpeg writes the boxes for them behind all others. */
const cutParts = async (path, parts) => {
  const file = await readFile(path)
  const box = (kind, ...content) => {
    const body = Buffer.concat([Buffer.alloc(8), ...content])
    body.writeUInt32BE(body.length)
    body.write(kind, 4)
    return body
  }
  const inside = function* (bytes) {
    for (let at = 8; at < bytes.length; at += bytes.readUInt32BE(at))
      yield { kind: bytes.toString('latin1', at + 4, at + 8), bytes: Buffer.from(bytes.subarray(at, at + bytes.readUInt32BE(at))) }
  }
  const find = (bytes, kind) => [...inside(bytes)].find((one) => one.kind === kind)?.bytes
  const start = file.lastIndexOf('moov') - 4
  const moov = file.subarray(start)
  const scale = find(moov, 'mvhd').readUInt32BE(20)
  const seconds = parts.reduce((sum, [from, to]) => sum + to - from, 0)
  const track = (bytes) => {
    const trackScale = find(find(bytes, 'mdia'), 'mdhd').readUInt32BE(20)
    // what the list that is there leaves out in front, such as the encoder's delay
    const delay = find(bytes, 'edts')?.readInt32BE(28) ?? 0
    const list = Buffer.alloc(8 + 12 * parts.length)
    list.writeUInt32BE(parts.length, 4)
    parts.forEach(([from, to], i) => {
      list.writeUInt32BE((to - from) * scale, 8 + 12 * i)
      list.writeInt32BE(delay + from * trackScale, 12 + 12 * i)
      list.writeUInt32BE(1 << 16, 16 + 12 * i)
    })
    return box('trak', ...[...inside(bytes)].filter(({ kind }) => kind !== 'edts').flatMap(({ kind, bytes }) => {
      if (kind !== 'tkhd') return [bytes]
      bytes.writeUInt32BE(seconds * scale, 28)
      return [bytes, box('edts', box('elst', list))]
    }))
  }
  await writeFile(path, Buffer.concat([file.subarray(0, start), box('moov', ...[...inside(moov)].map(({ kind, bytes }) => {
    if (kind === 'mvhd') bytes.writeUInt32BE(seconds * scale, 24)
    return kind === 'trak' ? track(bytes) : bytes
  }))]))
}

/** Compresses the header of a QuickTime film, as QuickTime did for the web. ffmpeg writes it behind everything else. */
const packHeader = async (path) => {
  const file = await readFile(path)
  const start = file.lastIndexOf('moov') - 4
  const box = (kind, body) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + body.length)
    head.write(kind, 4)
    return Buffer.concat([head, body])
  }
  const length = Buffer.alloc(4)
  length.writeUInt32BE(file.length - start)
  const packed = box('cmvd', Buffer.concat([length, deflateSync(file.subarray(start))]))
  await writeFile(path, Buffer.concat([file.subarray(0, start), box('moov', box('cmov', Buffer.concat([box('dcom', Buffer.from('zlib')), packed])))]))
}

/**
 * Gives a RealMedia film the sound of RealPlayer, which ffmpeg cannot write: a beep every 0.9 s, in SIPR, whose frames have 19 bytes and last 18 ms. 12 packets
 * hold 72 of them in turns, so the first frame is only whole with all of the packets. Those lie beside as many seconds of pictures in the first half of the
 * film, and all in one place in the second. Their times say 0.5 % less than the sound lasts. The index knows only where the first of them lies, behind the
 * first picture. In front are two tracks for another speed of the connection, without a packet. And each picture is in one piece, not in slices as ffmpeg
 * writes them.
 */
const spreadSound = async (path, seconds) => {
  const file = await readFile(path)
  const chunks = []
  for (let at = 0; at < file.length; at += chunks.at(-1).length) chunks.push(file.subarray(at, at + file.readUInt32BE(at + 4)))
  const named = (name) => chunks.filter((chunk) => chunk.toString('latin1', 0, 4) === name)
  const tracks = named('MDPR'), [data] = named('DATA'), [about] = named('PROP')
  const others = tracks.map((track) => Buffer.from(track))
  tracks.forEach((track, i) => track.writeUInt16BE(2 + i, 10))
  const header = tracks[1].subarray(tracks[1].indexOf('.ra4') - 8)
  for (const [value, at] of [[1, 22], [0, 24], [19, 26], [12, 40], [6 * 19, 42], [8000, 48]]) header.writeUInt16BE(value, at)
  header.write('Int4', header.indexOf('Int0'))
  header.write('sipr', header.indexOf('dnet'))
  // a packet says its length, its track, its time and whether it is a keyframe, and zeros are the end
  const packet = (track, time, key, body) => {
    const head = Buffer.alloc(12)
    for (const [value, at] of [[12 + body.length, 2], [track, 4]]) head.writeUInt16BE(value, at)
    head.writeUInt32BE(time, 6)
    head[11] = key ? 2 : 0
    return Buffer.concat([head, body])
  }
  const pictures = []
  for (let at = 18, length; (length = data.readUInt16BE(at + 2)); at += length) {
    if (!data.readUInt16BE(at + 4)) pictures.push(packet(2, data.readUInt32BE(at + 6), data[at + 11], Buffer.concat([Buffer.from([0x40, 1]), data.subarray(at + 19, at + length)])))
  }
  const silence = Buffer.alloc(19), beep = Buffer.from('5cde0d8c3a08d5c11a676d097934c1fbedc169', 'hex')
  const sound = Array.from({ length: Math.floor(seconds / 1.296) * 12 }, (_, i) => {
    const first = Math.floor(i / 12) * 72 + i % 12
    return packet(3, (i < seconds * 4.6 ? i : i - i % 12) * 108 / 1.005, i % 12 === 0, Buffer.concat([0, 1, 2, 3, 4, 5].map((part) => (first + part * 12) % 50 < 8 ? beep : silence)))
  })
  const front = [...chunks.filter((chunk) => chunk !== data && !tracks.includes(chunk)), ...others, ...tracks]
  const start = Buffer.concat(front).length
  const index = Buffer.alloc(34)
  index.write('INDX')
  for (const [value, at] of [[34, 4], [1, 10], [start + 34 + 18 + pictures[0].length, 26]]) index.writeUInt32BE(value, at)
  index[15] = 3
  about.writeUInt32BE(start, 38)
  about.writeUInt32BE(start + 34, 42)
  const all = [...pictures, ...sound].sort((a, b) => a.readUInt32BE(6) - b.readUInt32BE(6))
  await writeFile(path, Buffer.concat([...front, index, data.subarray(0, 18), ...all]))
}

/**
 * MPEG-4 of 64x48 at 10 fps in an OGM, which ffmpeg cannot write. Five pictures share a page, which names the time of the last one, and
 * every fourth lasts for two.
 */
const intoOgm = async (path) => {
  const pages = []
  const addPage = (time, packets) => {
    const sizes = packets.flatMap(({ length }) => [...Array(Math.floor(length / 255)).fill(255), length % 255])
    const page = Buffer.concat([Buffer.alloc(27), Buffer.from(sizes), ...packets])
    page.write('OggS')
    page[5] = pages.length ? 0 : 2
    page[26] = sizes.length
    page.writeUInt32LE(time, 6)
    page.writeUInt32LE(pages.length, 18)
    let checksum = 0
    for (const byte of page) {
      checksum ^= byte << 24
      for (let bit = 0; bit < 8; bit++) checksum = checksum << 1 ^ (checksum < 0 ? 0x04c11db7 : 0)
    }
    page.writeInt32LE(checksum, 22)
    pages.push(page)
  }
  const header = Buffer.alloc(53)
  header.write('\x01video\0\0\0XVID')
  for (const [value, at] of [[1_000_000, 17], [1, 25], [64, 45], [48, 49]]) header.writeUInt32LE(value, at)
  addPage(0, [header])
  // from the headers before a picture, if there are any, to its end
  const packets = (await readFile(path, 'latin1')).match(/(\0\0\x01[^\xb6][^]*?)?\0\0\x01\xb6[^]*?(?=\0\0\x01|$)/g).map((picture, i) => {
    const key = picture.charCodeAt(picture.indexOf('\x01\xb6') + 2) >> 6 ? 0 : 8
    return Buffer.concat([Buffer.from(i % 4 === 3 ? [0x40 | key, 2] : [key]), Buffer.from(picture, 'latin1')])
  })
  for (let last = 4; last < packets.length; last += 5) addPage(last + Math.floor(last / 4), packets.slice(last - 4, last + 1))
  await writeFile(path, Buffer.concat(pages))
}

/** An mp4 without the time that its edit list holds a track back by. */
const startTogether = async (path) => {
  const file = await readFile(path)
  // each part of the list has a length and a place in the track, -1 for none
  for (let at = 0; (at = file.indexOf('elst', at + 1)) > 0;) if (file.readInt32BE(at + 16) === -1) file.writeUInt32BE(0, at + 12)
  await writeFile(path, file)
}

/** An mp4 whose n-th fragment says 5 bytes for its size. */
const damageFragment = async (path, n) => {
  const file = await readFile(path)
  let at = 0
  while (n--) at = file.indexOf('moof', at + 1)
  file.writeUInt32BE(5, at - 4)
  await writeFile(path, file)
}

/** An mp4 in fragments that all name its first track, those without samples of it with a time of 0. */
const nameMissing = async (path) => {
  const file = await readFile(path), parts = []
  const box = (type, ...words) => {
    const bytes = Buffer.alloc(8 + 4 * words.length)
    bytes.write(type, 4)
    for (const [i, word] of [bytes.length, , ...words].entries()) if (i !== 1) bytes.writeUInt32BE(word, 4 * i)
    return bytes
  }
  const track = Buffer.concat([box('traf'), box('tfhd', 0x020000, 1), box('tfdt', 0, 0), box('trun', 1, 0, 0)])
  track.writeUInt32BE(track.length)
  let from = 0
  for (let at = 0; (at = file.indexOf('moof', at + 1)) > 0;) {
    const start = at - 4, end = start + file.readUInt32BE(start), moof = Buffer.from(file.subarray(start, end))
    if (moof.indexOf('traf') !== moof.lastIndexOf('traf')) continue
    const run = moof.indexOf('trun')
    moof.writeUInt32BE(moof.length + track.length)
    // its samples lie that much further on
    moof.writeInt32BE(moof.readInt32BE(run + 12) + track.length, run + 12)
    // the first track comes first, behind the 24 bytes of the head
    parts.push(file.subarray(from, start), moof.subarray(0, 24), track, moof.subarray(24))
    from = end
  }
  await writeFile(path, Buffer.concat([...parts, file.subarray(from)]))
}

const build = async (fixture) => {
  const target = join(FIXTURE_DIR, fixture.name)
  if (fixture.bytes) {
    await writeFile(target, fixture.bytes(fixture.seconds))
    return { ...fixture, path: target, cached: false }
  }
  const stampPath = `${target}.spec`
  const hash = specHash(fixture)

  const cached = await readFile(stampPath, 'utf8').catch(() => null)
  if (cached === hash && await stat(target).then(s => s.size > 0, () => false)) return { ...fixture, path: target, cached: true }

  const args = ['-hide_banner', '-loglevel', 'error', '-y', ...fixture.inputs]
  const maps = fixture.maps ? [...fixture.maps] : ['-map', '0:v', '-map', '1:a']
  const extra = []

  if (fixture.stream) {
    const streamPath = `${target}.stream`
    await writeFile(streamPath, fixture.stream(fixture.seconds))
    args.push('-i', streamPath)
  }

  let nextInput = fixture.stream ? 3 : 2
  if (fixture.pgs) {
    const pgsPath = `${target}.sup`
    await writeFile(pgsPath, PGS_TRACK)
    args.push('-itsoffset', '1', '-f', 'sup', '-i', pgsPath)
    extra.push(
      '-c:s:0', 'copy',
      '-metadata:s:s:0', 'language=eng',
      '-metadata:s:s:0', 'title=Blu-ray',
      '-disposition:s:0', 'default',
    )
    maps.push('-map', `${nextInput++}:s`)
  }

  if (fixture.subtitles) {
    const subPath = join(FIXTURE_DIR, `${fixture.name}.srt`)
    await writeFile(subPath, SUBTITLE_TRACK)
    args.push('-i', subPath)
    if (fixture.pgs) {
      extra.push(
        '-c:s:1', fixture.subtitles === true ? 'ass' : fixture.subtitles,
        '-metadata:s:s:1', 'language=jpn',
        '-metadata:s:s:1', 'title=Signs',
        '-disposition:s:1', '0',
      )
    } else {
      extra.push('-c:s', fixture.subtitles === true ? 'ass' : fixture.subtitles)
    }
    maps.push('-map', `${nextInput++}:s`)
  }

  if (fixture.cover) {
    const coverPath = join(FIXTURE_DIR, `${fixture.name}.cover.png`)
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', coverPath])
    args.push('-i', coverPath)
    extra.push('-c:v:1', 'png', '-disposition:v:1', 'attached_pic')
    maps.push('-map', '2:v')
  }

  const later = []
  for (const [i, size] of (fixture.attachments ?? []).entries()) {
    const fontPath = `${target}.font${i}`
    await writeFile(fontPath, attachment(size, i))
    const type = fixture.attachedType ?? 'font/ttf'
    if (fixture.attachedLater) later.push('--attachment-name', `font${i}.ttf`, '--attachment-mime-type', type, '--add-attachment', fontPath)
    else extra.push('-attach', fontPath, `-metadata:s:t:${i}`, `mimetype=${type}`, `-metadata:s:t:${i}`, `filename=font${i}.ttf`)
  }

  args.push(...fixture.args, ...extra, '-t', String(fixture.seconds), ...maps)
  if (fixture.strict) args.push('-strict', '-2')
  const plainPath = `${target}.plain.mkv`
  args.push(fixture.chapters ? plainPath : target)

  await run('ffmpeg', args, { maxBuffer: 64 * 1024 * 1024 })
  for (const [i, options] of (fixture.then ?? []).entries()) {
    const partPath = `${target}.then.ts`
    await run('ffmpeg', [...args.slice(0, -1), ...options, '-output_ts_offset', String((i + 1) * fixture.seconds), partPath])
    await appendFile(target, await readFile(partPath))
  }
  if (fixture.chapters) {
    const chaptersPath = `${target}.chapters.xml`
    await writeFile(chaptersPath, chaptersXml(fixture.chapters, fixture.defaultEdition))
    await run('mkvmerge', ['--quiet', '--output', target, '--chapters', chaptersPath, plainPath])
  }
  if (later.length) await run('mkvpropedit', ['--quiet', target, ...later])
  if (fixture.renumberAac71) await renumberAac71(target)
  if (fixture.dropFrameRate) await dropFrameRate(target)
  if (fixture.dropOpusHeader) await dropOpusHeader(target)
  if (fixture.layerHevc) await layerHevc(target)
  if (fixture.changeBlock) await changeBlocks(target, fixture.changeBlock)
  if (fixture.timePairs) await timePairs(target)
  if (fixture.shiftSound) await shiftSound(target)
  if (fixture.cuts) await cutParts(target, fixture.cuts)
  if (fixture.packHeader) await packHeader(target)
  if (fixture.spreadSound) await spreadSound(target, fixture.seconds)
  if (fixture.startTogether) await startTogether(target)
  if (fixture.damaged) await damageFragment(target, fixture.damaged)
  if (fixture.nameMissing) await nameMissing(target)
  if (fixture.intoOgm) await intoOgm(target)
  if (fixture.prepend) await writeFile(target, Buffer.concat([Buffer.from(fixture.prepend), await readFile(target)]))
  await writeFile(stampPath, hash)
  return { ...fixture, path: target, cached: false }
}

export const LARGE = process.env.LIBAV_LARGE_FIXTURE === '1'

const ensureFixtures = async () => {
  await mkdir(FIXTURE_DIR, { recursive: true })
  const wanted = [...FIXTURES, ...(LARGE ? [LARGE_FIXTURE] : [])]
  const built = []
  for (const fixture of wanted) {
    const result = await build(fixture)
    built.push(result)
  }
  return built
}

/** Playwright's global setup: one process makes the films, before the workers open them */
export default async () => { await ensureFixtures() }

/**
 * Whatever the owner dropped in fixtures/local. Real world files never enter git, so this tier is empty in
 * CI and rich on a machine that has actual releases sitting in it.
 */
export const localFixtures = async () => {
  const dir = join(FIXTURE_DIR, 'local')
  const names = await readdir(dir).catch(() => [])
  return names
    .filter(name => /\.(mkv|mp4|m4v|webm|mov|avi|ts|m2ts|flv|3gp|mpg|ogv|wmv)$/i.test(name))
    // A local symlink can point to media on a different host. Keep errors other than missing files visible.
    .filter(name => statSync(join(dir, name), { throwIfNoEntry: false })?.isFile())
    // the subdirectory belongs in the name: it is what the test server resolves against the fixture root,
    // and without it every local file 404s. Nothing noticed, because an empty directory skips the test.
    .map(name => ({ name: `local/${name}`, path: join(dir, name), local: true }))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const built = await ensureFixtures()
  for (const fixture of built) {
    const { size } = await stat(fixture.path)
    console.log(`${fixture.cached ? 'cached ' : 'built  '} ${fixture.name.padEnd(22)} ${(size / 1e6).toFixed(1)} MB   ${fixture.why}`)
  }
  const local = await localFixtures()
  console.log(local.length ? `\n${local.length} local fixture(s) in fixtures/local` : '\nno local fixtures (drop real files in fixtures/local to widen coverage)')
}
