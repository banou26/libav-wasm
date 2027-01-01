// Every test here exists because a real bug got through without it. The fixtures are synthesized, so the
// suite needs no committed media and no one else's content; see scripts/fixtures.mjs.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { attachment, FIXTURE_DIR, LARGE, localFixtures, secondFromRed } from '../scripts/fixtures.mjs'
import { expect, test } from './test.mjs'

/** the `no-jspi` project runs the tests tagged `@both` a second time, against the Asyncify build; see the config */
const withoutJSPI = () => test.info().project.name === 'no-jspi'

const open = async (page) => {
  await page.goto(withoutJSPI() ? '/?nojspi=1' : '/')
  await page.waitForFunction(() => window.harnessReady === true, null, { timeout: 60_000 })
}

/** the fixture's centre pixel encodes the second it came from, so a thumbnail can be checked, not just counted */
const expectFrameAt = (shot, requested, gopSeconds = 2) => {
  expect(shot.error, `readKeyframe(${requested}) failed: ${shot.error}`).toBeUndefined()
  const decoded = secondFromRed(shot.r)
  expect(decoded, `keyframe for t=${requested} decoded as second ${decoded}`).toBeGreaterThanOrEqual(requested - gopSeconds - 1)
  expect(decoded, `keyframe for t=${requested} decoded as second ${decoded}`).toBeLessThanOrEqual(requested + 1)
}

test.describe('remuxing', () => {
  /*
   * Fragments are cut on LENGTH while a seek is being served, and on keyframes the rest of the time.
   *
   * Before this a fragment WAS a GOP, so a seek could hand nothing back until a whole GOP had been
   * muxed. On a file with ten second keyframes that is ten seconds of muxing for a seek that wanted a
   * fraction of it.
   *
   * The two halves have to be asserted TOGETHER. On the fixtures every fragment used to be 2.00s, so
   * "early fragments are short" alone is what separates the two builds, and "late fragments are whole
   * GOPs again" alone passes on either. Cutting everywhere would cost ordinary playback 14% in round
   * trips for a saving only a seek collects, which is what the second half guards.
   */
  test('a seek is served in short fragments, and playback goes back to whole GOPs', async ({ page }) => {
    await open(page)
    const result = await page.evaluate(() =>
      window.harness.seek('h264-aac.mkv', [20], { reads: 24 }))
    const step = result.steps[0]
    const all = [step, ...step.after]
    expect(all.length, 'not enough fragments to judge').toBeGreaterThan(14)

    const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length
    const early = mean(all.slice(0, 6).map((f) => f.duration))
    const late = mean(all.slice(-6).map((f) => f.duration))

    // the fixtures are encoded with a 2s GOP, so anything near 2 means fragments are still whole GOPs
    expect(early, `fragments right after a seek averaged ${early.toFixed(2)}s, the GOP is 2s`).toBeLessThan(1.4)
    expect(late, `fragments stayed short outside the window, at ${late.toFixed(2)}s`).toBeGreaterThan(1.8)

    // pts advances across every fragment, which is what cutting inside a GOP is most likely to break
    for (let i = 1; i < all.length; i++) {
      expect(all[i].pts, `fragment ${i} did not advance`).toBeGreaterThan(all[i - 1].pts)
    }
  })

  // the first picture of a film waits for its first fragment, as the one a seek lands on does
  test('a film starts in short fragments, and playback goes back to whole GOPs', async ({ page }) => {
    await open(page)
    const { videoFragments } = await page.evaluate(() => window.harness.timeline('h264-aac.mkv', { reads: 24 }))
    const starts = videoFragments.map((times) => Math.min(...times))
    const lengths = starts.slice(1).map((start, i) => start - starts[i])
    const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length
    expect(lengths.length, 'not enough fragments to judge').toBeGreaterThan(14)
    expect(starts[0]).toBeCloseTo(0, 2)
    expect(lengths[0], `the first fragment covers ${lengths[0].toFixed(2)}s, the GOP is 2s`).toBeLessThan(1.4)
    expect(mean(lengths.slice(0, 6))).toBeLessThan(1.4)
    expect(mean(lengths.slice(-6)), 'fragments stayed short outside the window').toBeGreaterThan(1.8)
  })

  // on a line not much faster than the film, a fragment of ten seconds comes after what was loaded has run out
  test('a film with few keyframes comes in fragments of at most three seconds', async ({ page }) => {
    await open(page)
    // keyframes at 0 and 10.01s, 20s long
    const { videoFragments } = await page.evaluate(() => window.harness.timeline('h264-bframes-aac.mkv', { reads: 30 }))
    const lengths = videoFragments.map((times) => Math.max(...times) - Math.min(...times))
    expect(Math.max(...videoFragments.flat()), 'the film was not read to its end').toBeGreaterThan(19.5)
    expect(Math.max(...lengths)).toBeLessThan(3.3)
    expect(Math.max(...lengths), 'every fragment is as short as those at the start').toBeGreaterThan(2.5)
  })

  // both store a 2.4:1 film in 200x160 pixels
  for (const [name, where] of [['container-shape.webm', 'the container'], ['stream-shape.mkv', 'the stream']]) {
    test(`a film keeps its shape when only ${where} says that its pixels are not square`, async ({ page }) => {
      await open(page)
      expect(await page.evaluate((n) => window.harness.shown(n), name))
        .toMatchObject({ width: 384, height: 160, quarters: 'red lime blue yellow' })
    })
  }

  for (const [name, width, height, what] of [
    ['absurd-shape.mkv', 240, 160, 'a shape that no film has is left out'],
    ['side-by-side.mkv', 320, 180, 'a 3D film with a half for each eye stays as wide as it is stored'],
  ]) {
    test(what, async ({ page }) => {
      await open(page)
      expect(await page.evaluate((n) => window.harness.shown(n), name)).toMatchObject({ width, height, quarters: 'red lime blue yellow' })
    })
  }

  test('a film stored on its side plays upright, and says how far to turn it', async ({ page }) => {
    await open(page)
    expect(await page.evaluate(() => window.harness.shown('phone.mp4')))
      .toMatchObject({ width: 180, height: 320, quarters: 'lime blue yellow red' })
    const turns = await page.evaluate(() => Promise.all(
      ['phone.mp4', 'mirrored.mp4', 'h264-aac.mkv'].map(async (name) => (await window.harness.probe(name)).videoInfo.rotation),
    ))
    expect(turns).toEqual([270, 0, 0])
  })

  test('a small film without colour tags has the colours that players give it', async ({ page }) => {
    await open(page)
    const { centre } = await page.evaluate(() => window.harness.shown('h264-untagged.mkv'))
    expect(Math.max(...[200, 40, 40].map((value, i) => Math.abs(centre[i] - value))), `it is ${centre}`).toBeLessThanOrEqual(5)
  })

  // ac3 made avformat_write_header fail, and with no exception support that killed the whole module
  test('ac3 audio transcodes instead of aborting the module', { tag: '@both' }, async ({ page }) => {
    await open(page)
    const result = await page.evaluate(() => window.harness.remux('h264-ac3.mkv'))
    expect(result.audioMimeType).toBe('mp4a.40.2')
    expect(result.segments[0].bytes).toBeGreaterThan(0)
  })

  // truehd hits the same "cannot write moov before packets" refusal as ac3, and this ffmpeg build turns
  // out to carry a decoder for it, so it transcodes too. What matters is that it never aborts the module.
  test('truehd transcodes rather than aborting the module', async ({ page }) => {
    await open(page)
    const result = await page.evaluate(() => window.harness.remux('h264-truehd.mkv'))
    expect(result.videoMimeType).toMatch(/^avc1\./)
    expect(result.audioMimeType).toBe('mp4a.40.2')
    expect(result.segments[0].bytes).toBeGreaterThan(0)
  })

  // HOR-477: media-player reads ASS only, and a SubRip track has no header and plain text lines, so every
  // one of a release's 40 SubRip tracks was dropped. The ASS track beside it is the control: both must read alike.
  test('a SubRip track comes back as an ASS header and ASS event lines, like an ASS track', async ({ page }) => {
    await open(page)
    for (const name of ['h264-aac-srt.mkv', 'h264-aac-subs.mkv']) {
      const result = await page.evaluate((fixture) => window.harness.subtitles(fixture), name)
      expect(result.headers, name).toHaveLength(1)
      expect(result.headers[0].content, name).toMatch(/\[Events\]\r?\nFormat: Layer, Start, End, Style/)
      const lines = result.dialogues.map(({ content }) => content)
      expect(lines, name).toContainEqual(expect.stringMatching(/^\d+,0,Default,,0,0,0,,first line$/))
      expect(lines, name).toContainEqual(expect.stringMatching(/^\d+,0,Default,,0,0,0,,second line$/))
    }
  })

  // matroska counts milliseconds, the player's unit, so it hides an unconverted time; ffmpeg's mov_text counts 1/1000000
  test('subtitle cues are timed in milliseconds, whatever time base the track counts in', async ({ page }) => {
    await open(page)
    for (const [name, codec] of [['h264-aac-movtext.mp4', 'mov_text'], ['h264-aac-srt.mkv', 'subrip'], ['h264-aac-subs.mkv', 'ass']]) {
      const { headers, dialogues } = await page.evaluate((fixture) => window.harness.subtitles(fixture), name)
      expect(headers[0].codec, name).toBe(codec)
      expect(headers[0].hasBytes, name).toBe(false)
      expect(dialogues.every((d) => d.codec === codec && !d.hasBytes), name).toBe(true)
      expect(dialogues.map(({ content, start, end }) => [content.split(',').at(-1), start, end]), name).toEqual([
        ['first line', 1000, 5000],
        ['second line', 6000, 10000],
        ['third line', 11000, 15000],
      ])
    }
  })

  test('non-text PGS subtitle packets keep raw binary bytes and codec name', { tag: '@both' }, async ({ page }) => {
    const file = join(FIXTURE_DIR, 'h264-aac-pgs.mkv')
    const run = promisify(execFile)
    const { stdout: meta } = await run('ffprobe', [
      '-v', 'error', '-select_streams', 's:0', '-show_entries', 'packet=size,pts_time', '-of', 'json', file,
    ])
    const { stdout: raw } = await run('ffmpeg', [
      '-v', 'error', '-i', file, '-map', '0:s:0', '-c', 'copy', '-f', 'data', '-',
    ], { encoding: 'buffer' })
    const packets = JSON.parse(meta).packets
    expect(packets).toHaveLength(2)
    let offset = 0
    const expectedPackets = packets.map((packet) => {
      const size = Number(packet.size)
      const bytes = [...raw.subarray(offset, offset + size)]
      offset += size
      return { bytes, ptsMs: Math.round(Number(packet.pts_time) * 1000) }
    })
    expect(offset).toBe(raw.length)
    for (const byte of [0x00, 0x80, 0xc0, 0xaf, 0xfe, 0xff]) {
      expect(expectedPackets[0].bytes).toContain(byte)
    }

    const moved = []
    page.on('console', (msg) => {
      if (msg.text().startsWith('sub-moved ')) moved.push(msg.text())
    })
    await open(page)
    const result = await page.evaluate(() => window.harness.binarySubtitles('h264-aac-pgs.mkv', 2, 0, 3))

    const pgsHeader = result.headers.find((h) => h.codec === 'hdmv_pgs_subtitle')
    const assHeader = result.headers.find((h) => h.codec === 'ass')
    expect(pgsHeader).toMatchObject({
      codec: 'hdmv_pgs_subtitle',
      content: '',
      hasBytes: false,
      language: 'eng',
      title: 'Blu-ray',
      flags: { default: true },
    })
    expect(assHeader).toMatchObject({
      codec: 'ass',
      hasBytes: false,
      language: 'jpn',
      title: 'Signs',
    })
    expect(assHeader.content).toMatch(/\[Events\]\r?\nFormat: Layer, Start, End, Style/)

    const pgsDialogues = result.dialogues.filter((d) => d.streamIndex === pgsHeader.streamIndex)
    const assDialogues = result.dialogues.filter((d) => d.streamIndex === assHeader.streamIndex)
    expect(pgsDialogues).toHaveLength(2)
    for (const [i, expected] of expectedPackets.entries()) {
      expect(pgsDialogues[i]).toMatchObject({
        codec: 'hdmv_pgs_subtitle',
        content: '',
        hasBytes: true,
        isUint8Array: true,
        bytes: expected.bytes,
        start: expected.ptsMs,
        end: expected.ptsMs,
      })
    }
    expect(assDialogues.length).toBeGreaterThan(0)
    expect(assDialogues[0]).toMatchObject({ codec: 'ass', hasBytes: false })
    expect(assDialogues[0].content).toContain('first line')

    const soughtPgs = result.sought.filter((d) => d.streamIndex === pgsHeader.streamIndex)
    expect(soughtPgs).toHaveLength(1)
    expect(soughtPgs[0]).toMatchObject({
      codec: 'hdmv_pgs_subtitle',
      content: '',
      hasBytes: true,
      isUint8Array: true,
      bytes: expectedPackets[1].bytes,
      start: expectedPackets[1].ptsMs,
      end: expectedPackets[1].ptsMs,
    })

    const linePgs = result.lines.filter((d) => d.streamIndex === pgsHeader.streamIndex)
    expect(linePgs.map((d) => d.bytes)).toEqual(expectedPackets.map((p) => p.bytes))
    expect(linePgs.every((d) => d.codec === 'hdmv_pgs_subtitle' && d.hasBytes && d.isUint8Array)).toBe(true)

    expect(moved.flatMap((entry) => entry.slice('sub-moved '.length).split(','))).toEqual(
      expectedPackets.map((packet) => String(packet.bytes.length)),
    )
  })

  test('the marks of the tracks come along, and the sound that is marked as the default plays', async ({ page }) => {
    await open(page)
    expect(await page.evaluate(() => window.harness.tracks('marked-tracks.mkv'))).toEqual({
      sounds: [['commentary'], ['default', 'original']],
      lines: [['forced'], ['default', 'hearingImpaired']],
      plays: 1,
    })
    // a transport stream has no such marks
    expect(await page.evaluate(() => window.harness.tracks('h264-aac.ts'))).toEqual({ sounds: [[]], lines: [], plays: 0 })
  })

  test('the line that began before the keyframe of a jump can be read, and the pictures go on after that', async ({ page }) => {
    await open(page)
    const { after, before, red } = await page.evaluate(() => window.harness.linesAround('marked-tracks.mkv', 9, 0, 8))
    expect(after).toEqual([])
    expect(before).toEqual([
      [3, 'first line', 1000, 5000], [4, 'first line', 1000, 5000],
      [3, 'second line', 6000, 10000], [4, 'second line', 6000, 10000],
    ])
    expect(secondFromRed(red)).toBe(8)
  })

  /**
   * Audio is transcoded only because a browser will not take the codec, so the browser is asked.
   *
   * That answer is not fixed: the same Chrome takes ec-3 on Windows and refuses it on Linux, and the old
   * hardcoded list therefore re-encoded for everyone to satisfy the strictest one. On the file this came
   * from, encoding aac was 80% of a seek, so passing the stream through instead took seek-to-playable from
   * 115 ms to 11 ms, bit exact, where the browser can decode it.
   *
   * Both halves matter. Without the default half, a build that passed EVERYTHING through would pass, and
   * that ships silent audio to every browser without an ac3 decoder.
   */
  test('audio is passed through when the browser can decode it, and re-encoded when it cannot', async ({ page }) => {
    await open(page)

    // the default list is what a browser with no ac3 decoder reports, so this must still re-encode
    const reEncoded = await page.evaluate(() => window.harness.remux('h264-eac3.mkv'))
    expect(reEncoded.audioMimeType).toMatch(/^mp4a\./)

    const passedThrough = await page.evaluate(() =>
      window.harness.remux('h264-eac3.mkv', { audioCodecs: ['aac', 'opus', 'flac', 'ac3', 'eac3'] }))
    expect(passedThrough.audioMimeType).toBe('ec-3')

    /*
     * eac3 cannot have its sample entry written before a packet is parsed, so it needs `delay_moov`, and
     * a delayed moov is why `init` has to produce one itself. Without that this returns zero bytes and no
     * player can start, which no mime type assertion would catch.
     */
    expect(passedThrough.initBoxes, 'init did not return an init segment').toContain('moov')
    expect(passedThrough.initBytes).toBeGreaterThan(0)
    expect(passedThrough.segments[0].bytes).toBeGreaterThan(0)
    for (let i = 1; i < passedThrough.segments.length; i++) {
      expect(passedThrough.segments[i].pts).toBeGreaterThan(passedThrough.segments[i - 1].pts)
    }
  })

  test('a lost read while writing a delayed header rejects init', { tag: '@both' }, async ({ page }) => {
    await open(page)
    const results = await page.evaluate(async () => {
      const name = 'h264-ac3.mkv'
      const file = await (await fetch('/media?name=' + name)).arrayBuffer()
      const attempt = async (failAt) => {
        let reads = 0
        const film = await window.harness.software(name, {
          video: 'passthrough', audioCodecs: ['ac3'], bufferSize: 4096,
          read: async (offset, size) => {
            if (++reads === failAt) throw new Error('lost')
            return file.slice(offset, offset + size)
          },
        })
        try {
          const { data } = await film.init()
          return { reads, boxes: window.harness.topBoxes(data) }
        } catch (error) {
          return { reads, error: error.message }
        } finally { await film.destroy() }
      }
      const ok = await attempt()
      return [ok, await attempt(ok.reads)]
    })
    expect(results[0].boxes).toContain('moov')
    expect(results[1].error).toBe('Cancelled')
  })

  // the header takes a flush for itself, and the first piece came out with the second one, under its time
  test('the first piece of a film with a delayed header is as short as the others, and says where it begins', async ({ page }) => {
    await open(page)
    const options = { audioCodecs: ['aac', 'ac3'] }
    const { steps } = await page.evaluate((options) => window.harness.seek('h264-ac3.mkv', [5.5, 0], options), options)
    expect(steps.map(({ pts }) => pts)).toEqual([4, 0].map((pts) => expect.closeTo(pts, 2)))
    for (const target of [undefined, 5.5]) {
      const { video } = await page.evaluate((options) => window.harness.timeline('h264-ac3.mkv', { ...options, reads: 0 }), { ...options, target })
      expect(video.at(-1) - video[0], `after a jump to ${target}`).toBeLessThan(1.2)
    }
  })

  // Safari accepts ac-3 and ec-3 passthrough, which requires delay_moov. On seek(), write_header() had not
  // written its ftyp+moov yet when write_vector.clear() ran, so every seek prepended a second init segment
  // before moof+mdat. Mid-stream init segments re-initialize Safari's CoreMedia audio renderer.
  test('seeking with delayed moov handles headers larger than bufferSize', async ({ page }) => {
    await open(page)
    for (const [fixture, codecs] of [
      ['h264-ac3.mkv', ['aac', 'ac3']],
      ['h264-eac3.mkv', ['aac', 'eac3']],
    ]) {
      const normal = await page.evaluate(
        ([name, audioCodecs]) => window.harness.seek(name, [12, 4], { audioCodecs }),
        [fixture, codecs],
      )
      expect(normal.initHeaderBytes, `${fixture} baseline header must exceed bufferSize=512`).toBeGreaterThan(512)
      const small = await page.evaluate(
        ([name, audioCodecs]) => window.harness.seek(name, [12, 4], { audioCodecs, bufferSize: 512 }),
        [fixture, codecs],
      )
      expect(small.initValidBoxes, `${fixture} init box framing corrupt`).toBe(true)
      expect(small.initHeaderBytes, `${fixture} init header byte count mismatch`).toBe(normal.initHeaderBytes)
      expect(small.initBoxes[0], `${fixture} init must start with ftyp`).toBe('ftyp')
      expect(small.initBoxes, `${fixture} init must contain moov`).toContain('moov')
      for (let i = 0; i < small.steps.length; i++) {
        const step = small.steps[i]
        expect(step.bytes, `${fixture} seek(${step.target}) produced no media bytes`).toBeGreaterThan(0)
        expect(step.validBoxes, `${fixture} seek(${step.target}) corrupted MP4 box framing`).toBe(true)
        expect(step.boxes, `${fixture} seek(${step.target}) must not re-emit ftyp`).not.toContain('ftyp')
        expect(step.boxes, `${fixture} seek(${step.target}) must not re-emit moov`).not.toContain('moov')
        expect(step.boxes[0], `${fixture} seek(${step.target}) must open on moof`).toBe('moof')
        expect(step.sha256, `${fixture} seek(${step.target}) diverged from default bufferSize`).toBe(normal.steps[i].sha256)
      }
    }
  })

  // Equal audio packet DTS values bypassed `<` (only catching strictly decreasing DTS) and the post-seek
  // guard turned off on the very first video keyframe, so lavf mux.c rejected audio frames with EINVAL.
  test('duplicate audio DTS packets after a keyframe or seek are clamped forward instead of dropped', async ({ page }) => {
    await open(page)
    const consoleLogs = []
    const onConsole = (msg) => consoleLogs.push(msg.text())
    page.on('console', onConsole)
    try {
      for (const target of [undefined, 2]) {
        const beforeCount = consoleLogs.length
        const result = await page.evaluate(
          ([name, seekTarget]) => window.harness.duplicateAudioDts(name, { target: seekTarget }),
          ['h264-aac.mkv', target],
        )
        expect(result.patched.audioCount, `target=${target}: audio packets were dropped`).toBe(result.baseline.audioCount)
        expect(result.patched.audioCount).toBeGreaterThan(50)
        expect(result.patched.nonMonotonicDts, `target=${target}: non-monotonic audio DTS`).toBe(0)
        expect(result.patched.zeroDuration, `target=${target}: zero-duration audio sample`).toBe(0)
        expect(typeof result.patched.buffered, `target=${target}: MSE rejected bytes: ${JSON.stringify(result.patched.buffered)}`).toBe('number')
        expect(result.patched.buffered).toBeGreaterThan(0)
        expect(result.baseline.clampedAudioDts, `target=${target}: baseline should not clamp audio DTS`).toBe(0)
        expect(result.baseline.clampedVideoDts, `target=${target}: baseline should not clamp video DTS`).toBe(0)
        expect(result.patched.clampedAudioDts, `target=${target}: patched should report clamped audio DTS`).toBeGreaterThanOrEqual(1)
        expect(result.patched.clampedVideoDts, `target=${target}: patched should not clamp video DTS`).toBe(0)
        const runLogs = consoleLogs.slice(beforeCount)
        expect(
          runLogs.some((line) => line.includes('WARN: clamped non-monotonic audio DTS')),
          `target=${target}: missing DTS clamp diagnostic log`,
        ).toBe(true)
      }
    } finally {
      page.off('console', onConsole)
    }
  })

  /**
   * Chrome's mp4 parser refuses an aac channelConfiguration of 0 (the layout named in a program config element) or of
   * 8 and up, and with it the whole init segment, where Firefox plays both. The same 5.1 named by number is the
   * control: it passes through with all six channels, so only a refused layout is re-encoded.
   */
  test('aac in a layout Chrome refuses re-encodes and plays, and 5.1 by number passes through', async ({ page }) => {
    const channelConfiguration = async (name) => {
      const { stdout } = await promisify(execFile)('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=extradata', '-show_data', join(FIXTURE_DIR, name)])
      const [, first] = /0{8}: ([0-9a-f]{4})/.exec(stdout)
      return (parseInt(first, 16) >> 3) & 0xf
    }
    expect(await channelConfiguration('h264-aac51-pce.mkv'), 'the fixture has to name its layout in a PCE').toBe(0)
    expect(await channelConfiguration('h264-aac71.mkv'), 'the fixture has to number its layout past 7').toBe(12)
    expect(await channelConfiguration('h264-aac51.mkv')).toBe(6)

    await open(page)
    const expectPlays = async (name, audioChannels) => {
      const result = await page.evaluate((name) => window.harness.playable(name), name)
      expect(result, name).toMatchObject({ buffered: expect.any(Number), audioChannels })
      expect(result.buffered, name).toBeGreaterThan(0)
    }
    await expectPlays('h264-aac51-pce.mkv', 2)
    await expectPlays('h264-aac71.mkv', 2)
    await expectPlays('h264-aac51.mkv', 6)
  })

  test('seeking into an open HEVC CRA+RASL group gives every picture that can be decoded, without muxer errors', async ({ page }) => {
    const { stdout } = await promisify(execFile)('ffprobe', [
      '-v', 'error', '-select_streams', 'v', '-read_intervals', '3.5%+#6',
      '-show_entries', 'packet=pts_time,dts_time,flags', '-of', 'json',
      join(FIXTURE_DIR, 'hevc10-opengop-aac.mkv'),
    ])
    const probed = JSON.parse(stdout).packets
    expect(probed[0]?.flags ?? '', 'fixture seek must land on a keyframe').toContain('K')
    expect(probed[0]?.dts_time, 'fixture must reproduce unset post-seek DTS on packet 0').toBeUndefined()
    expect(probed[1]?.dts_time, 'fixture must reproduce unset post-seek DTS on packet 1').toBeUndefined()
    const keyPts = Number(probed[0].pts_time)
    expect(Number(probed[1].pts_time), 'fixture must include leading RASL picture before keyframe PTS').toBeLessThan(keyPts)

    await open(page)
    const consoleLogs = []
    const onConsole = (msg) => consoleLogs.push(msg.text())
    page.on('console', onConsole)
    try {
      const result = await page.evaluate(() => window.harness.openGopSeek('hevc10-opengop-aac.mkv', { target: 3.5, reads: 12 }))
      expect(result.videoMimeType).toMatch(/^hev1\.|^hvc1\./)
      expect(consoleLogs.filter((line) => /Timestamps are unset|non monotonically increasing dts|Error writing frame/i.test(line))).toEqual([])
      expect(result.clampedVideoDts).toBe(0)
      expect(result.nonMonotonicVideoDts).toBe(0)
      expect(result.negativeComposition).toBe(0)
      // the ones shown before the keyframe need pictures from before it, and Firefox on a Mac fails at them
      expect(result.missingFromSought.length).toBeGreaterThan(0)
      expect(Math.max(...result.missingFromSought), `dropped from the open GOP: ${JSON.stringify(result.missingFromSought)}`).toBeLessThan(keyPts)
      if (result.mse.supported) {
        expect(result.mse.fullError, `full-pass MSE decode failed: ${result.mse.fullError}`).toBeUndefined()
        expect(result.mse.error, `MSE seek failed: ${result.mse.error}`).toBeUndefined()
        expect(result.mse.readyState).toBeGreaterThanOrEqual(2)
        for (const ch of ['r', 'g', 'b']) {
          expect(Math.abs(result.mse.pixel[ch] - result.mse.fullPixel[ch]), `channel ${ch}: sought=${JSON.stringify(result.mse.pixel)} full=${JSON.stringify(result.mse.fullPixel)}`).toBeLessThanOrEqual(4)
        }
      }
    } finally {
      page.off('console', onConsole)
    }
  })

  test('a jump in H.264 begins at a keyframe that only the film calls one', async ({ page }) => {
    await open(page)
    const name = 'h264-opengop-unmarked.mkv'
    const { videoFragments: [[first]] } = await page.evaluate((name) => window.harness.timeline(name, { target: 7, reads: 0 }), name)
    expect(first).toBeCloseTo(6)
    const { mse, missingFromSought } = await page.evaluate((name) => window.harness.openGopSeek(name, { target: 6.5 }), name)
    // they need pictures from before the keyframe, and every browser on a Mac fails at them
    expect(missingFromSought.toSorted()).toEqual([5.875, 5.917, 5.958])
    expect(mse.error).toBeUndefined()
    const { pictures } = await page.evaluate((name) => window.harness.follow(name, { seek: 7, from: 7000, first: true }), name)
    expect(pictures[0].ptsMs).toBe(7000)
    const { shots } = await page.evaluate((name) => window.harness.thumbnails(name, [7]), name)
    expect(secondFromRed(shots[0].r)).toBe(6)

    // the packet it calls one at 1.5 s holds no picture
    const { pictures: [behind] } = await page.evaluate(() => window.harness.follow('marked-message.mkv', { seek: 1.8, first: true }))
    expect(behind.ptsMs).toBe(1800)
  })

  test('supportedAudioCodecs and makeRemuxer probe ManagedMediaSource when MediaSource is absent', async ({ page }) => {
    await open(page)
    const result = await page.evaluate(async () => {
      const msDesc = Object.getOwnPropertyDescriptor(window, 'MediaSource')
      const mmsDesc = Object.getOwnPropertyDescriptor(window, 'ManagedMediaSource')
      try {
        delete window.MediaSource
        window.ManagedMediaSource = {
          isTypeSupported: (type) => type === 'audio/mp4; codecs="mp4a.40.2"',
        }
        const mmsOnly = window.harness.supportedAudioCodecs()
        const remuxed = await window.harness.remux('vp9-opus.webm')

        delete window.ManagedMediaSource
        const neither = window.harness.supportedAudioCodecs()

        return { mmsOnly, remuxAudioMimeType: remuxed.audioMimeType, neither }
      } finally {
        if (msDesc) Object.defineProperty(window, 'MediaSource', msDesc)
        else delete window.MediaSource
        if (mmsDesc) Object.defineProperty(window, 'ManagedMediaSource', mmsDesc)
        else delete window.ManagedMediaSource
      }
    })
    expect(result.mmsOnly).toEqual(['aac'])
    expect(result.remuxAudioMimeType).toBe('mp4a.40.2')
    expect(result.neither).toEqual(['aac', 'opus', 'flac'])
  })
})

// Both have their index at the end, and FFmpeg goes back to the start once it has read that.
for (const name of ['h264-aac.mkv', 'h264-aac.mp4']) {
  test(`the start of a file is fetched once (${name})`, { tag: '@both' }, async ({ page }) => {
    await open(page)
    const { offsets } = await page.evaluate((name) => window.harness.openReads(name, 65_536), name)
    expect(offsets.filter((offset) => offset < 65_536), `read at ${offsets}`).toEqual([0])
  })
}

test('a film that fits in one read needs no more requests at EOF', { tag: '@both' }, async ({ page }) => {
  await open(page)
  const { offsets, bytes } = await page.evaluate(() => window.harness.openReads('h264-aac.mkv', 2_500_000, 100))
  expect(bytes).toBeGreaterThan(0)
  expect(offsets).toEqual([0])
})

test('a jump back to a recent keyframe can reuse the same bytes after a distant jump', { tag: '@both' }, async ({ page }) => {
  await open(page)
  const { steps: [first, other, again] } = await page.evaluate(() =>
    window.harness.seek('h264-aac.mkv', [30, 10, 30], { bufferSize: 65_536 }))
  expect(first.offsets.length).toBeGreaterThan(0)
  expect(other.offsets.length).toBeGreaterThan(0)
  expect(first.sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(again.sha256).toEqual(first.sha256)
  expect(again.pts).toEqual(first.pts)
  expect(again.offsets).toEqual([])
})

test('opening a film waits for no preview decoder and the first preview chooses it once', { tag: '@both' }, async ({ page }) => {
  await open(page)
  const result = await page.evaluate(async () => {
    const entry = new URL(location.search ? '/no-jspi-worker.js' : '/build/worker.js', location)
    const workerUrl = URL.createObjectURL(new Blob([`
      VideoDecoder.isConfigSupported = async () => {
        postMessage('checking preview support')
        return { supported: false }
      }
      await import('${entry}')
    `], { type: 'text/javascript' }))
    const film = await window.harness.software('h264-aac.mkv', { workerUrl, publicPath: location.origin + '/build/', video: 'passthrough' })
    let probes = 0
    film.worker.addEventListener('message', ({ data }) => { if (data === 'checking preview support') probes++ })
    try {
      await film.init()
      const opening = probes
      const first = await film.readKeyframe(2)
      const next = await film.readKeyframe(8)
      return { opening, probes, first: first.byteLength, next: next.byteLength }
    } finally {
      await film.destroy()
      URL.revokeObjectURL(workerUrl)
    }
  })
  expect(result.opening).toBe(0)
  expect(result.probes).toBe(1)
  expect(result.first).toBeGreaterThan(0)
  expect(result.next).toBeGreaterThan(0)
})

test('an mp4 whose sound lies long before its pictures is read once, and not back and forth', async ({ page }) => {
  await open(page)
  const { offsets } = await page.evaluate(() => window.harness.openReads('early-sound.mp4', 16_384, Infinity))
  // its index is at the end, and FFmpeg reads that first
  expect(offsets.filter((offset, i) => offset < offsets[i - 1]).length, `read at ${offsets}`).toBeLessThan(4)
})

test('a recording in fragments plays without being read to its end first', async ({ page }) => {
  await open(page)
  const { offsets } = await page.evaluate(() => window.harness.openReads('recording.mp4', 65_536))
  // how long it is stands in its last fragment, somewhere in the last megabyte of 3.7
  expect(offsets.filter((offset) => offset > 1e6 && offset < 2.5e6), `read at ${offsets}`).toEqual([])
  expect(Math.max(...offsets)).toBeGreaterThan(3e6)
})

// in small reads, and in large ones that each take in more than the pictures of a fragment
for (const bufferSize of [65_536, 1_000_000]) {
  test(`a film with the sound of each fragment behind its pictures is read about once (${bufferSize} bytes at a time)`, async ({ page }) => {
    await open(page)
    const { bytes } = await page.evaluate((bufferSize) => window.harness.openReads('recording-long.mp4', bufferSize, Infinity), bufferSize)
    // it has 3.8 MB, and of its beginning and its end up to 3 MB have been read before it plays
    expect(bytes).toBeLessThan(7.5e6)
  })
}

for (const [name, place, keyframe, before] of [['recording-short.mp4', 15.7, 15, 1.3e6], ['recording-still.mp4', 10.5, 7, 0.55e6], ['recording-damaged.mp4', 16.5, 16, 1.3e6]]) {
  test(`a jump in a film in fragments reads back to a keyframe, and not all from the start (${name})`, async ({ page }) => {
    await open(page)
    const { steps: [{ pts, offsets }] } = await page.evaluate(([name, place]) => window.harness.seek(name, [place], { bufferSize: 65_536 }), [name, place])
    expect(pts).toBeCloseTo(keyframe, 1)
    // a few seconds at 160 KB each
    expect(offsets.filter((offset) => offset < before), `read at ${offsets}`).toEqual([])
  })
}

// without a list of its fragments and with one
for (const name of ['recording-quiet.mp4', 'recording-quiet-listed.mp4']) {
  test(`a jump in a film in fragments does not look for sound that has ended long before (${name})`, async ({ page }) => {
    await open(page)
    const { steps: [{ pts, offsets }] } = await page.evaluate((name) => window.harness.seek(name, [20.5], { bufferSize: 65_536 }), name)
    expect(pts).toBeCloseTo(20, 1)
    // the 15 s in between have 15 fragments
    expect(offsets.length, `read at ${offsets}`).toBeLessThan(10)
  })
}

// too few to begin a box, more than are looked through first for the last fragment, and more than are looked through at all
for (const behind of [64, 3e6, 7e7]) {
  test(`${behind} zeros behind a film in fragments change nothing`, async ({ page }) => {
    await open(page)
    const seek = (places, reads) => page.evaluate(([places, options]) => window.harness.seek('recording.mp4', places, options), [places, { bufferSize: 500_000, behind, reads }])
    // behind the last picture
    const { length, steps: [late] } = await seek([24.01])
    expect(late.pts).toBeCloseTo(23, 1)
    // the film was opened with a look through them, and that is enough
    expect(late.offsets.filter((offset) => offset > length - behind), `read at ${late.offsets}`).toEqual([])
    // the second jump comes once all has been read
    const { steps } = await seek([23.9, 5.5], 5)
    expect(steps[1].pts).toBeCloseTo(5, 1)
  })
}

test('a film in fragments goes on behind a damaged one, and jumps lead past it', async ({ page }) => {
  await open(page)
  const pictures = async (target, reads) => {
    const { video } = await page.evaluate((options) => window.harness.timeline('recording-damaged.mp4', options), { target, reads, bufferSize: 65_536 })
    return video.map((time) => Math.round(time * 10)).toSorted((a, b) => a - b)
  }
  const whole = await pictures(undefined, 100)
  const missing = Array.from({ length: 240 }, (_, i) => i).filter((i) => !whole.includes(i))
  // the damaged one has three pictures, and the first of them is the keyframe at 12
  expect(missing.map((i) => Math.floor(i / 10)), `without ${missing}`).toEqual([12, 12, 12])
  for (const [place, keyframe] of [[12.5, 11], [13.5, 13], [14.5, 14], [15.5, 15]]) expect((await pictures(place, 0))[0], `after a jump to ${place}`).toBe(keyframe * 10)
})

for (const name of ['recording.mp4', 'h264-aac.mkv']) {
  test(`an app that reads on after a lost read gets the rest of the film (${name})`, async ({ page }) => {
    await open(page)
    const whole = await page.evaluate((name) => window.harness.readOn(name), name)
    expect(whole).toMatchObject({ failures: [], finished: true })
    for (let n = 0; n < 6; n++) {
      const { failures, finished, end } = await page.evaluate(([name, n]) => window.harness.readOn(name, n), [name, n])
      expect({ failures, finished, end }, `read ${n}`).toEqual({ failures: ['Cancelled'], finished: true, end: expect.closeTo(whole.end, 0) })
    }
  })
}

test('a reader that answers more than it was asked for changes nothing', async ({ page }) => {
  await open(page)
  const [exact, overlong] = await page.evaluate(async () => [
    await window.harness.overlongReads('h264-aac.mkv', 0),
    await window.harness.overlongReads('h264-aac.mkv', 1_000),
  ])
  expect(overlong).toEqual(exact)
})

/** what comes back of a fixture's `attachments` */
const fonts = (...sizes) => sizes.map((size, i) => (
  { filename: `font${i}.ttf`, mimetype: 'font/ttf', sha256: createHash('sha256').update(attachment(size, i)).digest('hex') }
))

for (const [name, sizes] of [['h264-aac-font.mkv', [300_000]], ['many-fonts.mkv', Array(40).fill(100_000)], ['attached-later.mkv', [300_000]]]) {
  test(`the attachments of ${name} come back byte for byte`, async ({ page }) => {
    await open(page)
    const { early, hasAttachments } = await page.evaluate((name) => window.harness.attachments(name), name)
    expect({ early, hasAttachments }).toEqual({ early: fonts(...sizes), hasAttachments: true })
  })
}

// the first of them is stepped over by a look at its last byte
for (const [name, sizes, visits] of [['many-fonts.mkv', Array(40).fill(100_000), 1], ['attached-later.mkv', [300_000], 0]]) {
  test(`${name} begins before its attachments are read, which come beside it`, async ({ page }) => {
    await open(page)
    expect(await page.evaluate(
      (name) => window.harness.attachments(name, { lateAttachments: true, bufferSize: 65_536 }), name,
    )).toEqual({ visits, twice: 0, hasAttachments: true, early: [], late: fonts(...sizes) })
  })
}

for (const [what, name, options] of [
  ['whose attachments are cut off', 'attached-later.mkv', { cut: 1_000 }],
  ['that ends before the place it names for its attachments', 'attached-later.mkv', { cut: 301_000 }],
  ['that names a wrong place for its attachments', 'attached-later.mkv', { moved: true }],
  ['with a cover and nothing else', 'attached-cover.mkv', {}],
]) {
  test(`a film ${what} opens without any`, async ({ page }) => {
    await open(page)
    const { early, late } = await page.evaluate(([name, options]) => window.harness.attachments(name, options), [name, options])
    expect({ early, late }).toEqual({ early: [], late: [] })
  })
}

test('only closing the film ends the reading of its attachments', async ({ page }) => {
  await open(page)
  expect(await page.evaluate(() => window.harness.attachmentsAtClose('h264-aac-font.mkv'))).toEqual(['Cancelled', 'Cancelled'])
})

/**
 * Chrome keeps every function on the stack an error was made on until something reads its `stack`. The error a
 * session cancels its reads with is one osra keeps, so it must not be made on the player's stack.
 */
for (const how of ['close', 'seek']) {
  test(`a player is freed after a ${how} cancelled its read`, { tag: '@both' }, async ({ page }) => {
    await open(page)
    expect(await page.evaluate((how) => window.harness.closeDuringRead('h264-aac.mkv', how), how)).toBe('Cancelled')
    await expect.poll(async () => {
      await page.requestGC()
      return page.evaluate(() => window.closedPlayer.deref() === undefined)
    }).toBe(true)
  })
}

test.describe('chapters', () => {
  // RFC 9559 20.1.2: the first edition flagged default is the one to play, and the one mpv shows
  test('an edition flagged default is handed over in place of the first', async ({ page }) => {
    await open(page)
    const chapters = await page.evaluate(() => window.harness.chapters('two-editions-default-second.mkv'))
    expect(chapters.map(({ title }) => title)).toEqual(['Cold Open', 'OP', 'Part A', 'Ending', 'Epilogue'])
  })

  // FFmpeg reads every edition as one list and keeps each chapter that starts after the last one kept, so the second
  // edition's Epilogue, at 8.5 s, came after the first edition's Credits End. And the times were cut to whole seconds.
  test('a file with two chapter editions hands over only the first, with the fractions of its times', async ({ page }) => {
    await open(page)
    const chapters = await page.evaluate(() => window.harness.chapters('two-editions.mkv'))
    expect(chapters.map(({ start }) => start)).toEqual([0, 2, 3.25, 6.5, 8])
    expect(chapters.slice(0, -1).map(({ end }) => end)).toEqual([2, 3.25, 6.5, 8])
  })
})

// One case per REASON a container used to fail, not one per extension. Every one of these produced either
// a module-killing throw or an mp4 with a codec nothing could name, which MediaSource rejects outright.
test.describe('containers', () => {
  const CASES = [
    { name: 'h264-aac.avi', video: /^avc1\./, audio: 'mp4a.40.2', why: "avi's own h264 fourcc reached the mp4 muxer" },
    { name: 'h264-aac.ts', video: /^avc1\./, audio: 'mp4a.40.2', why: 'mpegts hands over Annex-B video and ADTS audio' },
    { name: 'h264-nellymoser.flv', video: /^avc1\./, audio: 'mp4a.40.2', why: 'the build has the rarer formats of ffmpeg-inputs.flags' },
    // exact, for the two the library works out for itself rather than copying from the file. Chrome takes
    // any syntactically valid level, so a regexp here would pass just as happily on a wrong one: 320x240
    // at 10fps is level 2.0 by the table in the vp9 spec, and svt-av1 writes seq_level_idx 0 at 8 bit.
    { name: 'vp9-opus.webm', video: /^vp09\.00\.20\.08$/, audio: 'opus', why: 'vp9 stores no level anywhere, so it is derived' },
    { name: 'av1-opus.webm', video: /^av01\.0\.00M\.08$/, audio: 'opus', why: 'av1 keeps everything in its configuration record' },
    { name: 'cover-art.mp4', video: /^avc1\./, audio: 'mp4a.40.2', why: 'a poster is a video stream lavf will hand over too' },
    { name: 'audio-first.mkv', video: /^avc1\./, audio: 'mp4a.40.2', why: 'the input and output stream numbering disagree' },
    { name: 'two-video.mkv', video: /^avc1\./, audio: 'mp4a.40.2', why: 'a trailing mjpeg preview track must not win' },
    // the aac encoder takes planar float at 1024 samples and nothing else. pcm decodes packed, 16 bit and
    // with no channel layout at all; a wavpack frame is 22050 samples. Both used to be dropped outright,
    // and admitting them without converting first read integers as floats and ran off the end of a buffer.
    { name: 'h264-pcm.mkv', video: /^avc1\./, audio: 'mp4a.40.2', why: 'pcm decodes packed, at 16 bit, with no layout' },
    { name: 'h264-wavpack.mkv', video: /^avc1\./, audio: 'mp4a.40.2', why: 'a wavpack frame is 22050 samples' },
    { name: 'h264-flac.mkv', video: /^avc1\./, audio: 'flac', why: 'flac passes through mp4 untouched' },
    { name: 'h264-vorbis.mkv', video: /^avc1\./, audio: 'mp4a.40.2', why: 'mp4 cannot carry vorbis, so it re-encodes' },
  ]

  for (const { name, video, audio, why } of CASES) {
    test(`${name} plays, because ${why}`, async ({ page }) => {
      await open(page)
      const result = await page.evaluate((n) => window.harness.playable(n), name)

      expect(result.videoMimeType, `${name} produced no usable video codec string`).toMatch(video)
      expect(result.audioMimeType, `${name} produced no usable audio codec string`).toBe(audio)
      expect(result.supported, `MediaSource does not support ${result.mime}`).toBe(true)
      // the codec string being well formed proves nothing about the bytes: an mp4 whose tracks and
      // codecs= disagree is accepted by isTypeSupported and rejected by appendBuffer
      expect(typeof result.buffered, `MSE rejected the bytes: ${JSON.stringify(result.buffered)}`).toBe('number')
      expect(result.buffered).toBeGreaterThan(0)
    })
  }

  /**
   * The same encode in two containers must be named identically.
   *
   * mp4 keeps h264 and hevc parameter sets in a length-prefixed avcC/hvcC record; every other container
   * keeps them as raw Annex-B, which is a different layout behind a start code, and for hevc it is one
   * that also carries emulation prevention bytes through the middle of the profile_tier_level. Comparing
   * the two forms of one stream pins the Annex-B reader to the record reader, and needs no codec support
   * from the browser running the suite: this machine's Chrome decodes no hevc at all, so an assertion
   * about MediaSource would prove nothing here even when the parse is perfect.
   */
  const PAIRS = [
    { annexb: 'h264-aac.ts', record: 'h264-aac.mkv', prefix: 'avc1.' },
    { annexb: 'hevc-aac.ts', record: 'hevc-aac.mkv', prefix: 'hev1.' },
  ]

  for (const { annexb, record, prefix } of PAIRS) {
    test(`${annexb} and ${record} describe the same stream identically`, async ({ page }) => {
      await open(page)
      const fromAnnexB = await page.evaluate((n) => window.harness.remux(n), annexb)
      const fromRecord = await page.evaluate((n) => window.harness.remux(n), record)

      expect(fromRecord.videoMimeType).toMatch(new RegExp(`^${prefix.replace('.', '\\.')}`))
      expect(fromAnnexB.videoMimeType, `${annexb} read out of Annex-B`).toBe(fromRecord.videoMimeType)
    })
  }

  /**
   * The hevc profile-compatibility field is hex, and printed with the wrong base it silently agreed.
   *
   * Main reverses to 6 and Main 10 to 4, so every ordinary hevc file printed the same digits either way
   * and nothing noticed that the printf was decimal. RExt reverses to 0x10, which decimal renders as 16:
   * a codec string a browser matches against nothing. Only the compatibility field is asserted, since the
   * constraint byte after it is the encoder's business and moves between x265 releases.
   */
  test('an hevc profile whose compatibility flags exceed 9 is named in hex', async ({ page }) => {
    await open(page)
    const result = await page.evaluate(() => window.harness.remux('hevc-rext.mkv'))
    expect(result.videoMimeType).toMatch(/^hev1\.4\.10\./)
  })

  // theora has no mp4 mapping and no browser decodes it, so this one cannot be made to play. What it must
  // not do is take the module down, or hand back a pointer where a reason belongs. The others would show their pictures in the wrong order.
  for (const name of ['theora-vorbis.ogv', 'h264-bframes.avi', 'raw-bframes.264', 'raw.hevc']) {
    test(`a video codec that cannot reach a browser says so (${name})`, { tag: '@both' }, async ({ page }) => {
      await open(page)
      const message = await page.evaluate((name) =>
        window.harness.remux(name).then(() => 'no error at all', (error) => String(error)), name)
      expect(message).toContain('No playable video track')
    })
  }

  test('a preview in a transport stream shows the last keyframe at or before its time', async ({ page }) => {
    await open(page)
    for (const workerUrl of [undefined, '/webkit-worker.js']) {
      const { shots } = await page.evaluate((url) => window.harness.thumbnails('h264-aac.ts', [5.9, 10, 17.5], { workerUrl: url }), workerUrl)
      expect(shots.map(({ r }) => secondFromRed(r))).toEqual([4, 10, 16])
    }
  })

  test('the browser is told the size of the film whose previews it decodes', async ({ page }) => {
    await open(page)
    const { shots } = await page.evaluate(() => window.harness.thumbnails('h264-aac.mkv', [8, 20], { workerUrl: '/webkit-worker.js' }))
    expect(shots.map(({ error, r }) => error ?? secondFromRed(r))).toEqual([8, 20])
  })

  test('a jump in a long recording reads its way back to the keyframe once, and little else', async ({ page }) => {
    await open(page)
    // with the reads of the player, and in small ones, of which the way back takes 23
    for (const [bufferSize, most] of [[undefined, 1], [100_000, 35]]) {
      const { steps: [{ pts, offsets }] } = await page.evaluate((bufferSize) => window.harness.seek('far-keyframes.m2ts', [57], { bufferSize }), bufferSize)
      expect(pts).toBeCloseTo(50, 2)
      expect(offsets.length, `read at ${offsets}`).toBeLessThanOrEqual(most)
    }
  })

  test('jumps in a program stream begin at the last keyframe, wherever in a picture their reading begins', async ({ page }) => {
    await open(page)
    // from 0.3 s behind a keyframe they begin to read close to it
    const { steps } = await page.evaluate(() => window.harness.seek('hevc.mpg', Array.from({ length: 20 }, (_, i) => i + 0.3), { bufferSize: 100_000 }))
    expect(steps.map(({ pts }) => pts)).toEqual(steps.map((_, i) => expect.closeTo(i, 2)))
  })

  test('the previews of a program stream with many pictures in a packet show the last keyframe', async ({ page }) => {
    await open(page)
    const { shots } = await page.evaluate(() => window.harness.thumbnails('mpeg2.mpg', Array.from({ length: 20 }, (_, i) => i + 0.5), { bufferSize: 16_384 }))
    // most pictures name no time, and what FFmpeg takes for it is up to a second off
    for (const [i, { r }] of shots.entries()) expect(Math.abs(secondFromRed(r) - i), `at ${i} s`).toBeLessThan(2)
  })

  // FFmpeg calls each picture of a program stream a keyframe that it has read to open it, in the first seconds and the last ones
  test('a recording lists no keyframes', async ({ page }) => {
    await open(page)
    const counts = await page.evaluate(() => Promise.all(['h264-aac.ts', 'far-keyframes.m2ts', 'hevc.mpg', 'mpeg2.mpg'].map(async (name) =>
      (await window.harness.indexes(name)).count)))
    expect(counts).toEqual([0, 0, 0, 0])
  })

  test('a preview of a recording has both halves of its keyframe, which are packets of their own', async ({ page }) => {
    await open(page)
    const { shots } = await page.evaluate(() => window.harness.thumbnails('h264-fields.ts', [1, 3]))
    // the lines of one half get lighter with every picture, and those of the other as much darker: this is 58 % of the one, and 42 of the other
    expect(shots.map(({ error, r }) => error ?? r)).toEqual([expect.closeTo(107, -1), expect.closeTo(116, -1)])
  })

  // a file the muxer refuses is exactly when a thumbnail matters most, and the thumbnail path shares none
  // of the muxer's limits: it decodes in wasm and hands back pixels
  test('thumbnails still work for a file that cannot be remuxed', { tag: '@both' }, async ({ page }) => {
    await open(page)
    const result = await page.evaluate(() => window.harness.thumbnails('theora-vorbis.ogv', [2, 6]))
    for (const shot of result.shots) expectFrameAt(shot, shot.t)
  })
})


test.describe('seeking', { tag: '@both' }, () => {
  test('seeks land on the requested position, forwards and backwards', async ({ page }) => {
    await open(page)
    const { steps } = await page.evaluate(() => window.harness.seek('h264-aac.mkv', [30, 10, 45, 30]))

    for (const step of steps) {
      expect(Math.abs(step.pts - step.target), `seek(${step.target}) landed at ${step.pts}`).toBeLessThanOrEqual(3)
    }
    // returning to a visited point must reproduce it, or the rebuild is not deterministic
    const first = steps.find(s => s.target === 30)
    const again = steps.filter(s => s.target === 30).at(-1)
    expect(again.bytes).toBe(first.bytes)
    expect(again.pts).toBe(first.pts)
  })

  // its clock starts at 600 s. It has no index, so FFmpeg lands at any packet, and a browser drops every picture before the next keyframe
  test('a jump in a transport stream begins with the last keyframe at or before its target', async ({ page }) => {
    await open(page)
    const { steps } = await page.evaluate(() => window.harness.seek('h264-aac.ts', [12, 5.9, 17.5, 40]))
    expect(steps.map(({ pts }) => pts)).toEqual([12, 4, 16, 18].map((time) => expect.closeTo(time, 2)))
  })

  test('a raw film, which has neither times nor an index, plays at an even pace and jumps to its keyframes', async ({ page }) => {
    await open(page)
    const { video } = await page.evaluate(() => window.harness.timeline('raw.264', { reads: 100 }))
    expect(video).toEqual(Array.from({ length: 30 }, (_, i) => expect.closeTo(i / 10, 3)))
    const { steps } = await page.evaluate(() => window.harness.seek('raw.264', [2.5, 1.5, 0, 2]))
    expect(steps.map(({ pts }) => pts)).toEqual([2, 0, 0, 2])
    const { shots, duration } = await page.evaluate(() => window.harness.thumbnails('raw.264', [2.5, 1.5]))
    expect(shots.map(({ r }) => secondFromRed(r))).toEqual([2, 0])
    expect(duration).toBe(0)
  })

  test('a jump to the start begins with the first keyframe, also where others are stored before their time', async ({ page }) => {
    await open(page)
    const { video } = await page.evaluate(() => window.harness.timeline('hevc-aac.ts', { target: 0, reads: 1 }))
    expect(video[0]).toBeCloseTo(0, 2)
    const { shots: [shot] } = await page.evaluate(() => window.harness.thumbnails('hevc-aac.ts', [0]))
    // half of it is blue 2 s later
    expect(shot.b).toBeLessThan(10)
  })

  /**
   * A seek that cancels a read still waiting on the source left AVERROR_EXIT in the input's pb->error, which
   * avio_seek does not clear and avio_read returns in place of EOF, so from the end of the file every read
   * answered Cancelled and the trailer was never written (0.8.8, both builds, measured 2026-10-12).
   */
  test('a read cancelled by a seek does not turn the end of the file into a cancelled read', async ({ page }) => {
    await open(page)
    const result = await page.evaluate(() =>
      window.harness.cancelledReadThenEnd('h264-aac.mkv', { bufferSize: 32_768, target: 50 }))
    expect(result).toEqual({ cancelled: 'Cancelled', finished: true, error: null })
  })

  /**
   * It left eof_reached as well, and with that set avio_seek refuses to go a short way forward. So in mpegts, where a seek
   * reads its way to the target, one that replaced another failed as cancelled for some of the reads it could interrupt.
   */
  for (const [name, target, next] of [['h264-aac.ts', 10, 10.02], ['early-sound.mkv', 9, 5]]) {
    test(`a seek that replaces a waiting one answers what it answers alone (${name})`, async ({ page }) => {
      await open(page)
      const [alone, ...answers] = await page.evaluate(([name, target, next, reads]) =>
        window.harness.replacedSeeks(name, { bufferSize: 16_384, target, next, reads }), [name, target, next, withoutJSPI() ? 2 : 14])
      expect(alone).toMatch(/^[0-9a-f]{64}$/)
      expect(answers).toEqual(answers.map(() => alone))
    })
  }

  // FFmpeg takes another way then and said that it got there: to the start of a film without cues, and to a fragment near it
  for (const name of ['held-pictures.mkv', 'recording-listed.mp4']) {
    test(`a jump whose read fails has not got there, and the next one does (${name})`, async ({ page }) => {
      await open(page)
      const [lost, next] = await page.evaluate((name) => window.harness.lostSeek(name, 8.5), name)
      expect(lost).toBe('Cancelled')
      expect(next).toBeCloseTo(8, 1)
    })
  }

  /**
   * A seek must not re-read the container header.
   *
   * `seek` used to close the input and open it again, which made lavf parse the header from scratch every
   * time. For matroska that means the cues, and those sit at the TAIL of the file: on a 1.2 GB episode it
   * was a 583 KB read from the far end, per seek, for an index the still-open context already held. Over
   * a torrent that is pieces nothing had asked for.
   *
   * Asserted as "nothing near the end of the file was read", because that is the observable shape of the
   * reopen and it does not depend on how lavf chooses to size its reads.
   */
  test('a seek does not re-read the container header', async ({ page }) => {
    await open(page)
    // a small buffer on purpose: the whole fixture fits inside the default 2.5 MB read-ahead, so a seek
    // there needs no reads at all and the test would pass without being able to fail
    const { steps, length } = await page.evaluate(() =>
      window.harness.seek('h264-aac.mkv', [30, 10, 45], { bufferSize: 65_536 }))

    for (const step of steps) {
      expect(step.offsets.length, `seek(${step.target}) read nothing at all`).toBeGreaterThan(0)
      // the reopen's signature: the ebml header at the front, then the cues at the back
      const header = step.offsets.filter((offset) => offset < length * 0.1)
      const cues = step.offsets.filter((offset) => offset > length * 0.9)
      expect(header, `seek(${step.target}) re-read the header at ${header} of ${length}`).toEqual([])
      expect(cues, `seek(${step.target}) re-read the cues at ${cues} of ${length}`).toEqual([])
    }
  })

  /**
   * Nor may it probe the streams again, which reads on from the old position before going to the new one: up to 5 MB
   * while a track lacks something lavf wants (here a name for font/ttf), and in mpegts on to the end of the file.
   */
  for (const [name, bufferSize] of [['h264-aac.ts', 16_384], ['h264-aac-font.mkv', 1_024]]) {
    test(`a seek reads only where it lands (${name})`, async ({ page }) => {
      await open(page)
      const { steps: [there, back] } = await page.evaluate(([name, bufferSize]) =>
        window.harness.seek(name, [20, 8], { bufferSize }), [name, bufferSize])
      for (const { offsets } of [there, back]) expect(offsets.length).toBeGreaterThan(0)
      expect(Math.max(...back.offsets), `read at ${back.offsets}`).toBeLessThan(Math.min(...there.offsets))
    })
  }

  test('a jump behind the last keyframe of a film reads no further than it leads', async ({ page }) => {
    await open(page)
    const { length, steps } = await page.evaluate(() => window.harness.seek('one-keyframe.mkv', [4, 1], { bufferSize: 16_384 }))
    for (const { pts, offsets } of steps) {
      expect(pts).toBeCloseTo(0, 2)
      expect(Math.max(...offsets) / length, `read at ${offsets} of ${length}`).toBeLessThan(0.5)
    }
    // where no index lists the keyframes, they are still found on the way
    const { steps: found } = await page.evaluate(() => window.harness.seek('no-index.mkv', [15, 19.5, 3]))
    expect(found.map(({ pts }) => pts)).toEqual([14, 18, 2].map((pts) => expect.closeTo(pts, 2)))
  })

  // beside its picture, and alone
  for (const video of ['passthrough', 'software']) {
    test(`the sound of a place comes with it, also when the film holds it long before its picture (${video})`, async ({ page }) => {
      await open(page)
      for (const [name, keyframe, options] of [
        ['early-sound.mkv', 0, {}], ['early-sound.mkv', 0, { target: 0 }], ['early-sound.mkv', 4, { target: 5 }],
        // the sound beside this picture is enough for the place itself, but a player can go back up to the picture without a jump here
        ['early-sound.mkv', 10, { target: 11.8 }],
        // no sound at all comes for seconds behind the picture at 8 s, and only the start has shown why
        ['held-pictures.mkv', 0, {}], ['held-pictures.mkv', 8, { via: 0, target: 9 }],
      ]) {
        const { audio, video: [picture = keyframe] } = await page.evaluate(([name, options]) =>
          window.harness.timeline(name, options), [name, { ...options, video }])
        expect(audio[0], `the sound of ${name} after a jump to ${options.target}`).toBeCloseTo(keyframe, 0)
        expect(picture).toBeCloseTo(keyframe, 2)
      }
    })
  }

  test('a slide show whose sound lies before all of its pictures is heard from its start, also after a jump', async ({ page }) => {
    await open(page)
    expect(await page.evaluate(() => window.harness.heard('slides.mkv'))).toEqual({ seconds: expect.closeTo(40, 0), silence: [] })
    const { audio, video } = await page.evaluate(() => window.harness.timeline('slides.mkv', { target: 30, reads: 0 }))
    expect([audio[0], video[0]]).toEqual([expect.closeTo(0, 1), 0])
  })

  for (const codec of ['aac', 'ac3']) {
    test(`a clip of half a second plays though its sound track is empty (${codec})`, async ({ page }) => {
      await open(page)
      const { audio, video } = await page.evaluate((codec) => window.harness.timeline(`empty-${codec}.mkv`, { audioCodecs: [codec] }), codec)
      expect([audio.length, video.length]).toEqual([0, 5])
    })
  }

  // the one is silent for a while, and the other begins with a second of pictures that nobody sees and that has no sound
  for (const [name, place] of [['long-hole.mkv', 30], ['unseen-start.mp4', 0]]) {
    test(`a film whose sound is only missing is not read again from before a place (${name})`, async ({ page }) => {
      await open(page)
      const { steps: [{ offsets }] } = await page.evaluate(([name, place]) =>
        window.harness.seek(name, [place], { bufferSize: 1_024 }), [name, place])
      expect(offsets.length).toBeGreaterThan(1)
      expect(offsets).toEqual(offsets.toSorted((a, b) => a - b))
    })
  }

  for (const name of ['cut-start.mp4', 'cut-start.avi']) {
    test(`a film that begins without a keyframe begins at its beginning (${name})`, async ({ page }) => {
      await open(page)
      for (const target of [undefined, 0, 1]) {
        const { audio, video } = await page.evaluate(([name, options]) => window.harness.timeline(name, options), [name, { target }])
        expect(audio[0], `the sound after a jump to ${target}`).toBeCloseTo(0, 1)
        expect(video[0], `the picture after a jump to ${target}`).toBeCloseTo(0, 2)
      }
    })
  }

  // FFmpeg ends the module when it probes such a stream again, or one with HDR values in the container, so a jump must not do that
  test('a film that says how far to turn it can be sought', async ({ page }) => {
    await open(page)
    const { steps: [step] } = await page.evaluate(() => window.harness.seek('phone.mp4', [1]))
    expect(step.pts).toBe(0)
    expect(step.bytes).toBeGreaterThan(0)
  })
})

/**
 * Each packet per kind in the file's order, as ffprobe reads it: its time from the start of the content, whether it is
 * a keyframe, and its last 8 bytes as hex, which the mp4 carries as they are (mpegts's ADTS header comes off the front).
 */
const sourcePackets = async (name) => {
  const file = join(FIXTURE_DIR, name), run = promisify(execFile), maxBuffer = 64 * 1024 * 1024
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type,start_time:packet=codec_type,pts_time,flags,size', '-of', 'json', file,
  ], { maxBuffer })
  const { stdout: bytes } = await run('ffmpeg', [
    '-v', 'error', '-i', file, '-map', '0:a:0', '-c', 'copy', '-f', 'data', '-',
  ], { encoding: 'buffer', maxBuffer })
  const { streams, packets } = JSON.parse(stdout)
  const start = Math.max(0, Number(streams.find((stream) => stream.codec_type === 'video').start_time))
  const of = (kind) => packets.filter((packet) => packet.codec_type === kind)
  const video = of('video').map((packet) => ({ time: Number(packet.pts_time) - start, key: packet.flags.includes('K') }))
  let end = 0
  const audio = of('audio').map((packet) => {
    end += Number(packet.size)
    return { time: Number(packet.pts_time) - start, tail: bytes.subarray(end - 8, end).toString('hex') }
  })
  expect(end, `${name}: audio bytes`).toBe(bytes.length)
  return { video, audio }
}

/**
 * Each sample of a run at the time of its own packet. Which packet the run starts from is not left to the times, or a
 * track written whole frames late would line up on the frames after it: it is the keyframe nearest the run's first
 * sample, or for audio the nearest packet ending in the same bytes (the fixtures' sine repeats a frame 0.8 s apart).
 */
const expectOwnTimes = (label, written, source, startsAt) => {
  expect(written.length, `${label}: no samples`).toBeGreaterThan(10)
  let at = -1
  for (let i = 0; i < source.length; i++) {
    if (startsAt(source[i]) && (at < 0 || Math.abs(source[i].time - written[0]) < Math.abs(source[at].time - written[0]))) at = i
  }
  expect(at, `${label}: the packet it starts from`).toBeGreaterThanOrEqual(0)
  const wrong = written.findIndex((time, i) => !(Math.abs(time - source[at + i]?.time) < 0.0005))
  expect(wrong, `${label}: sample ${wrong} at ${written[wrong]}, its packet at ${source[at + wrong]?.time}`).toBe(-1)
}

/**
 * Every track at its own time from the start of the content once init's timestampOffset is added, as the subtitles,
 * the index and every seek target are. Fragments without an edit list used to be shifted by the lowest first decode
 * time, and with B-frames that sits 2 frames before the first picture, so the picture and the sound were written
 * 83 ms late, at load and after every seek (0.8.13).
 */
test.describe('the timeline', () => {
  const CASES = [
    { name: 'h264-bframes-aac.mkv', why: 'with B-frames', reorders: true },
    { name: 'h264-aac.ts', why: 'whose clock starts at 600 s' },
    // the browser's answer does not matter here, and passing ac3 through is the one path that holds the moov back
    { name: 'h264-ac3.mkv', why: 'with ac3 passed through', audioCodecs: ['aac', 'ac3'] },
    // FFmpeg shows the pictures of such a film too late, so the times are those of the film it was made from
    { name: 'recording-early.mp4', why: 'whose pictures can be shown before they are decoded', madeFrom: 'recording.mp4' },
  ]
  for (const { name, why, reorders, audioCodecs, madeFrom = name } of CASES) {
    test(`a file ${why} is written at its own times, at load and after a seek`, async ({ page }) => {
      await open(page)
      const source = await sourcePackets(madeFrom)
      const reordered = source.video.some(({ time }, i) => i > 0 && time < source.video[i - 1].time)
      if (reorders) expect(reordered, 'the fixture has no B-frames').toBe(true)
      for (const target of [undefined, 12]) {
        const when = target === undefined ? 'at load' : `after a seek to ${target}`
        const written = await page.evaluate(([name, options]) => window.harness.timeline(name, options), [name, { target, audioCodecs }])
        expectOwnTimes(`${name} video ${when}`, written.video, source.video, ({ key }) => key)
        expectOwnTimes(`${name} audio ${when}`, written.audio, source.audio, ({ tail }) => tail === written.audioStart)
        expect(written.timestampOffset, `${name} ${when}`).toBe(-10)
        expect(written.editLists, `${name} ${when}: edit lists`).toBe(0)
      }
    })
  }

  for (const kind of ['', '-apart', '-ahead', '-short', '-listed', '-dash']) {
    test(`a jump in a film in fragments leads to the last keyframe before it and its sound (recording${kind}.mp4)`, async ({ page }) => {
      await open(page)
      const name = `recording${kind}.mp4`
      for (const target of [15.7, 7.3, 23.9, 0]) {
        const { audio, video } = await page.evaluate(([name, options]) => window.harness.timeline(name, options), [name, { target, bufferSize: 65_536 }])
        expect(video[0], `the picture after a jump to ${target}`).toBeCloseTo(Math.floor(target), 2)
        // from where the picture is decoded, two pictures before
        expect(Math.floor(target) - audio[0], `the sound after a jump to ${target}`).toBeLessThan(0.3)
        expect(audio[0], `the sound after a jump to ${target}`).toBeLessThanOrEqual(Math.floor(target))
      }
    })
  }

  test('a recording is whole when its clock starts again on the way', async ({ page }) => {
    await open(page)
    const { video, audio } = await page.evaluate(() => window.harness.timeline('clock-again.ts', { reads: 100 }))
    const { pictures } = await page.evaluate(() => window.harness.follow('clock-again.ts', {}))
    const times = Array.from({ length: 80 }, (_, i) => i * 100)
    expect(video.map((time) => Math.round(time * 1000)).toSorted((a, b) => a - b)).toEqual(times)
    expect(pictures.map(({ ptsMs }) => ptsMs)).toEqual(times)
    expect([audio[0], audio.at(-1)]).toEqual([expect.closeTo(0, 1), expect.closeTo(8, 1)])
  })

  /**
   * Length-cut fragments must not split a B-frame reorder group across two moofs, nor shift the first
   * sample of a fragment onto the container's truncated packet duration. Splitting a reorder group makes a fragment
   * open with a B-frame whose presentation time sits before a frame the previous fragment closed over, so Firefox MSE
   * evicts that frame and repeats its neighbour.
   */
  test('short fragments in a B-frame stream do not overlap in presentation time or drift at boundaries', async ({ page }) => {
    await open(page)
    const source = await sourcePackets('h264-bframes-aac.mkv')
    for (const { label, target, audioCodecs, passthrough, reads = 20 } of [
      { label: 'passthrough audio, from the start', passthrough: true },
      { label: 'transcoded audio, from the start', audioCodecs: [], passthrough: false, reads: 8 },
      { label: 'passthrough audio, first GOP', target: 0, passthrough: true },
      { label: 'passthrough audio, second GOP', target: 12, passthrough: true },
      { label: 'transcoded audio, second GOP', target: 12, audioCodecs: [], passthrough: false, reads: 8 },
    ]) {
      const written = await page.evaluate(
        ([name, options]) => window.harness.timeline(name, options),
        ['h264-bframes-aac.mkv', { target, reads, audioCodecs }],
      )
      expect(written.videoFragments.length, `${label}: expected length-cut fragments`).toBeGreaterThanOrEqual(6)
      for (let i = 1; i < written.videoFragments.length; i++) {
        const prevMax = Math.max(...written.videoFragments[i - 1])
        const nextMin = Math.min(...written.videoFragments[i])
        expect(nextMin, `${label}: fragment ${i} opens at ${nextMin} <= previous max ${prevMax}`).toBeGreaterThan(prevMax)
      }
      expectOwnTimes(`h264-bframes-aac.mkv video (${label})`, written.video, source.video, ({ key }) => key)
      if (passthrough) {
        expectOwnTimes(`h264-bframes-aac.mkv audio (${label})`, written.audio, source.audio, ({ tail }) => tail === written.audioStart)
      }
    }
    const baseline = await sourcePackets('h264-aac.mkv')
    const loaded = await page.evaluate(() => window.harness.timeline('h264-aac.mkv', { reads: 10 }))
    expectOwnTimes('h264-aac.mkv video at load', loaded.video, baseline.video, ({ key }) => key)
    expectOwnTimes('h264-aac.mkv audio at load', loaded.audio, baseline.audio, ({ tail }) => tail === loaded.audioStart)
  })
})

// FFmpeg hands out the first half of the packet that a file ends in
test.describe('a download that is not finished', () => {
  for (const [name, tag] of [['front.mp4'], ['fragments.mp4', '@both'], ['h264-aac.flv', '@both'], ['h264-aac.ts'], ['large-pictures.ts']]) {
    test(`plays to its last whole picture and its last whole sound (${name})`, { tag }, async ({ page }) => {
      await open(page)
      const { stdout } = await promisify(execFile)('ffprobe', ['-v', 'error', '-show_entries', 'packet=codec_type,pos,size', '-of', 'json', join(FIXTURE_DIR, name)])
      const { packets } = JSON.parse(stdout)
      const read = (options) => page.evaluate(([name, options]) => window.harness.timeline(name, options), [name, { ...options, reads: 1000 }])
      const pictures = async (end) => (await page.evaluate(([name, end]) => window.harness.follow(name, { end }), [name, end]))
        .pictures.map(({ ptsMs, sha256 }) => [ptsMs, sha256])
      const whole = await read()
      const wholePictures = await pictures()
      for (const [kind, modes] of [['video', ['passthrough']], ['audio', ['passthrough', 'software', 'none']]]) {
        const own = packets.filter(({ codec_type }) => codec_type === kind)
        const cut = own.findIndex(({ pos, size }, i) => i >= own.length / 2 && pos && size > 100)
        // mpegts packs many frames of sound into one packet, and only the first of them has a position
        const next = own.findIndex(({ pos }, i) => i > cut && pos)
        // late in the packet, since the picture is just longer than one of the 188 byte pieces of mpegts
        const end = Number(own[cut].pos) + own.slice(cut, next).reduce((sum, { size }) => sum + size * 0.8, 0)
        // counted from the end: the priming of an mp4's sound is a packet that is not written
        for (const video of modes) expect((await read({ video, end }))[kind], `${kind}, video: '${video}'`).toEqual(whole[kind].slice(0, cut - own.length))
        if (kind === 'video') expect(await pictures(end)).toEqual(wholePictures.slice(0, cut - own.length))
      }
    })
  }
})

test('a film that has ended is still over in the next read, also when damage has ended it before its time', async ({ page }) => {
  await open(page)
  expect(await page.evaluate(async () => {
    const bytes = new Uint8Array(await (await fetch('/media?name=front.mp4')).arrayBuffer())
    // the table of the places puts the 51st picture at the end of the file
    const places = new TextDecoder('latin1').decode(bytes).indexOf('stco') + 12
    new DataView(bytes.buffer).setUint32(places + 50 * 4, bytes.length)
    const film = await window.harness.software('front.mp4', {
      video: 'passthrough', read: async (offset, size) => bytes.slice(offset, offset + size).buffer,
    })
    try {
      await film.init()
      while (!(await film.read()).finished);
      const { finished, data } = await film.read()
      return { finished, bytes: data.byteLength }
    } finally { await film.destroy() }
  })).toEqual({ finished: true, bytes: 0 })
})

test('sound whose frames run over the borders of packets is copied', async ({ page }) => {
  await open(page)
  const { audio } = await sourcePackets('shifted-aac.ts')
  for (const video of ['passthrough', 'software', 'none']) {
    const written = await page.evaluate((video) => window.harness.timeline('shifted-aac.ts', { video, reads: 100 }), video)
    // the first whole frame may have as few as 5 bytes after its header
    expect(written.audioStart.slice(8), `video: '${video}'`).toBe(audio[1].tail.slice(8))
    // the first and the last one are cut
    expect(written.audio.length, `video: '${video}'`).toBe(audio.length - 2)
  }
})

// passed through, converted, and passed through again, from a container that hides the hole in the length of a packet too
for (const name of ['hole-aac.mkv', 'hole-mp3.mkv', 'hole-opus.mp4']) {
  test(`missing sound is silent, and what comes after it keeps its time (${name})`, async ({ page }) => {
    await open(page)
    expect(await page.evaluate((name) => window.harness.heard(name), name))
      .toEqual({ seconds: expect.closeTo(10, 0), silence: [[expect.closeTo(4, 1), expect.closeTo(6, 1)]] })
    // a browser that was sent to a place without sound waits there
    const { audio } = await page.evaluate((name) => window.harness.timeline(name, { target: 5 }), name)
    expect(audio.some((time) => time > 5 && time < 5.1), `after a jump to 5 s its sound begins at ${audio[0]}`).toBe(true)
  })
}

const gapsIn = (times) => times.slice(1).map((time, i) => [times[i], time]).filter(([before, after]) => after - before > 0.1)

// passed through, and converted
for (const [name, end, back] of [['joined-aac.mkv', 3.5, 14.5], ['joined-bframes.mkv', 3.5, 14.5], ['joined-mp3.mkv', 4, 704]]) {
  test(`the gap between two recordings in one file stays empty (${name})`, async ({ page }) => {
    await open(page)
    const { audio, videoFragments, audioFragments } = await page.evaluate((name) => window.harness.timeline(name, { reads: 100 }), name)
    expect(gapsIn(audio)).toEqual([[expect.closeTo(end, 1), expect.closeTo(back, 1)]])
    // a player knows it by a packet of each track that lasts into it, in one piece or in two in a row
    const behind = videoFragments.findIndex(([first]) => first > 13)
    expect(audioFragments[behind][0], 'the last sound before the gap').toBeLessThan(end)
    expect(audioFragments[behind].at(-1), 'the sound behind it').toBeGreaterThan(back)
  })
}

for (const [name, count, groups, target] of [
  ['trimmed.mp4', 264, 1], ['trimmed-index.mp4', 241, 1], ['two-cuts.mp4', 96, 4], ['recording.mkv', 144, 0], ['recording.mkv', 144, 0, 1],
]) {
  test(`a film that was cut without encoding shows and sounds as it was cut (${name}${target ? ' after a jump' : ''})`, async ({ page }) => {
    await open(page)
    const { video, audio } = await page.evaluate(([name, target]) => window.harness.timeline(name, { reads: 100, target }), [name, target])
    // a browser drops what lies before 0, and with a keyframe there all up to the next one
    expect(Math.min(...video)).toBeCloseTo(0, 1)
    expect(Math.min(...video)).toBeGreaterThanOrEqual(0)
    const steps = video.toSorted((a, b) => a - b).map((time, i, all) => (all[i + 1] ?? Infinity) - time)
    // the ones from outside of the cut are there for less than a thousandth of a second, and the first behind them is as much late
    const shown = steps.filter((step) => step > 0.005)
    expect(shown.length).toBe(count)
    expect(Math.min(...shown)).toBeGreaterThan(0.038)
    expect(Math.max(...shown.slice(0, -1))).toBeLessThan(0.045)
    // those from before a cut are together, and so are those from behind its end that the last pictures need
    expect(steps.filter((step, i) => step <= 0.005 && steps[i + 1] > 0.005).length).toBe(groups)
    const heard = audio.filter((time) => time >= 0)
    expect(heard.length).toBeCloseTo(count * 1001 / 24000 / 1024 * 48000, -1)
    expect(Math.min(...heard.slice(1).map((time, i) => time - heard[i]))).toBeGreaterThan(0.005)
  })
}

test('there is silence before the sound of a second recording that starts long after its picture', async ({ page }) => {
  await open(page)
  const { audio } = await page.evaluate(() => window.harness.timeline('joined-late.mkv', { reads: 100 }))
  expect(gapsIn(audio)).toEqual([])
  expect(audio.at(-1)).toBeCloseTo(20, 1)
})

test('a film whose sound starts late begins with silence', async ({ page }) => {
  await open(page)
  // it is known once a second of the sound has come
  const { audio } = await page.evaluate(() => window.harness.timeline('late-sound.mkv', { reads: 5 }))
  expect(audio[0]).toBeCloseTo(0, 1)
})

test('a long stretch of missing sound comes in parts', async ({ page }) => {
  await open(page)
  const { durations, audio } = await page.evaluate(() => window.harness.timeline('long-hole.mkv', { video: 'none', reads: 100 }))
  expect(Math.max(...durations)).toBeLessThan(15)
  expect(audio.at(-1)).toBeCloseTo(50, 0)
})

test('sound that changes its layout on the way is heard to the end', async ({ page }) => {
  await open(page)
  expect(await page.evaluate(() => window.harness.heard('news-film-news.ts'))).toEqual({ seconds: expect.closeTo(12, 0), silence: [] })
})

for (const [why, name] of [
  ['whose clock runs ahead for a moment', 'stalled-times.mkv'],
  ['that its decoder hands out late', 'late-wma.mkv'],
  ['in packets of 2.5 ms', 'short-opus.mkv'],
  ['whose packets do not say how long they last', 'opus.nut'],
  ['whose last packet has a wrong time', 'wrong-end.mkv'],
]) {
  test(`sound ${why} gets no silence`, async ({ page }) => {
    await open(page)
    expect(await page.evaluate((name) => window.harness.heard(name), name)).toEqual({ seconds: expect.closeTo(10, 0), silence: [] })
  })
}

test('another track is heard whose layout and rate are not those of the first', async ({ page }) => {
  await open(page)
  expect(await page.evaluate(() => window.harness.heard('two-layouts.mkv', { track: 2 }))).toEqual({ seconds: expect.closeTo(10, 0), silence: [] })
  const { audio } = await page.evaluate(() => window.harness.timeline('two-layouts.mkv', { track: 2, target: 6, reads: 100 }))
  expect([audio[0], audio.at(-1)]).toEqual([expect.closeTo(6, 1), expect.closeTo(10, 1)])
})

test.describe('sound alone', () => {
  // a caller that only listens has to get the sound of a full remux, every packet at the same time
  for (const [label, name, options, jump = 12] of [
    ['passed through', 'h264-bframes-aac.mkv'],
    ['converted', 'h264-pcm.mkv', {}, 4],
    ['behind a delayed header', 'h264-ac3.mkv', { audioCodecs: ['ac3'] }],
    ['from an mp4', 'h264-aac.mp4'],
    ['from a transport stream, whose clock starts later', 'h264-aac.ts'],
  ]) {
    test(`matches the sound of a full remux, ${label}`, async ({ page }) => {
      await open(page)
      for (const target of [undefined, jump]) {
        const [full, alone] = await page.evaluate(async ([name, options]) => [
          await window.harness.timeline(name, options),
          await window.harness.timeline(name, { ...options, video: 'none' }),
        ], [name, { ...options, target, reads: 100 }])
        expect(alone.tracks).toEqual(['audio'])
        expect(alone.video).toEqual([])
        expect(alone.output).toMatchObject({ mimeType: 'audio/mp4', videoMimeType: '', audioMimeType: full.output.audioMimeType })
        expect(alone.timestampOffset).toBe(full.timestampOffset)
        expect(full.audio.length, 'not enough sound to judge').toBeGreaterThan(200)
        expect(alone.audio).toEqual(full.audio)
        expect(alone.audioStart).toBe(full.audioStart)
      }
    })
  }

  test('comes in short fragments first, then in long ones', async ({ page }) => {
    await open(page)
    const { durations } = await page.evaluate(() => window.harness.timeline('h264-aac.mkv', { reads: 100, video: 'none' }))
    for (const duration of durations.slice(0, 10)) expect(duration).toBeCloseTo(1, 1)
    expect(Math.max(...durations)).toBeCloseTo(10, 1)
    // 60 s: 12 of them short, the other 48 in five
    expect(durations.length).toBeLessThan(20)
  })

  test('needs a sound mp4 can carry or this build can decode, not such a video', async ({ page }) => {
    await open(page)
    const result = await page.evaluate(async () => {
      const refused = async (task) => { try { await task(); return 'nothing was refused' } catch (error) { return error.message } }
      const theora = await window.harness.timeline('theora-vorbis.ogv', { reads: 4, video: 'none' })
      const film = await window.harness.software('h264-aac.mkv', { video: 'none' })
      try {
        await film.init()
        return {
          theora: { tracks: theora.tracks, packets: theora.audio.length },
          silent: await refused(() => window.harness.timeline('mpeg2-only.mkv', { video: 'none' })),
          keyframe: await refused(() => film.readKeyframe(6)),
          pictures: await refused(() => film.readVideo()),
        }
      } finally { await film.destroy() }
    })
    expect(result.theora.tracks).toEqual(['audio'])
    expect(result.theora.packets).toBeGreaterThan(100)
    expect(result.silent).toContain('No playable audio track')
    expect(result.keyframe).toContain('makeThumbnailer')
    expect(result.pictures).toContain("video: 'software'")
  })
})

test.describe('a song', () => {
  const song = (page, name, targets, options) =>
    page.evaluate(([name, targets, options]) => window.harness.song(name, targets, options), [name, targets, options])
  const seconds = (from, to = 12) => Array.from({ length: to - from }, (_, i) => from + i)
  /** the seconds that are heard, each at its time, or `delay` ms after it */
  const heard = ({ beeps }, delay = 0) => beeps.map(([second, late]) => Math.abs(late - delay) < 10 ? second : `${second}, ${late} ms late`)

  // each stands for the formats that FFmpeg reads as it reads this one, as scripts/fixtures.mjs says
  for (const [name, { length = 12, first = 0, delay } = {}] of [
    ['song.m4a'], ['song.flac'], ['song.mp3'], ['song.wv'], ['song.tta'], ['song.ac3'], ['song.aiff'], ['song.wav'], ['song.mka'], ['song.opus'], ['voice-message.mka'],
    ['song.thd', { length: 0 }], ['song.shn', { length: 0 }],
    // an encoder puts something in front of the sound, and these have no place to say so. The last two lose their first beep by it
    ['radio.ts', { delay: 21 }], ['song.ra', { delay: 20, first: 1 }], ['song.wma', { delay: 43, first: 1 }],
  ]) {
    test(`is heard to its end, and from any place in it (${name})`, async ({ page }) => {
      await open(page)
      const { init, whole, jumps: [middle, end, start] } = await song(page, name, [6, 11.9, 0])
      expect(init.info.output).toMatchObject({ mimeType: 'audio/mp4', videoMimeType: '' })
      expect(init.info.input.duration).toBeCloseTo(length, 0)
      expect(whole).toMatchObject({ finished: true, buffered: [[expect.closeTo(0, 0), expect.closeTo(12, 0)]] })
      expect(heard(whole, delay)).toEqual(seconds(first))
      // sound that is copied can begin some seconds earlier
      expect(middle.start).toBeLessThanOrEqual(6)
      expect(heard(middle, delay)).toEqual(expect.arrayContaining([6, 7]))
      expect(heard(middle, delay)).toEqual(seconds(middle.beeps[0][0], middle.beeps.at(-1)[0] + 1))
      expect(end.finished).toBe(true)
      expect(end.start).toBeLessThanOrEqual(11.9)
      expect(heard(start, delay).slice(0, 2)).toEqual(seconds(first, first + 2))
    })
  }

  test('that is converted begins right before the place of a jump', async ({ page }) => {
    await open(page)
    // its frames last a second
    const { jumps } = await song(page, 'song.tta', [5.5, 7.9])
    expect(jumps.map(({ start }) => start)).toEqual([expect.closeTo(5.45, 1), expect.closeTo(7.85, 1)])
  })

  test('converted from 8 kHz keeps the first complete sound after a jump', { tag: '@both' }, async ({ page }) => {
    await open(page)
    const targets = seconds(1)
    const { jumps } = await song(page, 'voice.mp3', targets)
    expect(jumps.map(jump => heard(jump)[0])).toEqual(targets)
    // One 1024-sample frame of lead-in plus one of AAC encoder delay.
    expect(jumps.map(jump => jump.start)).toEqual(targets.map(target => expect.closeTo(target - 0.256, 3)))
  })

  // from which a player guesses how long a film is that does not say so
  test('that is converted names its place in the file', async ({ page }) => {
    await open(page)
    const { places } = await page.evaluate(() => window.harness.timeline('voice.mp3', { video: 'none', reads: 100 }))
    expect(places).toHaveLength(12)
    places.forEach((place, second) => expect(place, `the piece from ${second} s`).toBeCloseTo((second + 0.5) / 12, 1))
  })

  // from an index that FFmpeg misreads, without a time in any packet, and in AC-3 at a rate that no mp4 can name
  for (const name of ['silence.mpc', 'silence.wav', 'silence.ac3']) {
    test(`ends at its time after a jump (${name})`, async ({ page }) => {
      await open(page)
      for (const target of [undefined, 5.5]) {
        const { audio } = await page.evaluate(([name, target]) =>
          window.harness.timeline(name, { video: 'none', audioCodecs: ['aac', 'ac3'], target, reads: 100 }), [name, target])
        expect(audio.at(-1), `from ${target ?? 0} s`).toBeCloseTo(8, 0)
      }
    })
  }

  test('has no picture, and its cover is none', async ({ page }) => {
    await open(page)
    for (const name of ['song.m4a', 'song.flac']) {
      const { init: { videoInfo, indexes, videoExtradata, hasAudio } } = await song(page, name)
      expect({ videoInfo, indexes, bytes: videoExtradata.byteLength ?? 0, hasAudio }).toEqual({ videoInfo: undefined, indexes: [], bytes: 0, hasAudio: true })
    }
  })

  test('that was cut off is heard up to there', async ({ page }) => {
    await open(page)
    // the decoder of Shorten ends such a file with an error
    const { whole } = await song(page, 'song.shn', [], { end: 14_000 })
    expect(whole.finished).toBe(true)
    expect(heard(whole)).toEqual(seconds(0, whole.beeps.length))
    expect(whole.beeps.length).toBeGreaterThan(5)
  })
})

test.describe('thumbnails', () => {
  test('each keyframe decodes to the frame that belongs at that timestamp', { tag: '@both' }, async ({ page }) => {
    await open(page)
    const times = [8, 20, 40]
    const result = await page.evaluate((t) => window.harness.thumbnails('h264-aac.mkv', t), times)

    expect(result.indexCount).toBeGreaterThan(0)
    for (const shot of result.shots) expectFrameAt(shot, shot.t)
    // distinct frames, which is what a hardware decoder repeating frame one destroyed. Compared on the
    // decoded second rather than byte count: two different flat colours can compress to the same size.
    expect(new Set(result.shots.map(s => secondFromRed(s.r))).size).toBe(times.length)
  })

  for (const name of ['reordered.mp4', 'reordered-fragments.mp4', 'reordered-negative.mp4']) {
    test(`each place in the list of keyframes gives its own (${name})`, async ({ page }) => {
      await open(page)
      const { shots } = await page.evaluate((name) => window.harness.thumbnails(name), name)
      expect(shots.map(({ t, r }) => [t.toFixed(1), secondFromRed(r)])).toEqual([0, 2, 4, 6, 8].map((second) => [second.toFixed(1), second]))
    })
  }

  test('the list of keyframes has all of a small film in fragments', async ({ page }) => {
    await open(page)
    const { shots } = await page.evaluate(() => window.harness.thumbnails('recording.mp4'))
    expect(shots.map(({ t, r }) => [Math.round(t * 10) / 10, secondFromRed(r)])).toEqual(Array.from({ length: 24 }, (_, i) => [i, i]))
  })

  // of which only the first fragments are known, and the last. Those of the second one begin between its keyframes
  for (const name of ['recording.mp4', 'recording-short.mp4']) {
    test(`the list of keyframes of a film in fragments ends before the first gap, and each place has its preview (${name})`, async ({ page }) => {
      await open(page)
      const { duration, shots: listed } = await page.evaluate((name) => window.harness.thumbnails(name, undefined, { bufferSize: 65_536 }), name)
      expect(duration).toBeCloseTo(24, 0)
      expect(listed.map(({ t, r }) => [Math.round(t * 10) / 10, secondFromRed(r)])).toEqual(listed.map((_, i) => [i, i]))
      expect(listed.length).toBeLessThan(12)
      // the source fails for the first one
      const { shots: [failed, ...shots] } = await page.evaluate((name) =>
        window.harness.thumbnails(name, [12.5, 12.5, 13.8, 3.2, 15, 23.9], { lost: true, bufferSize: 65_536 }), name)
      expect(failed.error).toContain('Cancelled')
      expect(shots.map(({ r }) => secondFromRed(r))).toEqual([12, 13, 3, 15, 23])
    })
  }

  // one says nothing of the 0.2 s that its pictures are shown after they are decoded, an edit list cuts 9 s from the next, and in the last
  // the first jump tells that some are decoded earlier
  for (const [name, places] of [
    ['reordered-fragments.mp4', [[1.9, 0], [2.1, 2], [7.9, 6]]], ['trimmed.mp4', [[0.9, 0], [5, 10]]], ['recording-middle.mp4', [[12.95, 12]]],
  ]) {
    test(`a place in a film in fragments has the preview of the keyframe before it (${name})`, async ({ page }) => {
      await open(page)
      const { shots } = await page.evaluate(([name, times]) => window.harness.thumbnails(name, times, { bufferSize: 65_536 }), [name, places.map(([time]) => time)])
      expect(shots.map(({ t, r }) => [t, secondFromRed(r)])).toEqual(places)
    })
  }

  test('the list of keyframes has all of a film in one piece, however far apart', async ({ page }) => {
    await open(page)
    const { shots } = await page.evaluate(() => window.harness.thumbnails('slides.mp4'))
    expect(shots.map(({ t, r }) => [Math.round(t), secondFromRed(r)])).toEqual([0, 12, 24, 36].map((second) => [second, second]))
  })

  test('the list of keyframes has none that a trimmed film hides', async ({ page }) => {
    await open(page)
    const { shots } = await page.evaluate(() => window.harness.thumbnails('trimmed-index.mp4'))
    expect(shots.map(({ r }) => secondFromRed(r))).toEqual([10])
  })

  // hevc is never offered with prefer-software, so WebCodecs would hand back a hardware decoder that
  // returns the first frame of the file for every timestamp. libav decodes it correctly instead.
  test('hevc keyframes are distinct and correct', async ({ page }) => {
    await open(page)
    const times = [6, 14, 24]
    const result = await page.evaluate((t) => window.harness.thumbnails('hevc10-aac.mkv', t), times)

    for (const shot of result.shots) expectFrameAt(shot, shot.t)
    expect(new Set(result.shots.map(s => secondFromRed(s.r))).size).toBe(times.length)
  })

  // 0, 100, 203 and 1000 nits, which read 0, 130, 148 and 192 when nothing converts them. A preview has to look like the
  // film, so where the browser converts HDR its own curve is the right one: Chromium puts 203 nits at 187.
  const HDR_BANDS = [0.125, 0.375, 0.625, 0.875]
  const expectBands = (shot, values) => {
    expect(shot.error).toBeUndefined()
    for (const [i, value] of values.entries()) {
      for (const channel of shot.pixels[i]) expect(Math.abs(channel - value), `band ${i} is ${shot.pixels[i]}`).toBeLessThanOrEqual(5)
    }
  }
  for (const name of ['hevc-container-pq.mkv', 'vp9-pq.webm', 'av1-pq.webm']) {
    test(`an HDR keyframe looks like the browser shows the film: ${name}`, async ({ page }) => {
      await open(page)
      const { shots } = await page.evaluate(([n, row]) => window.harness.thumbnails(n, [2], { row }), [name, HDR_BANDS])
      expectBands(shots[0], [0, 136, 187, 254])
    })
  }

  // Firefox draws the codes as they are, and a browser without VideoFrame cannot be asked: BT.2390 puts 203 nits at 229
  test('an HDR keyframe is converted here where the browser does not', async ({ page }) => {
    await open(page)
    const { shots } = await page.evaluate(
      (row) => window.harness.thumbnails('hevc-pq-phone.mp4', [1], { row, workerUrl: '/no-webcodecs-worker.js' }), HDR_BANDS,
    )
    expectBands(shots[0], [0, 187, 229, 255])
  })

  test('an HDR file opens, and gets converted previews, where VideoFrame does not know the HDR names', async ({ page }) => {
    await open(page)
    const workerUrl = '/old-videoframe-worker.js'
    const film = await page.evaluate((url) => window.harness.remux('hevc-pq.mkv', { workerUrl: url }), workerUrl)
    expect(film.segments.length).toBeGreaterThan(0)
    const preview = async (name) => (await page.evaluate(
      ([n, row, url]) => window.harness.thumbnails(n, [2], { row, workerUrl: url }), [name, HDR_BANDS, workerUrl],
    )).shots[0]
    expectBands(await preview('hevc-pq.mkv'), [0, 187, 229, 255])
    // as in Safari 26, which leaves a frame tagged here alone and converts those of its own decoder
    expectBands(await preview('av1-pq.webm'), [0, 136, 187, 254])
  })

  // the last one is decoded by the browser, the others by libav
  for (const name of ['hevc-709.mkv', 'hevc-untagged.mkv', 'rgb.nut', 'palette.avi', 'h264-untagged.mkv']) {
    test(`a keyframe keeps its colours: ${name}`, async ({ page }) => {
      await open(page)
      const { shots: [shot] } = await page.evaluate((n) => window.harness.thumbnails(n, [2]), name)
      expect(shot.error).toBeUndefined()
      for (const [channel, value] of [['r', 200], ['g', 40], ['b', 40]]) {
        expect(Math.abs(shot[channel] - value), `${channel} is ${shot[channel]}`).toBeLessThanOrEqual(5)
      }
    })
  }

  // as large as fits the 355x200 of a 16:9 film
  for (const [name, film, width, height, quarters] of [
    ['mirrored.mp4', '4:3', 267, 200, 'red lime blue yellow'],
    ['container-shape.webm', '2.4:1 in pixels that are not square', 355, 148, 'red lime blue yellow'],
    ['phone.mp4', 'upright, stored on its side', 113, 200, 'lime blue yellow red'],
  ]) {
    test(`a preview shows the whole film as it is shown (${film})`, async ({ page }) => {
      await open(page)
      // decoded by WebCodecs, then by libav
      for (const workerUrl of [undefined, '/no-webcodecs-worker.js']) {
        const { shots } = await page.evaluate(([n, url]) => window.harness.thumbnails(n, [1], { workerUrl: url }), [name, workerUrl])
        expect(shots[0]).toMatchObject({ width, height, quarters })
      }
    })
  }

  test('the thumbnailer and the remuxer produce the same frames', async ({ page }) => {
    await open(page)
    const times = [8, 20]
    const viaThumbnailer = await page.evaluate((t) => window.harness.thumbnails('h264-aac.mkv', t), times)
    const viaRemuxer = await page.evaluate((t) => window.harness.thumbnails('h264-aac.mkv', t, { viaRemuxer: true }), times)
    expect(viaThumbnailer.shots.map(s => secondFromRed(s.r))).toEqual(viaRemuxer.shots.map(s => secondFromRed(s.r)))
    expect(viaThumbnailer.shots.map(s => s.bytes)).toEqual(viaRemuxer.shots.map(s => s.bytes))
  })
})

test('the Asyncify build produces the same bytes as the JSPI build', async ({ page }) => {
  await open(page)
  const [jspi, asyncify] = await page.evaluate(() => Promise.all([undefined, '/no-jspi-worker.js'].map((workerUrl) =>
    window.harness.remux('h264-aac.mkv', { workerUrl }))))
  expect(asyncify).toEqual(jspi)
})

test.describe('without WebCodecs', () => {
  const workerUrl = '/no-webcodecs-worker.js'

  // building a VideoDecoder eagerly in makeRemuxer took PLAYBACK down on Firefox for Android, for a
  // thumbnail feature playback never used
  test('playback is unaffected when WebCodecs is missing', async ({ page }) => {
    await open(page)
    const withCodecs = await page.evaluate(() => window.harness.remux('h264-aac.mkv'))
    const without = await page.evaluate((url) => window.harness.remux('h264-aac.mkv', { workerUrl: url }), workerUrl)

    expect(without.initBytes).toBe(withCodecs.initBytes)
    expect(without.segments.map(s => s.bytes)).toEqual(withCodecs.segments.map(s => s.bytes))
  })
})

test.describe('a worker that fails', () => {
  const broken = expect.stringContaining('broken')

  test('is the error of the call that starts it, and is ended', async ({ page }) => {
    await open(page)
    const errors = await page.evaluate(() => {
      const broken = URL.createObjectURL(new Blob(['throw new Error("broken")'], { type: 'text/javascript' }))
      return Promise.all([
        ...['/missing.js', broken].flatMap((workerUrl) => [
          window.harness.software('h264-aac.mkv', { workerUrl }),
          window.harness.thumbnails('h264-aac.mkv', [2], { workerUrl }),
        ]),
        window.harness.software('h264-aac.mkv', { publicPath: '/missing/' }),
      ].map(window.harness.failure))
    })
    const missing = expect.stringContaining('/missing.js')
    expect(errors).toEqual([missing, missing, broken, broken, expect.stringContaining('wasm')])
    await expect.poll(() => page.workers().length).toBe(0)
  })

  test('closes the input port when Wasm construction rejects', async ({ page }) => {
    await open(page)
    const closed = await page.evaluate(async () => {
      const original = window.MessageChannel
      let input, stopped = false
      window.MessageChannel = class extends original {
        constructor() {
          super()
          if (input) return
          input = this.port1
          const close = input.close.bind(input)
          input.close = () => { stopped = true; close() }
        }
      }
      try {
        const error = await window.harness.failure(window.harness.software('h264-aac.mkv', { publicPath: '/missing/' }))
        return { error, stopped }
      } finally { window.MessageChannel = original }
    })
    expect(closed.error).toContain('wasm')
    expect(closed.stopped).toBe(true)
  })

  test('later is the error of the calls that wait for it', async ({ page }) => {
    await open(page)
    const errors = await page.evaluate(async () => {
      const { failure } = window.harness
      const workerUrl = URL.createObjectURL(new Blob([
        `import '${location.origin}/build/worker.js'; new BroadcastChannel('break').onmessage = () => { throw new Error('broken') }`,
      ], { type: 'text/javascript' }))
      const film = await window.harness.software('h264-aac.mkv', {
        workerUrl,
        publicPath: `${location.origin}/build/`,
        read: () => { new BroadcastChannel('break').postMessage(null); return new Promise(() => {}) },
      })
      const errors = await Promise.all([film.init(), film.read()].map(failure))
      return [...errors, await failure(film.destroy())]
    })
    expect(errors).toEqual([broken, broken, 'no error'])
  })

  test('or is done gets no more calls', async ({ page }) => {
    await open(page)
    expect(await page.evaluate(async () => {
      const { failure } = window.harness
      const { postMessage } = Worker.prototype
      let messages = 0
      Worker.prototype.postMessage = function (...message) { messages++; return postMessage.apply(this, message) }
      const workerUrl = URL.createObjectURL(new Blob(['setTimeout(() => { throw new Error("broken") }, 100)'], { type: 'text/javascript' }))
      const failed = await failure(window.harness.software('h264-aac.mkv', { workerUrl }))
      const film = await window.harness.software('two-layouts.mkv')
      await film.init()
      await film.destroy()
      const asked = messages
      const late = await failure(film.setAudioStreamIndex(2))
      // it looks for its worker about once a second
      await new Promise((resolve) => setTimeout(resolve, 1_200))
      return { failed, late, messages: messages - asked }
    })).toEqual({ failed: broken, late: expect.stringContaining('closed'), messages: 0 })
  })
})

test.describe('byte offsets', () => {
  test('MP4 sample sizes survive a split read in both stsz and compact stz2', { tag: '@both' }, async ({ page }) => {
    await open(page)
    const results = await page.evaluate(async () => {
      const name = 'h264-aac.mp4'
      const input = await (await fetch('/media?name=' + name)).arrayBuffer()
      const text = new TextDecoder('latin1').decode(input)
      const view = new DataView(input)
      const tag = (at, type) => new Uint8Array(input, at, 4).set(new TextEncoder().encode(type))
      // This fixture stores each picture in its own chunk. Hide the audio track so mdat is just the video bytes.
      tag(text.lastIndexOf('trak'), 'free')
      const moov = text.lastIndexOf('moov')
      const sizes = text.indexOf('stsz', moov) + 16
      const offsets = text.indexOf('stco', sizes) + 12
      const count = view.getUint32(sizes - 4)
      if (count !== 300 || view.getUint32(offsets - 4) !== count) throw new Error('Expected one chunk per picture')
      const pos = i => view.getUint32(offsets + i * 4)
      const lengths = Array.from({ length: count }, (_, i) => view.getUint32(sizes + i * 4))
      const expected = lengths.map((n, i) => new Uint8Array(input, pos(i), n))
      const remux = async () => {
        const split = sizes + 1
        let resumed = false
        const film = await window.harness.software(name, {
          video: 'passthrough', bufferSize: 8192,
          read: async (offset, size) => {
            if (offset === split) resumed = true
            return input.slice(offset, offset < split ? Math.min(offset + size, split) : offset + size)
          },
        })
        try {
          const { data, indexes, timestampOffset } = await film.init()
          const state = {
            tracks: new Map(), defaults: new Map(), editLists: 0,
            samples: { video: [], audio: [] }, videoFragments: [], videoPackets: [],
          }
          window.harness.readMp4(state, data, true)
          for (let call = 0; call < 60; call++) {
            const { data, finished } = await film.read()
            window.harness.readMp4(state, data, true)
            if (!finished) continue
            return {
              resumed,
              keys: indexes.map(({ index, pos: at }) => at === pos(index) ? index : -1),
              count: state.videoPackets.length,
              mismatch: state.videoPackets.findIndex((bytes, i) =>
                Math.round((state.samples.video[i] + timestampOffset) * 90_000) !== i * 9_000 ||
                bytes.length !== expected[i]?.length ||
                bytes.some((v, j) => v !== expected[i][j])),
            }
          }
          throw new Error('Missing end of MP4')
        } finally { await film.destroy() }
      }
      const stsz = await remux()
      // Fit the 16-bit table and a free box in the original space, keeping every chunk at its original offset.
      view.setUint32(sizes - 20, 20 + count * 2)
      tag(sizes - 16, 'stz2')
      view.setUint32(sizes - 8, 16)
      lengths.forEach((n, i) => view.setUint16(sizes + i * 2, n))
      view.setUint32(sizes + count * 2, count * 2)
      tag(sizes + count * 2 + 4, 'free')
      return { stsz, stz2: await remux() }
    })
    const expected = { resumed: true, keys: Array.from({ length: 15 }, (_, i) => i * 20), count: 300, mismatch: -1 }
    expect(results).toEqual({ stsz: expected, stz2: expected })
  })

  test('the last MP4 picture is visible only if the edit extends past its timestamp', { tag: '@both' }, async ({ page }) => {
    await open(page)
    const ends = await page.evaluate(async () => {
      const name = 'h264-aac.mp4'
      const input = await (await fetch('/media?name=' + name)).arrayBuffer()
      const text = new TextDecoder('latin1').decode(input)
      const view = new DataView(input)
      const moov = text.lastIndexOf('moov')
      const scale = view.getUint32(text.indexOf('mvhd', moov) + 16)
      const edit = text.indexOf('elst', moov) + 12
      if (!scale || view.getUint32(edit) !== 30 * scale) throw new Error('Expected one full-length video edit')
      const lastGroup = async ms => {
        view.setUint32(edit, Math.round(ms * scale / 1000))
        const read = async (offset, size) => input.slice(offset, offset + size)
        const { pictures } = await window.harness.follow(name, { read, seek: 28 })
        return pictures.map(p => p.ptsMs)
      }
      return [await lastGroup(29_900), await lastGroup(29_901)]
    })
    const group = Array.from({ length: 20 }, (_, i) => 28_000 + i * 100)
    expect(ends).toEqual([group.slice(0, -1), group])
  })

  test('the header survives heap growth while returning a dense index', { tag: '@both' }, async ({ page }) => {
    await open(page)
    const result = await page.evaluate(async () => {
      const film = await window.harness.software('dense-index.mp4', { video: 'passthrough', bufferSize: 7_500_000 })
      try {
        const { data, indexes } = await film.init()
        return {
          boxes: window.harness.topBoxes(data), count: indexes.length,
          last: indexes.at(-1), first: indexes[0],
        }
      } finally { await film.destroy() }
    })
    expect(result.boxes).toEqual(['ftyp', 'moov'])
    expect(result.count).toBe(300_000)
    expect(result.first).toMatchObject({ index: 0, timestamp: 0 })
    expect(result.last.index).toBe(299_999)
    expect(result.last.timestamp).toBeCloseTo(299_999 / 24, 4)
    expect(result.last.pos).toBeGreaterThan(result.first.pos)
  })

  test('index positions increase and stay inside the file', async ({ page }) => {
    await open(page)
    const result = await page.evaluate(() => window.harness.indexes('h264-aac.mkv'))
    expect(result.backwards).toBe(0)
    expect(result.maxPos).toBeLessThanOrEqual(result.length)
  })

  // Index::pos was 32 bits, so every keyframe past 4 GB reported a position about 4 GB too low
  test('positions do not wrap above 4 GB', async ({ page }) => {
    test.skip(!LARGE, 'set LIBAV_LARGE_FIXTURE=1 to build the >4 GB fixture')
    test.setTimeout(300_000)
    await open(page)
    const result = await page.evaluate(() => window.harness.indexes('raw-large.mkv'))

    expect(result.length).toBeGreaterThan(2 ** 32)
    expect(result.backwards).toBe(0)
    expect(result.maxPos).toBeGreaterThan(2 ** 32)
    expect(result.maxPos).toBeLessThanOrEqual(result.length)
  })
})

/*
 * fkn.app serves every app's same-origin responses with this policy (fkn-client `sandbox/src/shared/tenant.ts`),
 * the worker script included, and a same-origin worker takes its policy from its own response. embind's
 * default invokers are compiled with `new Function`, which the policy refuses; the Makefile's
 * `DYNAMIC_EXECUTION=0` is what keeps them out.
 */
const TENANT_CSP = "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'none'; base-uri 'self'"

test.describe('under a content security policy', () => {
  test('the worker remuxes and thumbnails without unsafe-eval', { tag: '@both' }, async ({ page }) => {
    await page.route('**/*', async (route) => {
      const response = await route.fetch()
      await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': TENANT_CSP } })
    })
    await open(page)

    const probe = await page.evaluate(() => new Promise((done) => {
      const worker = new Worker('/eval-probe-worker.js')
      worker.onmessage = (event) => { worker.terminate(); done(event.data) }
    }))
    expect(probe, 'the policy did not reach a same-origin worker, so this test proves nothing').toBe('EvalError')

    const remuxed = await page.evaluate(() => window.harness.remux('h264-aac.mkv'))
    expect(remuxed.videoMimeType).toMatch(/^avc1\./)
    expect(remuxed.segments[0].bytes).toBeGreaterThan(0)

    const thumbnails = await page.evaluate(() => window.harness.thumbnails('h264-aac.mkv', [20]))
    expectFrameAt(thumbnails.shots[0], 20)
  })
})

// Whatever real files the owner dropped in fixtures/local. Empty in CI, and never committed, so wild
// coverage costs nothing in the repo. These assert only what must hold for ANY file.
test.describe('local files', () => {
  test('every local fixture opens, remuxes and thumbnails', async ({ page }) => {
    const local = await localFixtures()
    test.skip(local.length === 0, 'drop real files in fixtures/local to run this')
    test.setTimeout(120_000 * local.length)
    await open(page)

    for (const fixture of local) {
      const remuxed = await page.evaluate((name) => window.harness.remux(name), fixture.name)
      expect(remuxed.videoMimeType, `${fixture.name} produced no video codec`).toBeTruthy()
      expect(remuxed.segments[0].bytes, `${fixture.name} produced no data`).toBeGreaterThan(0)

      const indexes = await page.evaluate((name) => window.harness.indexes(name), fixture.name)
      expect(indexes.backwards, `${fixture.name} index positions went backwards`).toBe(0)
      expect(indexes.maxPos, `${fixture.name} index position past end of file`).toBeLessThanOrEqual(indexes.length)
    }
  })
})
