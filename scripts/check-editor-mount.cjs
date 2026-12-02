// Renders the EDIT JOB window in a real page and reports whether it drew.
//
// The rest of the suite checks arithmetic and pixels; this checks that the window renders at all,
// which is the one thing none of them could see. It bundles a tiny entry that mounts EditJobApp with
// a stubbed bridge, feeds it a task, and reports what ended up in the DOM: the waiting message before
// the task arrives, and the editor after it. A hook called a different number of times on different
// renders throws inside React, the subtree is unmounted, and both of those come back wrong.
//
// Run with `npm run check-mount`. React is bundled in its DEVELOPMENT build on purpose: it is this
// harness's job to say what is wrong when the window does not draw, and the development build says
// it in words where the production one only throws.
const { app, BrowserWindow, protocol } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFileSync } = require('node:child_process')
const { Readable } = require('node:stream')

// The app's own media scheme, registered the way the app registers it, so a <video> pointed at a real file
// through `mediaUrl` actually decodes one. Without this the monitor's element never loads, never measures its
// picture, and the framing it draws can only be guessed at — which is exactly the path a repeated source is
// reported broken on.
protocol.registerSchemesAsPrivileged([{ scheme: 'stitch-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true } }])

/** One `bytes=start-end` range, or null when the request asks for the whole file. */
const byteRange = (header, size) => {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || ''))
  if (!match) return null
  const start = match[1] ? Number(match[1]) : 0
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return start <= end && start < size ? { start, end } : null
}

const runFfmpeg = (args) => execFileSync('ffmpeg', args, { stdio: 'pipe' })

const root = path.join(__dirname, '..')
const entry = path.join(__dirname, 'editorMountEntry.tsx')
const bundle = path.join(__dirname, '.editor-mount.js')
const cssPath = path.join(root, 'dist', 'assets')

execFileSync(path.join(root, 'node_modules', '.bin', 'esbuild'), [entry, '--bundle', '--format=iife', '--platform=browser', '--jsx=automatic', '--loader:.css=empty', '--define:process.env.NODE_ENV="development"', `--outfile=${bundle}`, '--log-level=warning'], { stdio: 'inherit' })

// The built stylesheet, so the render is laid out as the app lays it out rather than as an unstyled
// page. Its name carries a hash, so it is found rather than assumed.
const css = fs.existsSync(cssPath)
  ? fs.readdirSync(cssPath).find((name) => name.endsWith('.css'))
  : undefined
const style = css ? `<link rel="stylesheet" href="${path.join(cssPath, css)}">` : ''

/**
 * A real clip for the monitor to decode.
 *
 * The framing the monitor draws is measured against the picture the element LOADED, and the second copy of one
 * file is precisely the case where the element never reloads — so a size filed under the first clip reads as
 * unknown to the second and its crop cannot be drawn. A stub element that never loads cannot tell those two
 * apart, so the file is real and the app's own media scheme serves it.
 */
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-up-mount-'))
const clipFixture = path.join(fixtureDir, 'clip.mp4')
runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25:duration=12', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-an', clipFixture])

// A second fixture that CARRIES a soundtrack, for the embedded-audio controls: those are offered only where
// a source really has an audio stream, so a silent fixture could not drive them at all.
const clipAudioFixture = path.join(fixtureDir, 'clip-audio.mp4')
runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=12', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clipAudioFixture])

// A plain SOUND file, for the per-clip level the PROPERTIES panel offers on an audio source.
const soundFixture = path.join(fixtureDir, 'sound.wav')
runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12', '-c:a', 'pcm_s16le', soundFixture])

const htmlPath = path.join(__dirname, '.editor-mount.html')
fs.writeFileSync(htmlPath, `<!doctype html><html><head><meta charset="utf-8">${style}</head><body><script>window.__clipFixture = ${JSON.stringify(clipFixture)}</script><script>window.__clipAudioFixture = ${JSON.stringify(clipAudioFixture)}</script><script>window.__soundFixture = ${JSON.stringify(soundFixture)}</script><script>${fs.readFileSync(bundle, 'utf8')}</script></body></html>`, 'utf8')

app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  // The media the monitor is pointed at, served the way the app serves it: a real file with a range handler, so
  // the element decodes it and reports its own size — which is what the framing is measured against.
  protocol.handle('stitch-media', async (request) => {
    const target = new URL(request.url).searchParams.get('path')
    if (!target || !path.isAbsolute(target)) return new Response('Missing media path', { status: 400 })
    let size
    try { size = fs.statSync(target).size } catch { return new Response('Not found', { status: 404 }) }
    const range = byteRange(request.headers.get('Range'), size)
    if (range) {
      return new Response(Readable.toWeb(fs.createReadStream(target, { start: range.start, end: range.end })), { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(range.end - range.start + 1), 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Accept-Ranges': 'bytes' } })
    }
    return new Response(Readable.toWeb(fs.createReadStream(target)), { status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(size), 'Accept-Ranges': 'bytes' } })
  })
  const win = new BrowserWindow({ width: 1320, height: 840, show: false })
  await win.loadFile(htmlPath)
  // The mounts are on timers of their own, so this waits for the page to say it is finished rather
  // than for a fixed figure that would have to be raised whenever the render does more work. The cap is
  // only a safety net for a drive that HANGS: it is set well above what the drive takes, and grows with
  // it — the TRACK OUTPUT checks mount four more jobs than the drive used to, so it is a hundred and fifty
  // seconds rather than ninety.
  const deadline = Date.now() + 150000
  let done = false
  while (!done && Date.now() < deadline) {
    done = await win.webContents.executeJavaScript('Boolean(window.__MOUNT_DONE)')
    if (!done) await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const result = await win.webContents.executeJavaScript('window.__MOUNT_RESULT')
  const rendered = result && result.rendered
  const audio = result && result.audio
  const problems = []
  if (!result) problems.push('the page never reported anything')
  else {
    if (!result.waiting) problems.push('the waiting state before a task drew nothing at all')
    if (!done) problems.push('the render after the task never finished')
    if (!rendered || !rendered.header) problems.push('the editor header was not drawn')
    if (!rendered || !rendered.timeline) problems.push('the timeline was not drawn')
    if (!rendered || !rendered.monitor) problems.push('the monitor was not drawn')
    if (!rendered || !rendered.settings) problems.push('the export settings were not drawn')
    if (!rendered || rendered.clips < 1) problems.push('the timeline drew no clip for its one source')
    // THE PRESET LIST, which belongs to the FORMAT. The list must be the container's own — the table the
    // encoder's own codecs come from — and the row that used to be called VIDEO CODEC must be gone.
    const preset = rendered && rendered.preset
    if (!preset) problems.push('the export settings said nothing about the codec list')
    else {
      if (preset.videoCodecField) problems.push('a VIDEO CODEC field is still drawn, so the rename did not happen')
      if (preset.name !== 'P') problems.push(`the preset's own name reads ${JSON.stringify(preset.name)} rather than P`)
      if (preset.value !== 'h264') problems.push(`an h264 mp4 job stands on preset ${JSON.stringify(preset.value)} rather than h264`)
      if (!preset.options.includes('h264')) problems.push(`the mp4 preset list offers no h264: ${JSON.stringify(preset.options)}`)
      // The two that must NOT be there: a container's list is its own, which is the whole of the fix.
      if (preset.options.includes('dxv')) problems.push('the mp4 preset list offers DXV, which an mp4 cannot hold')
      if (preset.options.some((value) => String(value).startsWith('prores'))) problems.push('the mp4 preset list offers ProRes, which an mp4 cannot hold')
      if (preset.options.some((value) => value === 'mpeg4' || value === 'qtrle')) problems.push('the mp4 preset list offers a QuickTime-only codec')
    }
    // WHAT THE TRANSPORT SAYS, and where it says it. The block of detail under the monitor is gone and the
    // state is carried by the play/pause glyph alone, so the readout's ABSENCE is asserted and an idle transport
    // must name itself Play. The speed dropdown beside the transport must stay gone too.
    const transport = rendered && rendered.transport
    if (!transport) problems.push('the monitor said nothing about what the transport was doing')
    else {
      if (!transport.readout) problems.push('the detail readout under the monitor is still drawn')
      if (transport.playLabel !== 'Play') problems.push(`an idle transport's play/pause button names itself ${JSON.stringify(transport.playLabel)} rather than Play`)
      if (String(transport.rate).trim() !== '1x') problems.push(`an idle transport reads ${JSON.stringify(transport.rate)} rather than the speed it is watched at`)
      if (transport.speedSelector) problems.push('the preview speed dropdown is still drawn under the monitor')
    }
    // THE PREVIEW'S CHROME: no detail lines under the picture, the file's shape on the clip instead, and the zoom
    // as an icon button in the monitor's own corner with its scale written beside it.
    const chrome = result.previewChrome
    if (!chrome) problems.push('the preview reported nothing about its own chrome')
    else {
      if (chrome.detailLines !== 0) problems.push(`the monitor still draws ${chrome.detailLines} detail line(s) under the picture`)
      if (!/\d+x\d+/.test(String(chrome.clipDetail)) || !/\d+ FPS/.test(String(chrome.clipDetail))) problems.push(`a clip's DETAIL line does not carry the file's shape: ${JSON.stringify(chrome.clipDetail)}`)
      if (/\d+ FPS/.test(String(chrome.clipName))) problems.push(`the file's shape is still on the clip's NAME line: ${JSON.stringify(chrome.clipName)}`)
      if (!chrome.zoomInDock) problems.push('the zoom control is not in the monitor\u2019s own corner')
      if (!String(chrome.zoomLabel).trim()) problems.push('the zoom control shows no scale beside its button')
      if ((chrome.zoomOptions || []).map((label) => String(label).trim()).includes('FIT')) problems.push(`the zoom list still offers FIT: ${JSON.stringify(chrome.zoomOptions)}`)
    }
    // THE MONITOR'S SPEED WHEEL IS INCREMENTAL: a nudge must not move it, a deliberate scroll must.
    const wheel = result.speedWheel
    if (!wheel) problems.push('the monitor\u2019s speed wheel reported nothing')
    else {
      if (wheel.afterNudge !== wheel.atRest) problems.push(`a two-pixel nudge moved the watch speed from ${wheel.atRest} to ${wheel.afterNudge}, so the wheel is not incremental`)
      if (wheel.afterScroll === wheel.atRest) problems.push('a deliberate wheel scroll did not move the watch speed at all')
    }
    // THE TRANSPORT'S FIGURE SHOWS THE REAL RATE OF A SCRUB, and returns to the resting figure once it settles.
    const scrubReadout = result.scrubReadout
    if (!scrubReadout) problems.push('the transport reported nothing about its figure during a scrub')
    else {
      if (scrubReadout.scrubbing === scrubReadout.rest) problems.push(`a wheel scrub left the transport figure at ${JSON.stringify(scrubReadout.rest)}, so the real rate is not shown`)
      if (scrubReadout.settled !== scrubReadout.rest) problems.push(`the transport figure stayed at ${JSON.stringify(scrubReadout.settled)} after the scrub settled rather than returning to ${JSON.stringify(scrubReadout.rest)}`)
    }
    // THE ZOOM PANEL'S OWN BOXES: the list reads, the CUSTOM field is compact, and the control is INSET from the
    // monitor's corner rather than jammed into it.
    const zoom = result.zoomPanel
    if (!zoom) problems.push('the zoom panel reported nothing about its own boxes')
    else {
      // FLUSH in the monitor's own corner: the dock's own offsets are 0, and it stands no measurable distance in.
      if (String(zoom.dockLeft) !== '0px' || String(zoom.dockBottom) !== '0px') problems.push(`the zoom control's own offsets are left ${zoom.dockLeft} / bottom ${zoom.dockBottom} rather than flush at 0px`)
      if (!(Number(zoom.fromLeft) <= 1 && Number(zoom.fromBottom) <= 1)) problems.push(`the zoom control stands ${zoom.fromLeft}px in and ${zoom.fromBottom}px up rather than in the monitor's corner`)
      // AND ITS SCALE AUTO-HIDES: absent at rest, up when the control is in hand.
      if (String(zoom.labelAtRest) !== '0') problems.push(`the zoom scale is shown at rest (opacity ${zoom.labelAtRest}) rather than hidden`)
      if (String(zoom.labelOnFocus) !== '1') problems.push(`the zoom scale does not come up when the control is in hand (opacity ${zoom.labelOnFocus})`)
      // THE CUSTOM FIELD AUTO-HIDES WITH THE LABEL, and ENTER leaves the caret out of it.
      if (String(zoom.fieldAtRest) !== '0') problems.push(`the CUSTOM field is shown at rest (opacity ${zoom.fieldAtRest}) rather than hidden`)
      if (String(zoom.fieldOnFocus) !== '1') problems.push(`the CUSTOM field does not come up when it is in hand (opacity ${zoom.fieldOnFocus})`)
      if (zoom.fieldFocusedAfterEnter) problems.push('ENTER left the caret in the CUSTOM field rather than leaving it')
      if (!(Number(zoom.optionCount) >= 5)) problems.push(`the zoom list drew only ${zoom.optionCount} entries`)
      if ((zoom.cropped || []).length) problems.push(`the zoom list crops entries it cannot read: ${JSON.stringify(zoom.cropped)}`)
      if (!(Number(zoom.menuWidth) >= 90)) problems.push(`the zoom menu is only ${zoom.menuWidth}px wide, so its entries are cropped`)
      if (!(Number(zoom.fieldWidth) > 0 && Number(zoom.fieldWidth) <= 64)) problems.push(`the CUSTOM field is ${zoom.fieldWidth}px wide, which is not compact`)
      if (!(Number(zoom.fieldHeight) > 0 && Number(zoom.fieldHeight) <= 26)) problems.push(`the CUSTOM field is ${zoom.fieldHeight}px tall, which is not compact`)
      // The open list must sit ABOVE the timeline's [+] markers, which the dock's own layer used to cap it below.
      if (!(Number(zoom.dockZ) > Number(zoom.markerZ))) problems.push(`the zoom control's layer (z-index ${zoom.dockZ}) does not outrank the timeline's [+] markers (z-index ${zoom.markerZ}), so an open list is painted under them`)
      if (Number(zoom.markersUnderMenu) > 0 && Number(zoom.menuOnTop) !== Number(zoom.markersUnderMenu)) problems.push(`the timeline's [+] markers paint over the open zoom list: ${zoom.menuOnTop} of ${zoom.markersUnderMenu} on top`)
    }
    // THE TRANSPORT'S GLYPHS ARE DRAWN SYMBOLS, not the bracket-and-pipe text they were: the four tokens
    // `[|<]`, `[>]`, `[>|]` and `[||]` are SVG now, so each button is read for its own glyph and for the
    // absence of a bracket-character in its text. The middle button carries PLAY at rest.
    const icons = result.transportIcons
    if (!icons) problems.push('the transport reported nothing about its buttons')
    else {
      if (icons.count !== 3) problems.push(`the transport drew ${icons.count} buttons rather than three`)
      else if (!['prev', 'play', 'next'].every((glyph, index) => icons.glyphs[index] === glyph)) problems.push(`the transport's glyphs are ${JSON.stringify(icons.glyphs)} rather than the step-back, play and step-forward symbols`)
      if ((icons.texts || []).some((text) => String(text).trim() !== '')) problems.push(`the transport buttons still carry labels rather than standing as icons: ${JSON.stringify(icons.texts)}`)
    }
    // THE PREVIEW'S HEADING CARRIES THE OUTPUT SIZE, and no label is drawn over the picture: the size used to
    // sit in a `b` over the frame, where it covered the picture it described. It is the heading's business now,
    // beside what the panel IS, so the heading is read for a bracketed size and the frame for the absence of a
    // label. A monitor with a source that reports no size yet is allowed no bracket — an empty heading is not a
    // fault; a heading with a size AND a label over the picture is.
    const preview = result.preview
    if (!preview) problems.push('the preview reported neither its heading nor its frame label')
    else {
      if (!/^PREVIEW \/\/ ASSEMBLED OUTPUT \(\d+x\d+\)$/.test(String(preview.title))) problems.push(`the preview heading reads ${JSON.stringify(preview.title)} rather than the output size beside it`)
      if (preview.frameLabel) problems.push('a size label is still drawn over the monitor picture')
    }
    // THE GUTTER'S STAMP IS AN EDITABLE FIELD, and typing a timecode into it and pressing ENTER moves the
    // skimmer there. Read as the tag and kind, then as the skimmer's own position before and after: a field that
    // only looked editable would pass the first two and fail the last, so the gesture is the whole of it.
    const stampEditor = result.stampEditor
    if (!stampEditor) problems.push('the timeline gutter reported nothing about its stamp')
    else {
      if (stampEditor.tag !== 'INPUT') problems.push(`the gutter's stamp is a ${JSON.stringify(stampEditor.tag)} rather than an editable field`)
      if (stampEditor.kind !== 'text') problems.push(`the gutter's field is a ${JSON.stringify(stampEditor.kind)} field rather than a formatted text one`)
      // The skimmer must have been somewhere ELSE, or a moved figure could not be told from one that never moved.
      if (!(Math.abs(stampEditor.before - 4) > 0.5)) problems.push(`the skimmer already stood at ${stampEditor.before}s, so typing a timecode could not be told to have moved it`)
      else if (!(Math.abs(stampEditor.after - 4) < 0.2)) problems.push(`typing 00:00:04.00 into the gutter left the skimmer at ${stampEditor.after}s rather than at four seconds`)
      if (stampEditor.focusedAfterEnter) problems.push('ENTER confirmed the timecode but left the caret in the field, so it never left editing mode')
    }
    // THE SIZE ESTIMATE, which is where the report about UNKNOWN came from: a movie job's picture is a CRF
    // delivery codec, and its figure is a bracket rather than the word UNKNOWN.
    if (String(rendered && rendered.summary).includes('UNKNOWN')) problems.push(`the summary of a movie job still says UNKNOWN: ${String(rendered && rendered.summary)}`)
    // THE ONE-STREAM RULE, driven through a click: unchecking the picture leaves a sound-only job, so the
    // window has to hold the sound ON and lock it there. A job with neither stream in it writes nothing,
    // and this is the reading that says the window cannot be put into that state.
    const afterVideoOff = rendered && rendered.afterVideoOff
    if (!afterVideoOff) problems.push('the stream toggles could not be driven, so the one-stream rule is unproven')
    else {
      if (afterVideoOff['EXPORT VIDEO'] && afterVideoOff['EXPORT VIDEO'].checked) problems.push('unchecking EXPORT VIDEO left it checked')
      if (!afterVideoOff['EXPORT AUDIO'] || !afterVideoOff['EXPORT AUDIO'].checked) problems.push('unchecking EXPORT VIDEO left the sound off as well, so the job would write nothing at all')
      if (afterVideoOff['EXPORT AUDIO'] && !afterVideoOff['EXPORT AUDIO'].disabled) problems.push('with the picture off the sound is still choosable, so both streams can be left switched off')
    }
    // THE TRANSPORT'S SCRUBBER, drawn by the window rather than by the platform: a round blue knob on a
    // blue track is the one thing on that panel that is not of the window, so the rule is what is asserted.
    const scrub = result.scrub
    if (!scrub) problems.push('the transport reported nothing about its scrubber')
    else {
      if (!scrub.drawn) problems.push('the transport drew no scrubber at all')
      if (!String(scrub.inputRule && scrub.inputRule.appearance).includes('none')) problems.push(`the scrubber still has the platform's own appearance: ${String(scrub.inputRule && scrub.inputRule.appearance)}`)
      if (!scrub.thumbRule) problems.push('the scrubber has no rule of its own for its handle, so the platform draws a round one')
      else {
        if (!['0', '0px'].includes(String(scrub.thumbRule.borderRadius))) problems.push(`the scrubber's handle is not rectangular: border-radius ${String(scrub.thumbRule.borderRadius)}`)
        if (String(scrub.thumbRule.width) !== '3px') problems.push(`the scrubber's handle is ${String(scrub.thumbRule.width)} wide rather than a thin three`)
        if (String(scrub.thumbRule.height) !== '16px') problems.push(`the scrubber's handle is ${String(scrub.thumbRule.height)} tall rather than the row's own height`)
      }
      if (!String(scrub.trackRule && scrub.trackRule.background).includes('var(--ui-accent)')) problems.push(`the scrubber's track is not drawn in the window's own colours: ${String(scrub.trackRule && scrub.trackRule.background)}`)
    }
    // AND ITS WHEEL, which is the timeline's OWN scrub gesture rather than a second one: a turn on the bar has
    // to move the playhead rather than do nothing. Read as the stamp under the bar, which is what a reader sees
    // move; the bar is turned whichever way has room, since one already at an end can only move the other way.
    const scrubWheel = result.scrubWheel
    if (!scrubWheel) problems.push('the transport reported nothing about its scrubber wheel')
    else if (scrubWheel.disabled) problems.push(`the transport's scrubber was disabled, so its wheel could not be driven`)
    else {
      if (scrubWheel.stampBefore == null || scrubWheel.stampAfter == null) problems.push('the transport reported no stamp to read the scrub by')
      else if (scrubWheel.stampBefore === scrubWheel.stampAfter) problems.push(`a wheel over the transport's bar did not move the playhead: it stayed at ${String(scrubWheel.stampBefore)}`)
    }
    // The picture settings, which are the one part of the settings that is CONDITIONAL. A section that
    // is gated has two ways to be missing and they need different answers, so what is asserted here is
    // both sides of the gate: the inputs the window derived, and what the tab drew with them. If the
    // gate says a picture container and sound-only visuals and the control is still not there, the
    // condition is not what is hiding it.
    if (!audio) problems.push('the audio job reported nothing at all')
    else {
      if (audio.gate.containerShown !== 'mp4') problems.push(`the window was on container ${audio.gate.containerShown} rather than mp4`)
      if (audio.gate.containerKind !== 'picture') problems.push(`mp4 was classified as ${audio.gate.containerKind} rather than a picture container`)
      if (String(audio.gate.visuals) !== 'audio') problems.push(`the job's visuals were classified as ${audio.gate.visuals} rather than sound`)
      if (!audio.pictureSource) problems.push('the picture source control was not drawn for a sound-only job')
      else {
        if (!audio.pictureSource.options.includes('black')) problems.push('the picture source offers no black frame')
        if (!audio.pictureSource.options.includes('visualization')) problems.push('the picture source offers no drawing')
        if (audio.pictureSource.options.includes('still')) problems.push('the picture source offers a still for a job that has none')
        if (audio.pictureSource.value !== 'black') problems.push(`a job that asks for nothing starts on ${audio.pictureSource.value} rather than a black frame`)
      }
      // Choosing the drawing has to bring its own settings out: state without a control is exactly the
      // fault this is here to catch, and it is the SAME fault one level down.
      if (!audio.drawnFields) problems.push('choosing the drawing changed nothing at all')
      else {
        for (const expected of ['TEMPLATE', 'THEME', 'COLOUR', 'BACKGROUND']) {
          if (!audio.drawnFields.some((label) => label.startsWith(expected))) problems.push(`choosing the drawing drew no ${expected} control`)
        }
      }
      // The COLOUR SWATCH, which is where a job that has named no colour shows the one it will be drawn in: the
      // swatch's value is the RESOLVED colour, so an empty box here would mean the theme were not behind it.
      if (audio.colourSwatch !== '#9fbf9a') problems.push(`the colour swatch shows ${String(audio.colourSwatch)} rather than the theme's own green`)
      // THE THEMED DROPDOWNS, which is the whole of the first fix: the window's settings must offer no platform
      // <select> at all, because that is the control whose OPEN list the stylesheet cannot reach — a themed
      // border over the OS's own blue highlight. The count is the fix, so it is asserted as a count.
      if (rendered.nativeSelects !== 0) problems.push(`${rendered.nativeSelects} platform <select> element(s) are still in the window, whose open list cannot be themed`)
      if (!rendered.dropdowns) problems.push('the window drew no themed dropdown at all')
      // And the swatch is the window's own BUTTON with the picker kept out of sight behind it, rather than the
      // wide native colour box it was — the tag and the hidden-input count are what tell the two apart.
      if (audio.colourSwatchTag !== 'BUTTON') problems.push(`the colour swatch is a <${String(audio.colourSwatchTag)}> rather than the window's own button`)
      if (!audio.hiddenColourInputs) problems.push('the colour swatch has no picker behind it to open')
      // The waveform's own count, which defaults to ONE — the downmix that makes the drawing one shape.
      if (!audio.waveforms) problems.push('the waveform was offered no count of how many waveforms it draws')
      else {
        if (String(audio.waveforms.options) !== '1,2') problems.push(`the waveform count offers ${JSON.stringify(audio.waveforms.options)} rather than one or two`)
        if (audio.waveforms.value !== '1') problems.push(`a job that says nothing draws ${audio.waveforms.value} waveforms rather than one`)
      }
      // The palette, which every template reads and which is offered whatever the template is — a colour the
      // job names for itself wins over it, but a job that names none takes its own colour FROM it, so a
      // template without a colour field still has a palette behind it.
      if (!audio.themeOptions) problems.push('the drawing has no palette at all')
      else if (String(audio.themeOptions) !== 'green,amber') problems.push(`the palette offers ${JSON.stringify(audio.themeOptions)} rather than the app's two phosphors`)
      // The waveform's own knobs, which only the two waveforms take.
      if (!audio.drawnToggles) problems.push('the drawing drew no toggles at all')
      else {
        if (!audio.drawnToggles.includes('PROGRESS LINE')) problems.push('the waveform picture was offered no progress line')
        if (audio.drawnToggles.includes('SEGMENTED')) problems.push('the waveform was offered the bars\u2019 own segment control')
        if (audio.drawnToggles.includes('TRUE STEREO')) problems.push('the waveform was offered the scope\u2019s own stereo switch')
      }
      // And the tune actually reaches the encoder. The request carries the RESOLVED palette and knobs, so this
      // is what the export will be drawn with, defaults included — a knob the editor draws and never sends is
      // the same fault as a knob it holds and never draws, one level further along.
      const tuneAsk = audio.drawingStill
      if (tuneAsk) {
        if (tuneAsk.theme !== 'green') problems.push(`the still was asked for theme ${String(tuneAsk.theme)} rather than the app's green`)
        if (tuneAsk.waveScale !== 'lin' || tuneAsk.waveWeight !== 'fill' || tuneAsk.waveChannels !== 1) problems.push(`the still was asked for a waveform of ${String(tuneAsk.waveScale)}/${String(tuneAsk.waveWeight)}/${String(tuneAsk.waveChannels)} waveforms`)
        if (tuneAsk.trueStereo !== false) problems.push(`the still was asked for the scope\u2019s own stereo switch: ${String(tuneAsk.trueStereo)}`)
        if (tuneAsk.segmented !== false) problems.push(`the still was asked for segments it did not ask for: ${String(tuneAsk.segmented)}`)
      }
      if (audio.audioToggles.some((label) => label === 'COVER ART')) problems.push('cover art was offered for a container that holds a picture, not artwork')
      // What the drawing sits on, which is the choice this pass extended. A job with no still in it must not
      // be offered the still as a background, and must be offered the uploaded image.
      if (!audio.background) problems.push('the background control was not drawn for a drawing')
      else {
        if (!audio.background.includes('colour')) problems.push('the background offers no flat colour')
        if (!audio.background.includes('image')) problems.push('the background offers no uploaded image')
        if (audio.background.includes('still')) problems.push('the background offers the still for a job that has none')
      }
      // What the monitor DID ask for. This is the assertion rather than the picture itself on purpose: the
      // bridge here is a stub with no playable media behind it, so the monitor shows its own decode notice
      // and the still never gets a chance to be drawn — a window that could not play and one that was never
      // asked are the same thing to this harness. What CAN be checked is that the monitor asked, and asked
      // for the right thing; that the drawing is what it draws is `check-tail`'s and `verify`'s business.
      const ask = audio.drawingStill
      if (!ask) problems.push('the monitor never asked for a still of the drawing it was showing')
      else {
        if (String(ask.sources) !== '/tmp/track.wav') problems.push(`the monitor's still was drawn from ${JSON.stringify(ask.sources)} rather than the job's own sound`)
        if (ask.template !== 'waveform') problems.push(`the monitor's still was of ${ask.template} rather than the template chosen`)
        if (ask.background !== 'colour') problems.push(`the monitor's still sat on ${ask.background} rather than the background chosen`)
        if (ask.width !== 1920 || ask.height !== 1080) problems.push(`the monitor's still was made at ${ask.width}x${ask.height} rather than the output frame`)
      }
      // The EQ's own knobs, which exist only for the EQ. Choosing it has to bring four controls out and send
      // all four to the encoder: a knob the editor holds but never draws is the same fault one level down.
      if (!audio.eqFields) problems.push('the EQ template could not be chosen at all')
      else {
        for (const expected of ['BAR COUNT', 'AMPLITUDE', 'FREQUENCY', 'SENSITIVITY']) {
          if (!audio.eqFields.some((label) => label.startsWith(expected))) problems.push(`choosing the EQ drew no ${expected} control`)
        }
      }
      // WHAT THE SOUND IS, on the tab that is about the sound, and how many channels it is written as. The
      // facts are a ROW rather than a field — they describe the file rather than offer a choice — and the
      // channel count is a field, offered because this job has sound in it. A job with none is offered none.
      if (!audio.audioRows || !audio.audioRows.some((label) => label.startsWith('SOURCE AUDIO'))) problems.push('the AUDIO tab said nothing about what the source\u2019s own audio is')
      if (!audio.channels) problems.push('the AUDIO tab offered no channel count for a job that has sound in it')
      else {
        if (String(audio.channels.options) !== '0,1,2,6') problems.push(`the channel count offers ${JSON.stringify(audio.channels.options)} rather than SOURCE, MONO, STEREO and 5.1`)
        if (audio.channels.value !== '0') problems.push(`a job that says nothing starts on channel count ${audio.channels.value} rather than the source\u2019s own`)
      }
      // The 5.1 entry is offered PER CODEC: MP3 refuses a 5.1 layout (measured), so its list is one shorter, and
      // switching back to AAC puts it on again.
      if (String(audio.channelsBefore) !== '0,1,2,6') problems.push(`the channel list began as ${JSON.stringify(audio.channelsBefore)} rather than with 5.1 on it`)
      if (String(audio.channelsUnderMp3) !== '0,1,2') problems.push(`switching to MP3 did not take 5.1 off the channel list: ${JSON.stringify(audio.channelsUnderMp3)}`)
      if (String(audio.channelsBackOnAac) !== '0,1,2,6') problems.push(`switching back to AAC did not put 5.1 back: ${JSON.stringify(audio.channelsBackOnAac)}`)
      // And the choice reaches the encoder: SOURCE stores nothing at all rather than a figure, and a figure
      // chosen is the figure sent.
      if (audio.channelsAfterChoosing !== '1') problems.push(`choosing MONO left the field on ${String(audio.channelsAfterChoosing)}`)
      if (audio.appliedChannels !== 1) problems.push(`choosing MONO sent ${String(audio.appliedChannels)} rather than one channel`)
      // The BITRATE ladder, which is a rung or a typed figure rather than a free field — and CUSTOM has to bring
      // the field out, or the only thing it offers is the name of an option.
      if (!audio.bitrate) problems.push('the AUDIO tab offered no bitrate control for a lossy codec')
      else {
        if (String(audio.bitrate.options) !== '0,96,128,160,192,256,320,custom') problems.push(`the bitrate offers ${JSON.stringify(audio.bitrate.options)} rather than the source and the ladder`)
        if (audio.bitrate.value !== '0') problems.push(`a job that says nothing starts on bitrate ${audio.bitrate.value} rather than the source\u2019s own`)
      }
      if (audio.bitrateCustomFieldBefore) problems.push('a typed bitrate was offered before CUSTOM was chosen')
      if (audio.bitrateAfterCustom !== 'custom' || !audio.bitrateCustomField) problems.push(`choosing CUSTOM left the ladder on ${String(audio.bitrateAfterCustom)} with the field ${String(audio.bitrateCustomField)}`)
      // And the picture a sound-only job can be GIVEN, which is the third answer its picture source can be.
      if (!audio.pictureSource || !audio.pictureSource.options.includes('custom')) problems.push('the picture source offered no image of the user\u2019s own')
      if (audio.pictureImageRow !== 'IMAGE') problems.push(`choosing a custom picture drew no image picker (rows: ${JSON.stringify(audio.pictureImageRow)})`)
      if (!String(audio.pictureImageName).includes('chosen.png')) problems.push(`the picked image was not recorded: ${String(audio.pictureImageName)}`)
      if (!String(audio.appliedPictures).includes('visualization')) problems.push(`choosing the drawing never reached the encoder: ${JSON.stringify(audio.appliedPictures)}`)
      if (audio.appliedPicture !== 'custom') problems.push(`choosing a custom picture sent ${String(audio.appliedPicture)}`)
      if (audio.appliedPictureImage !== '/tmp/chosen.png') problems.push(`the picked image was not sent to the encoder: ${String(audio.appliedPictureImage)}`)
      // The segments, which are the bars' own and are one level further along than a field: the LED-panel look.
      if (!audio.eqSegments || !audio.eqSegments.includes('SEGMENTED')) problems.push('the bars were offered no segment control')
      // The SCOPE's own three, and its own canvas. It is the one drawing that is a different shape inside the
      // frame, so it is the one most likely to be drawn by a path of its own — and the pole it must not miss is
      // that a sound of one channel is opened into a ring rather than drawn as a spoke, which is a branch the
      // encoder takes from a probe rather than a control at all.
      if (!audio.scopeFields) problems.push('the scope template could not be chosen at all')
      else {
        for (const expected of ['TEMPLATE', 'THEME', 'TRACE', 'DRAW']) {
          if (!audio.scopeFields.some((label) => label.startsWith(expected))) problems.push(`choosing the scope drew no ${expected} control`)
        }
      }
      // TRUE STEREO, which is the one knob about the SOUND rather than about the drawing of it: off, the ring is
      // synthesised, and it is what makes a scope on a mono sound draw a ring rather than a spoke.
      if (!audio.scopeToggles || !audio.scopeToggles.includes('TRUE STEREO')) problems.push('the scope was offered no TRUE STEREO switch')
      const scopeAsk = audio.scopeStill
      if (!scopeAsk) problems.push('the monitor asked for no still once the scope was chosen')
      else {
        if (scopeAsk.template !== 'scope') problems.push(`the still asked for once the scope was chosen was of ${String(scopeAsk.template)}`)
        if (scopeAsk.scopeDraw !== 'dot' || scopeAsk.scopeZoom !== 1 || scopeAsk.scopePersist !== 0.5) problems.push(`the scope's still was asked for ${String(scopeAsk.scopeDraw)}/${String(scopeAsk.scopeZoom)}/persistence ${String(scopeAsk.scopePersist)} rather than the defaults`)
      }
      // MIRRORED BARS shares the EQ's whole set: if the pair ever came apart, the knobs would be missing from
      // one of them and this is where it would show.
      if (!audio.mirrorFields) problems.push('the mirrored bars could not be chosen at all')
      else {
        for (const expected of ['BAR COUNT', 'AMPLITUDE', 'FREQUENCY', 'SENSITIVITY']) {
          if (!audio.mirrorFields.some((label) => label.startsWith(expected))) problems.push(`choosing the mirrored bars drew no ${expected} control, which the two bar drawings share`)
        }
        if (!audio.mirrorToggles || !audio.mirrorToggles.includes('SEGMENTED')) problems.push('the mirrored bars were offered no segment control, which the bars share')
      }
      const mirrorAsk = audio.mirrorStill
      if (!mirrorAsk || mirrorAsk.template !== 'mirrored-bars') problems.push('the monitor asked for no still of the mirrored bars')
      // THE LED TEMPLATES, which are the bars with settings of their own. Choosing one has to bring the family's
      // knobs out AND the two the LED looks add, and it has to send the template's OWN density: the LED EQ opens
      // at sixteen bars where the plain bars open at sixty-four, so a still asked for at sixty-four would be a
      // drawing nobody chose — which is exactly the fault a defaults table can introduce.
      if (!audio.ledStill) problems.push('the monitor asked for no still once the LED EQ was chosen')
      else {
        if (audio.ledStill.template !== 'led-eq') problems.push(`the still asked for once the LED EQ was chosen was of ${String(audio.ledStill.template)}`)
        if (audio.ledStill.bars !== 16) problems.push(`the LED EQ's still was asked for ${String(audio.ledStill.bars)} bars rather than its own density`)
        if (audio.ledStill.segmented !== true || audio.ledStill.peakHold !== true) problems.push(`the LED EQ's still was asked for blocks ${String(audio.ledStill.segmented)} and hold ${String(audio.ledStill.peakHold)} rather than the LED look`)
      }
      if (!audio.ledToggles || !audio.ledToggles.includes('PEAK HOLD')) problems.push('the LED EQ was offered no peak hold switch')
      if (!audio.ledFields || !audio.ledFields.some((label) => label.startsWith('BLOCKS'))) problems.push('the LED EQ drew no control for the block gap')
      if (!audio.panelStill || audio.panelStill.template !== 'matrix-panel') problems.push('the monitor asked for no still of the matrix panel')
      else if (audio.panelStill.bars !== 24 || audio.panelStill.peakHold !== true) problems.push(`the matrix panel's still was asked for ${String(audio.panelStill.bars)} bars and hold ${String(audio.panelStill.peakHold)} rather than the panel's look`)
      const eqAsk = audio.eqStill
      if (!eqAsk) problems.push('the monitor asked for no still once the EQ was chosen')
      else {
        if (eqAsk.template !== 'eq') problems.push(`the still asked for once the EQ was chosen was of ${eqAsk.template}`)
        // The figures rather than the stored settings: the request carries the RESOLVED style, so this is the
        // density and the scales the export will draw with, defaults and all.
        if (eqAsk.bars !== 64) problems.push(`the EQ's still was asked for ${eqAsk.bars} bars rather than the default density`)
        if (eqAsk.gap !== 0) problems.push(`the EQ's still was asked for a ${eqAsk.gap} pixel gap rather than none`)
        if (eqAsk.amplitude !== 'log' || eqAsk.frequency !== 'lin') problems.push(`the EQ's still was asked for its scales as ${eqAsk.amplitude}/${eqAsk.frequency}`)
      }
      // HOW the drawing is laid out. It is the whole monitor for a sound-only job, so it is given the same rule
      // the video element has — 100% of the frame it is drawn in, contain-scaled — rather than being laid out
      // at its own natural size, which is the output resolution. Without that it was drawn at whatever the
      // output happened to be and never rescaled when the panel was.
      //
      // The element itself cannot be measured here: the stub media fails to decode, and the monitor answers
      // that with its own notice before the drawing is reached, so the RULE is what this checks — it is in the
      // stylesheet either way, and it is the whole of the change.
      const rule = audio.drawingRule
      if (!rule) problems.push('the stylesheet carries no rule for a drawing still, so it is laid out at its natural size')
      else {
        if (rule.width !== '100%' || rule.height !== '100%') problems.push(`a drawing still does not fill the frame it is drawn in: ${rule.width} x ${rule.height}`)
        if (!String(rule.objectFit).includes('contain')) problems.push(`a drawing still does not contain-scale: ${rule.objectFit}`)
      }
      const stitch = result.stitch
      if (!stitch) problems.push('the stitch-of-sounds job reported nothing at all')
      else {
        if (stitch.gate.containerKind !== 'picture') problems.push(`mp4 was classified as ${stitch.gate.containerKind} for a stitch of sounds`)
        if (String(stitch.gate.visuals) !== 'audio,audio') problems.push(`the stitch's visuals were classified as ${stitch.gate.visuals} rather than two sounds`)
        if (!stitch.pictureSource) problems.push('the picture source control was not drawn for a stitch of sounds')
        else if (!stitch.pictureSource.options.includes('visualization')) problems.push('a stitch of sounds is offered no drawing, so it can only ever export black')
        // THE PROPERTIES DRAWER, whose cap is the whole of this pass: it must scroll rather than grow, hold
        // the five-row figure, keep its close button clear of the rows AND of the scroller's own bar, and
        // offer the two retiming options only where they mean something.
        const inspector = stitch.inspector
        if (!inspector || !inspector.opened) problems.push(`the PROPERTIES drawer never opened from the clip menu: ${JSON.stringify(inspector && inspector.reason)}`)
        else {
          if (inspector.overflowY !== 'auto') problems.push(`the drawer's rows do not scroll: overflow-y is ${JSON.stringify(inspector.overflowY)}`)
          if (!(inspector.scrollHeight > inspector.clientHeight)) problems.push(`the drawer is not actually overflowing, so its scrollbar and cap prove nothing (${inspector.scrollHeight} in ${inspector.clientHeight})`)
          if (!(inspector.rows >= 6)) problems.push(`only ${inspector.rows} rows were drawn, too few to overflow the cap`)
          if (Math.abs(inspector.clientHeight - inspector.cap) > 1) problems.push(`the drawer shows ${inspector.clientHeight}px of rows rather than its five-row cap of ${inspector.cap}px`)
          if (!inspector.closeOutsideScroller) problems.push('the close button is inside the scrolled list, so it scrolls out of reach')
          if (!inspector.closeAboveScroller) problems.push('the close button is not clear of the scroller, so it sits over the rows or their bar')
          if (inspector.closeOverlapsAControl) problems.push('the close button overlaps a value field, which is the overlap this pass removes')
          if (!inspector.closeVisible) problems.push('the close button is not on screen when the drawer opens')
          if (!inspector.closeVisibleAfterScroll) problems.push('the close button leaves the screen once the list is scrolled')
          // The arrow keys are the platform's own stepping, kept and made to stop at the bounds; and the
          // wheel is the figure's own gesture, which must not hand the drawer a scroll.
          if (inspector.fieldType !== 'number') problems.push(`a value field is a ${JSON.stringify(inspector.fieldType)} input, so the native steppers are gone`)
          if (inspector.wheelCancelled !== true) problems.push('a wheel over a value field was not cancelled, so the drawer scrolls out from under it')
          if (inspector.wheelSteppedTo !== '2.05') problems.push(`a wheel over a value field moved it to ${JSON.stringify(inspector.wheelSteppedTo)} rather than one 0.05 step from 2`)
          if (inspector.arrowCancelled !== true) problems.push('an arrow key in a value field was not cancelled')
          if (inspector.arrowSteppedTo !== '2.1') problems.push(`an arrow key moved the speed to ${JSON.stringify(inspector.arrowSteppedTo)} rather than one 0.05 step from 2.05`)
          if (inspector.atCeiling !== '16') problems.push(`a speed past the ceiling reads ${JSON.stringify(inspector.atCeiling)} rather than being held at 16`)
          if (inspector.steppedPastCeiling !== '16') problems.push(`an arrow key at the ceiling moved the speed to ${JSON.stringify(inspector.steppedPastCeiling)}`)
          // AND THE DURATION FIELD's own wheel and arrows. It is a TIMECODE field rather than a number one,
          // which is the shape the report was about: its gestures have to move the time it shows, and the
          // wheel has to come back cancelled for the same reason the speed field's does.
          if (inspector.durationWheelCancelled !== true) problems.push('a wheel over DURATION was not cancelled, so the drawer scrolls out from under it')
          if (inspector.durationWheelTo === inspector.durationWheelFrom) problems.push(`a wheel over DURATION left it on ${JSON.stringify(inspector.durationWheelTo)}, so the figure never moved`)
          if (!/^\d\d:\d\d:\d\d\.\d\d$/.test(String(inspector.durationWheelTo))) problems.push(`a wheel over DURATION left it reading ${JSON.stringify(inspector.durationWheelTo)} rather than a timecode`)
          if (inspector.durationArrowCancelled !== true) problems.push('an arrow key in DURATION was not cancelled')
          if (inspector.durationArrowTo === inspector.durationWheelTo) problems.push(`an arrow key in DURATION left it on ${JSON.stringify(inspector.durationArrowTo)}, so the figure never moved`)
          if (!/^\d\d:\d\d:\d\d\.\d\d$/.test(String(inspector.durationArrowTo))) problems.push(`an arrow key in DURATION left it reading ${JSON.stringify(inspector.durationArrowTo)} rather than a timecode`)
          // AND A TYPED FIGURE IS HELD UNTIL IT IS CONFIRMED. A timecode is typed whole, so nothing may be
          // applied while it is being typed, and a figure that is not a timecode must be refused rather
          // than run. The clip is twelve seconds, so a four-second length is a speed of three.
          if (inspector.durationTypedHeld !== '00:00:04.00') problems.push(`a typed timecode reads ${JSON.stringify(inspector.durationTypedHeld)} rather than what was typed`)
          if (inspector.typingHeldTheFigure !== true) problems.push(`a typed timecode moved the figure before it was confirmed: the speed went from ${JSON.stringify(inspector.speedBeforeTyping)} to ${JSON.stringify(inspector.speedWhileTyped)}`)
          if (inspector.durationTypedCommitted !== '00:00:04.00') problems.push(`Enter left DURATION on ${JSON.stringify(inspector.durationTypedCommitted)}`)
          if (inspector.speedAfterEnter !== '3') problems.push(`Enter on a four-second length left the speed at ${JSON.stringify(inspector.speedAfterEnter)} rather than 3`)
          if (inspector.durationAfterRefusal !== '00:00:04.00') problems.push(`a figure that is not a timecode was not refused: DURATION reads ${JSON.stringify(inspector.durationAfterRefusal)}`)
          // The four figures of the clip's own run, which replaced one long line.
          const readings = inspector.readings || {}
          for (const label of ['SOURCE', 'USED', 'START', 'END']) {
            if (!readings[label]) problems.push(`the drawer draws no ${label} figure for the clip it describes`)
          }
          if (readings.END === readings.START) problems.push('the clip\u2019s START and END read the same figure, so the range says nothing')
          // The DURATION readout: the field itself is the TIME, in the window's own shape, and the share
          // of the source the clip keeps sits beside it — 100% at the clip's own speed and 50% at twice it.
          if (!/^\d\d:\d\d:\d\d\.\d\d$/.test(String(inspector.durationAtOwnSpeed))) problems.push(`the DURATION field at the clip's own speed reads ${JSON.stringify(inspector.durationAtOwnSpeed)} rather than a timecode`)
          if (String(inspector.durationHintAtOwnSpeed) !== '- (100%)') problems.push(`the reading beside DURATION is ${JSON.stringify(inspector.durationHintAtOwnSpeed)} rather than 100% of the source`)
          if (!/^\d\d:\d\d:\d\d\.\d\d$/.test(String(inspector.durationAtTwice))) problems.push(`the DURATION field at 2x reads ${JSON.stringify(inspector.durationAtTwice)} rather than a timecode`)
          if (String(inspector.durationHintAtTwice) !== '- (50%)') problems.push(`the reading beside DURATION at 2x is ${JSON.stringify(inspector.durationHintAtTwice)} rather than 50% of the source`)
          // THE RATE THE CLIP'S FRAMES ARE READ AT, with the source's own beside it as the reference. ONE
          // editable figure — the eight presets plus a custom rung — and a rate of the clip's own RETIMES it
          // exactly as a speed does: the stubbed source is twelve seconds at 25 fps, so read at 12 its frames
          // are stretched to twenty-five seconds of timeline, and putting the rate back restores the length.
          if (String(inspector.fpsHint) !== 'SOURCE 25') problems.push(`the FPS field's reference reads ${JSON.stringify(inspector.fpsHint)} rather than the source's own rate`)
          if (!String(inspector.fpsValueAtSource).startsWith('25/')) problems.push(`a clip left at its source rate reads ${JSON.stringify(inspector.fpsValueAtSource)} rather than 25 fps`)
          for (const rate of ['24000/1001', '30000/1001', '60000/1001', 'custom']) {
            if (!(inspector.fpsOptions || []).includes(rate)) problems.push(`the FPS field offers no ${rate} rung`)
          }
          if (inspector.durationAfterRate === inspector.durationBeforeRate) problems.push(`reading the clip at 12 fps left its length on ${JSON.stringify(inspector.durationAfterRate)}, so the rate never retimed it`)
          if (String(inspector.durationAfterRateRestored) !== String(inspector.durationBeforeRate)) problems.push(`the rate was not put back: the length reads ${JSON.stringify(inspector.durationAfterRateRestored)} rather than ${JSON.stringify(inspector.durationBeforeRate)}`)
          // The way back, which appears only where there is something to put back.
          if (inspector.resetsAtOwnSpeed !== 0) problems.push(`${inspector.resetsAtOwnSpeed} reset button(s) are drawn on a clip nothing has been changed on`)
          if (!(inspector.resetsAtTwice >= 2)) problems.push(`a clip at 2x offers ${inspector.resetsAtTwice} reset button(s) rather than one for its speed and one for its length`)
          // The retiming options, asked either side of a speed being set. This clip is a SOUND, so the
          // interpolation — which fills the frames a speed leaves out — has no meaning for it and must not
          // be offered, while the pitch, which a sound has, must be.
          if (!inspector.atTwice) problems.push('the drawer offered no speed field to ask the retiming options of')
          else {
            if (inspector.atTwice.interpolation) problems.push('INTERPOLATION is offered for a clip of sound, which has no frames to fill')
            if (!inspector.atTwice.maintainPitch) problems.push('MAINTAIN AUDIO PITCH is not offered for a clip of sound, which is the one case it is for')
          }
        }
      }
      // And the opposite side of the gate. A container that holds artwork rather than frames must offer
      // COVER ART and must NOT offer a picture source; if it offered both, or neither, the two gates are
      // not actually the mirror they are meant to be.
      const cover = result.cover
      if (!cover) problems.push('the still-under-a-track job reported nothing at all')
      else {
        if (!cover.gate.takesArt) problems.push(`mp3 was judged unable to hold artwork: ${JSON.stringify(cover.gate)}`)
        if (!cover.audioToggles.includes('COVER ART')) problems.push('cover art was not offered for a still in a container that can hold it')
        if (cover.pictureSource) problems.push('a picture source was offered by a container that holds artwork rather than frames')
        // AND THE TWO STREAM TOGGLES, which the FORMAT decides. This job's container is a sound one, so
        // the picture it cannot write is off and cannot be switched on, and the sound it always writes is
        // on and cannot be switched off.
        const gates = cover.toggles || {}
        if (gates['EXPORT VIDEO'] && gates['EXPORT VIDEO'].checked) problems.push('a sound-only format shows EXPORT VIDEO checked, which is a picture it cannot write')
        if (gates['EXPORT VIDEO'] && !gates['EXPORT VIDEO'].disabled) problems.push('a sound-only format lets EXPORT VIDEO be switched on')
        if (gates['EXPORT AUDIO'] && !gates['EXPORT AUDIO'].checked) problems.push('a sound-only format shows EXPORT AUDIO unchecked, which is the sound it always writes')
        if (gates['EXPORT AUDIO'] && !gates['EXPORT AUDIO'].disabled) problems.push('a sound-only format lets EXPORT AUDIO be switched off')
        // AND ITS SOUND SETTINGS ARE NOT DISABLED. A WAV or an MP3 is a SOUND export: SAMPLE RATE, BITRATE
        // and CHANNELS were all drawn disabled for every audio-only container, which left the one format
        // that is nothing but sound with nothing to set.
        const audioOff = cover.audioDisabled || {}
        for (const label of ['sampleRate', 'bitrate', 'channels']) {
          if (audioOff[label] !== false) problems.push(`a sound-only format draws ${label} disabled, so the one format that is only sound has nothing to set`)
        }
        if (!cover.summary) problems.push('the sound-only job reported no summary at all')
        else if (String(cover.summary).includes('UNKNOWN')) problems.push(`a sound-only job still says UNKNOWN: ${String(cover.summary)}`)
      }
      // A VIDEO EXTRACTED TO SOUND, which is the case the sound reading missed: the source is a video, so
      // the job's own visuals are not 'audio', and the estimate was looking at the source's KIND rather
      // than at what the export writes.
      const videoToAudio = result.videoToAudio
      if (!videoToAudio) problems.push('the video-to-sound job reported nothing at all')
      else {
        if (!videoToAudio.summary) problems.push('the video-to-sound job reported no summary')
        else if (String(videoToAudio.summary).includes('UNKNOWN')) problems.push(`a video extracted to sound still says UNKNOWN: ${String(videoToAudio.summary)}`)
        if (videoToAudio.sampleRateDisabled !== false) problems.push('a video-to-sound job draws SAMPLE RATE disabled')
        if (videoToAudio.bitrateDisabled !== false) problems.push('a video-to-sound job draws BITRATE disabled')
        // A LOSSLESS codec has a depth to store and a lossy one has none: the field is read on both sides.
        if (!videoToAudio.depthForMp3 || videoToAudio.depthForMp3.drawn) problems.push('an MP3 was offered a BIT DEPTH, which is a control with nothing behind it')
        if (!videoToAudio.depthForWav || !videoToAudio.depthForWav.drawn) problems.push('a WAV was offered no BIT DEPTH, and its samples are the whole of what it stores')
        else {
          if (String(videoToAudio.depthForWav.options) !== '8,16,24,32') problems.push(`a WAV's BIT DEPTH offers ${JSON.stringify(videoToAudio.depthForWav.options)}`)
          if (videoToAudio.depthForWav.value !== '16') problems.push(`a WAV that named no depth opens on ${String(videoToAudio.depthForWav.value)} rather than sixteen`)
        }
        if (!videoToAudio.wavSummary || String(videoToAudio.wavSummary).includes('UNKNOWN')) problems.push(`a WAV job did not size itself: ${String(videoToAudio.wavSummary)}`)
      }

      // And the other side of that gate, read on the MOVIE job: both streams are choosable there.
      const movieToggles = rendered && rendered.toggles
      if (!movieToggles) problems.push('the movie job reported nothing about its stream toggles')
      else {
        if (!movieToggles['EXPORT VIDEO'] || movieToggles['EXPORT VIDEO'].disabled) problems.push('a movie container does not let EXPORT VIDEO be chosen')
        if (!movieToggles['EXPORT AUDIO'] || movieToggles['EXPORT AUDIO'].disabled) problems.push('a movie container does not let EXPORT AUDIO be chosen')
      }
      // THE RE-ENTRY. The window is already open, the job has moved in the queue, and NOTHING is pushed: the
      // pull is the only thing that can deliver it. What is asserted is that a pull happened at all (wired)
      // and that it reached the render (the summary's own name changed). Either alone would pass while the
      // other half was broken — a pull never called, or a pull called and ignored.
      const reentry = result.reentry
      if (!reentry) problems.push('the re-entry reported nothing at all')
      else {
        if (!(reentry.pulls >= 1)) problems.push(`the window never pulled the job it is editing (${reentry.pulls} pulls)`)
        if (reentry.nameBefore === 'pulled-by-focus.mp3') problems.push('the re-entry name was already on screen, so it proves nothing')
        if (reentry.name !== 'pulled-by-focus.mp3') problems.push(`a re-entry pulled a job and the window did not adopt it: the summary still reads ${JSON.stringify(reentry.name)}`)
      }
      // THE IMAGE TAB, which this pass added: the frame formats' own settings live here. A movie container
      // must offer NO IMAGE tab, a frame container must offer one, and each format's own knobs have to be
      // there and reach the queue. The engine half is `verify-codecs`'s.
      const imageOutput = result.imageOutput
      if (!imageOutput) problems.push('the GIF job reported nothing about its IMAGE OUTPUT control')
      else {
        if (!Array.isArray(imageOutput.tabsForMovie)) problems.push('the tab strip could not be read at all')
        else {
          if (imageOutput.tabsForMovie.includes('IMAGE')) problems.push('a movie container was offered an IMAGE tab, which has nothing to say about it')
          if (!imageOutput.tabsForGif.includes('IMAGE')) problems.push('a frame container was offered no IMAGE tab')
        }
        if (imageOutput.container !== 'gif') problems.push(`switching FORMAT to GIF left the window on ${String(imageOutput.container)}`)
        // The heading of a dropdown must not open it, nor may the field's own box — the padding and the rule
        // under a row are the label's own edges, which is what a reader aiming at a divider lands on — and
        // the trigger must still open it.
        if (imageOutput.headingOpened !== false) problems.push('clicking a selector\u2019s HEADING opened its dropdown')
        if (imageOutput.dividerOpened !== false) problems.push('clicking a field\u2019s own box, which is where its divider is, opened the dropdown')
        if (imageOutput.triggerOpened !== true) problems.push('clicking a selector\u2019s trigger did not open it, so the heading fix broke the control')
        if (!imageOutput.drawn) problems.push('a GIF container was offered no IMAGE OUTPUT control')
        if (String(imageOutput.options) !== 'still,animation,sequence') problems.push(`a GIF's IMAGE OUTPUT offers ${JSON.stringify(imageOutput.options)} rather than a single frame, an animation and a run`)
        if (imageOutput.value !== 'animation') problems.push(`a GIF job that named no mode opens on ${String(imageOutput.value)} rather than its animation`)
        if (!String(imageOutput.gifFields).includes('LOOP')) problems.push(`a GIF's IMAGE tab drew no LOOP control: ${JSON.stringify(imageOutput.gifFields)}`)
        if (String(imageOutput.loopOptions) !== 'regular,loop,bounce') problems.push(`the LOOP control offers ${JSON.stringify(imageOutput.loopOptions)}`)
        if (imageOutput.loopValue !== 'loop') problems.push(`a GIF that named no loop opens on ${String(imageOutput.loopValue)} rather than LOOP`)
        if (imageOutput.afterSequence !== 'sequence') problems.push(`choosing the run left the control on ${String(imageOutput.afterSequence)}`)
        if (imageOutput.loopDisabledForRun !== true) problems.push('the LOOP control stays choosable for a run of frames, which has no loop to set')
        if (imageOutput.sentMode !== 'sequence') problems.push(`the chosen run was never sent to the queue: ${String(imageOutput.sentMode)}`)
        if (imageOutput.sentContainer !== 'gif') problems.push(`the GIF job was sent as ${String(imageOutput.sentContainer)}`)
        // And the still-image container's own two, which the animated one does not carry.
        if (String(imageOutput.pngFields).includes('LOOP')) problems.push('a PNG was offered the animated format\u2019s own loop control')
        for (const expected of ['COMPRESSION', 'BIT DEPTH']) {
          if (!String(imageOutput.pngFields).includes(expected)) problems.push(`a PNG's IMAGE tab drew no ${expected} control: ${JSON.stringify(imageOutput.pngFields)}`)
        }
        if (String(imageOutput.compressionOptions) !== 'default,0,1,3,6,9,custom') problems.push(`the PNG compression ladder offers ${JSON.stringify(imageOutput.compressionOptions)}`)
        if (imageOutput.compressionCustomField !== true) problems.push('choosing CUSTOM for the PNG compression brought out no field to type a figure in')
        if (imageOutput.compressionAfterTyping !== 'custom') problems.push(`a typed compression left the ladder on ${String(imageOutput.compressionAfterTyping)}`)
        // THE TIER MOVES THE FIGURE, which is the report: a size keyed to nothing but the frame sat still
        // while the control beside it moved.
        if (!imageOutput.summaryAtLevel0 || imageOutput.summaryBeforeTier === imageOutput.summaryAtLevel0) problems.push(`changing the PNG compression tier did not move the estimated size: ${String(imageOutput.summaryBeforeTier)}`)
        if (String(imageOutput.qualityOptions) !== 'default,2,5,10,20,31,custom') problems.push(`the JPEG quality ladder offers ${JSON.stringify(imageOutput.qualityOptions)}`)
        if (!imageOutput.jpgSummaryBest || imageOutput.jpgSummaryBest === imageOutput.jpgSummarySmallest) problems.push(`changing the JPEG quality did not move the estimated size: ${String(imageOutput.jpgSummaryBest)}`)
        if (String(imageOutput.jpgSummaryBest).includes('UNKNOWN')) problems.push('a JPEG single frame still says UNKNOWN')
        if (String(imageOutput.bitDepthOptions) !== '8,16') problems.push(`the PNG bit depths offer ${JSON.stringify(imageOutput.bitDepthOptions)}`)
        // What a change of FORMAT makes of a run: it survives into another frame container, which is the
        // rule `applyContainerChange` states, read here through the control the user actually sees.
        if (imageOutput.imageBeforeApply !== 'sequence') problems.push(`a run chosen for a GIF read ${String(imageOutput.imageBeforeApply)} after moving to PNG rather than surviving as a run`)
        if (imageOutput.imageAfterStill !== 'still') problems.push(`choosing a single frame left the control on ${String(imageOutput.imageAfterStill)}`)
        if (imageOutput.sentContainer2 !== 'png') problems.push(`the PNG job was sent as ${String(imageOutput.sentContainer2)}`)
        if (imageOutput.sentCompression !== 7) problems.push(`a compression of 7 typed under CUSTOM was sent as ${String(imageOutput.sentCompression)}`)
        if (imageOutput.sentBitDepth !== 16) problems.push(`choosing 16-bit sent ${String(imageOutput.sentBitDepth)}`)
        // SINGLE FRAME carries the instant it is taken at, which the encoder is what turns into a seek.
        if (typeof imageOutput.sentStillFrame !== 'number') problems.push(`a SINGLE FRAME was sent with no instant to take it at: ${String(imageOutput.sentStillFrame)}`)
      }
      // THE DEPTH CONTROL: derived for ProRes, which has no choice to offer, and chosen for H.264/H.265,
      // which genuinely take both.
      const depth = result.depth
      if (!depth) problems.push('the window reported nothing about its DEPTH control')
      else {
        if (!depth.h264 || !depth.h264.drawn) problems.push('an H.264 job was offered no DEPTH control, and it takes both depths')
        else {
          if (String(depth.h264.options) !== '8,10') problems.push(`the H.264 depth offers ${JSON.stringify(depth.h264.options)} rather than eight and ten`)
          if (depth.h264.value !== '8') problems.push(`a job that named no depth opens on ${String(depth.h264.value)} rather than eight`)
          if (depth.h264.readOnly) problems.push('the H.264 depth is drawn read-only, so the choice cannot be made')
          // A HEADING CLICK MUST NOT PUT A SETTING BACK, and the reset itself must still work.
          if (depth.h264.resetDrawn !== true) problems.push('the depth field drew no reset button, so the heading test proves nothing')
          if (depth.h264.afterHeading !== '10') problems.push(`clicking the DEPTH heading put the setting back: the field reads ${String(depth.h264.afterHeading)} rather than the ten that was chosen`)
          if (depth.h264.afterReset !== '8') problems.push(`the reset button did not put the depth back: the field reads ${String(depth.h264.afterReset)} rather than eight`)
        }
        if (depth.sentDepth !== 10) problems.push(`choosing ten bits sent ${String(depth.sentDepth)}`)
        // THE BITRATE, which is a rate and is named for one, and is drawn only where the codec has a rate.
        if (!depth.h264Bitrate || !depth.h264Bitrate.drawn) problems.push('an H.264 job was offered no BITRATE field, and H.264 is rate-controlled')
        else {
          if (depth.h264Bitrate.disabled) problems.push('the BITRATE field is disabled for a codec that has a rate')
          if (depth.h264Bitrate.oldQualityLabel) problems.push('the old QUALITY label is still drawn, so the rename did not happen')
          // The tooltip has to describe the figure it is on rather than say there is none to set.
          if (!String(depth.h264Bitrate.title).includes('bits a second')) problems.push(`the H.264 bitrate tooltip does not describe a bitrate: ${JSON.stringify(depth.h264Bitrate.title)}`)
          if (String(depth.h264Bitrate.title).includes('NO BITRATE TO SET')) problems.push('the H.264 bitrate tooltip says there is no bitrate to set, beside a field that takes one')
        }
        if (!depth.proresBitrate) problems.push('a ProRes job reported nothing about its BITRATE field')
        else {
          if (!depth.proresBitrate.disabled) problems.push('a ProRes job offers a bitrate, which its fixed-rate profiles ignore')
          if (depth.proresBitrate.hint !== 'SET BY THE CODEC') problems.push(`the ProRes bitrate field's hint is ${JSON.stringify(depth.proresBitrate.hint)} rather than SET BY THE CODEC`)
        }
        if (!depth.prores) problems.push('a ProRes job reported nothing about its depth')
        else {
          if (!depth.prores.readOnly) problems.push('ProRes drew a depth CONTROL, which could only ever lie about what its profile decides')
          if (depth.prores.hasSelect) problems.push('ProRes was offered a depth dropdown')
          if (depth.prores.value !== '12-BIT + ALPHA') problems.push(`ProRes 4444 XQ reads ${String(depth.prores.value)} rather than 12-BIT + ALPHA`)
          if (depth.proresHint !== 'FROM THE PROFILE') problems.push(`the ProRes depth field's hint is ${JSON.stringify(depth.proresHint)} rather than FROM THE PROFILE`)
        }
      }
    }
    // AN IMAGE SOURCE'S ESTIMATE HAS TO MOVE WITH THE CODEC. A picture is sized by what it is written as,
    // so the SUMMARY has to recalculate when FORMAT and PRESET are recombined for a still-image clip and
    // for an image sequence — the two source kinds this was reported fixed for. Each figure is read as the
    // text between ESTIMATED SIZE and the dirty marker, and a reading that could not be found is a problem
    // of its own rather than a comparison of two nulls.
    const figureOf = (summary) => {
      const match = /ESTIMATED SIZE (.*?)(?:UNSAVED CHANGES|NO CHANGES|$)/.exec(String(summary ?? ''))
      return match ? match[1].trim() : null
    }
    const movingFigures = (label, readings, pairs) => {
      const missing = Object.entries(readings).filter(([, summary]) => figureOf(summary) == null).map(([key]) => key)
      if (missing.length) problems.push(`${label} reported no ESTIMATED SIZE for ${missing.join(', ')}`)
      for (const [left, right] of pairs) {
        const a = figureOf(readings[left]); const b = figureOf(readings[right])
        if (a != null && a === b) problems.push(`${label} estimate did not move between ${left} and ${right}: both read ${JSON.stringify(a)}`)
      }
    }
    if (!result.imageSource) problems.push('the still-image source job reported nothing about its estimate')
    else movingFigures('a still-image source\u2019s', result.imageSource, [
      ['mp4hevc', 'movprores'], ['png', 'jpg'], ['pngStill', 'pngSequence'],
    ])
    if (!result.imageSequence) problems.push('the image-sequence source job reported nothing about its estimate')
    else movingFigures('an image-sequence source\u2019s', result.imageSequence, [['mp4h264', 'mp4hevc'], ['mp4hevc', 'movprores'], ['pngRunLevel0', 'pngRunLevel9']])
    // TWO COPIES OF ONE FILE: the clip menu's REMOVE has to take the clip it was opened on, not the first
    // one with that path — which is what `indexOf` answers however many copies there are. The second copy
    // was removed, and the first (five seconds against the second's four) is what has to be left behind.
    const duplicate = result.duplicate
    if (!duplicate) problems.push('the duplicate-source job reported nothing about its removal')
    else {
      if (duplicate.beforeCount !== 2) problems.push(`the duplicate-source job drew ${duplicate.beforeCount} clips rather than two`)
      else {
        if (!String(duplicate.before[0]).includes('00:00:05.00')) problems.push(`the first of two copies does not read its own five seconds: ${JSON.stringify(duplicate.before[0])}`)
        if (!String(duplicate.before[1]).includes('00:00:04.00')) problems.push(`the second of two copies does not read its own four seconds: ${JSON.stringify(duplicate.before[1])}`)
      }
      if (duplicate.afterCount !== 1) problems.push(`removing one of two copies left ${duplicate.afterCount} clips rather than one`)
      const surviving = String((duplicate.after || [])[0] ?? '')
      if (!surviving.includes('00:00:05.00')) problems.push(`removing the second of two copies left the wrong clip behind: ${JSON.stringify(surviving)}`)
    }
    // WHAT A COPY IS CALLED, AND FRAMING THE SECOND ONE. A file imported twice is labelled by its copies on
    // the timeline box, in the monitor's line and in PROPERTIES; and the FRAMING controls have to reach that
    // SECOND copy. The label read on the timeline is `COPY 1 // name` and `COPY 2 // name`; the playhead has
    // to have moved to the second copy when PROPERTIES was opened on it, so the clip shown and described is
    // the one framed; and the crop written has to be filed under the SECOND copy's key rather than the first.
    const copyFraming = result.copyFraming
    if (!copyFraming) problems.push('the copy-framing drive reported nothing')
    else {
      const names = (copyFraming.clipNames || []).map((name) => String(name ?? ''))
      if (names.length !== 2) problems.push(`the duplicate job drew ${names.length} timeline boxes rather than two`)
      else {
        if (!names[0].includes('COPY 1')) problems.push(`the first copy's box is not labelled COPY 1: ${JSON.stringify(names[0])}`)
        if (!names[1].includes('COPY 2')) problems.push(`the second copy's box is not labelled COPY 2: ${JSON.stringify(names[1])}`)
      }
      if (copyFraming.activeCopyIndex !== 1) problems.push(`opening PROPERTIES on the second copy left the playhead on clip ${copyFraming.activeCopyIndex} rather than the second one`)
      if (!String(copyFraming.propertiesSource).includes('COPY 2')) problems.push(`PROPERTIES does not name the copy it describes: ${JSON.stringify(copyFraming.propertiesSource)}`)
      // The monitor's crop box is drawn against the picture it measured, and a repeated source does not reload
      // the element — so this is the reading that says the size travelled from the first copy to the second.
      if (!copyFraming.cropBoxDrawn) problems.push('the monitor drew no crop box for a crop set on the second copy, so its picture was never measured for it')
      if (!(copyFraming.cropShades > 0)) problems.push('the monitor drew no crop shading for a crop set on the second copy')
      const keys = (copyFraming.cropKeys || []).map((key) => String(key))
      if (!keys.some((key) => key.endsWith('#1'))) problems.push(`framing the second copy was filed under ${JSON.stringify(keys)} rather than the second copy's own key`)
      if (keys.some((key) => key.endsWith('#0'))) problems.push(`framing the second copy also touched the first copy: ${JSON.stringify(keys)}`)
    }
    // REORDERING AND TRIMMING ON THE TIMELINE. A clip dragged onto another has to take its place in the join
    // along with its own identity and its copy number; an edge dragged has to write THAT clip's window into its
    // source, and only that clip's. Two copies of one file are told apart by their lengths, so the reorder is
    // read as which duration now sits first.
    const gestures = result.timelineGestures
    if (!gestures) problems.push('the timeline-gesture drive reported nothing')
    else {
      const before = (gestures.beforeOrder || []).map((value) => String(value ?? ''))
      if (before.length !== 2) problems.push(`the timeline drew ${before.length} clips rather than two`)
      else {
        if (!before[0].includes('00:00:05')) problems.push(`the first copy does not lead with its five seconds: ${JSON.stringify(before[0])}`)
        if (!before[1].includes('00:00:04')) problems.push(`the second copy does not read its four seconds: ${JSON.stringify(before[1])}`)
      }
      // The trim: the readout and the shade are what the drag shows while the pointer is down, and the window it
      // writes is the second copy's, shortened from its out edge with its in point held.
      if (!gestures.trimReadout) problems.push('dragging an edge showed no readout')
      if (!(gestures.trimShades > 0)) problems.push('dragging an edge showed no shading of what it would take off')
      if (!(gestures.growBands > 0)) problems.push('growing a clip by dragging an edge showed no drawer for the run it is adding')
      else if (!(gestures.growWidth > 1)) problems.push(`the expansion drawer is in the DOM but drawn with no width (${JSON.stringify(gestures.growWidth)}px)`)
      else if (!String(gestures.growHit || '').includes('clip-trim-grow')) problems.push(`the expansion drawer is drawn but not visible: the point at its centre hits ${JSON.stringify(gestures.growHit)} instead`)
      if (!(gestures.growEdges > 0)) problems.push('growing a clip showed no marker on the edge it is pulling, which the outside drawer cannot give at the timeline\u2019s own edge')
      if (!gestures.playheadStayed) problems.push('dragging a trim handle moved the skimmer, so the reader lost their own place')
      const entries = (gestures.trimEntries || [])
      // The job already trims BOTH copies (five and four seconds of the twelve-second source), so the reading
      // is not "one entry" but "the second copy's window changed and the first copy's did not".
      const trimmed = entries.find(([key]) => String(key).endsWith('#1'))
      const held = entries.find(([key]) => String(key).endsWith('#0'))
      if (!trimmed) problems.push(`the trim wrote nothing for the second copy: ${JSON.stringify(gestures.trimEntries)}`)
      else {
        if (!String(trimmed[0]).endsWith('#1')) problems.push(`the trim was filed under ${JSON.stringify(trimmed[0])} rather than the second copy's own key`)
        if (Math.abs(trimmed[1].in - 6) > 1e-6) problems.push(`the trim moved the in point, which should have been held: ${JSON.stringify(trimmed[1])}`)
        if (!(trimmed[1].out < 10 && trimmed[1].out > 6)) problems.push(`dragging the out edge left did not shorten the run: ${JSON.stringify(trimmed[1])}`)
      }
      if (held && (Math.abs(held[1].in) > 1e-6 || Math.abs(held[1].out - 5) > 1e-6)) problems.push(`the trim disturbed the first copy's own window: ${JSON.stringify(held[1])}`)
      const afterTrim = (gestures.afterTrim || []).map((value) => String(value ?? ''))
      if (afterTrim.length === 2 && afterTrim[1] === before[1]) problems.push(`dragging the out edge left the clip's length unchanged`)
      // The reorder: the second copy dropped onto the first is now first, and the ids and numbers travelled.
      const after = (gestures.afterOrder || []).map((value) => String(value ?? ''))
      if (after.length === 2 && afterTrim.length === 2) {
        if (after[0] !== afterTrim[1]) problems.push(`the dragged clip did not land first: ${JSON.stringify(after)} vs ${JSON.stringify(afterTrim)}`)
        if (after[1] !== afterTrim[0]) problems.push(`the clip it was dropped on did not take second place: ${JSON.stringify(after)} vs ${JSON.stringify(afterTrim)}`)
      }
      const ids = (gestures.reorderIds || []).map((value) => String(value ?? ''))
      if (ids.length !== 2 || !ids[0].endsWith('#1') || !ids[1].endsWith('#0')) problems.push(`the reorder did not carry the ids with the clips: ${JSON.stringify(ids)}`)
      if (JSON.stringify(gestures.reorderNumbers) !== JSON.stringify([2, 1])) problems.push(`the reorder did not carry the copy numbers: ${JSON.stringify(gestures.reorderNumbers)}`)
    }
    // THE [+] PANEL AND THE DELETE KEY. The [+] has to be reachable over the trim handle that shares its
    // corner; its panel has to offer ADD SOURCE after a rule; ADD SOURCE has to insert at the [+]'s own place;
    // and Delete has to ask before it takes a clip, then take the one that was selected.
    const copyNumbersOf = (labels) => (labels || []).map((label) => {
      const match = /COPY (\d+)/.exec(String(label ?? ''))
      return match ? Number(match[1]) : null
    })
    // Every copy label has to be a number, and no two copies may share one — the bug was two copies of one file
    // both reading `COPY 2`.
    const checkCopyNumbers = (labels, what) => {
      const numbers = copyNumbersOf(labels)
      if (numbers.length < 2) { problems.push(`${what} were not drawn as several copies: ${JSON.stringify(labels)}`); return }
      if (numbers.some((value) => value == null)) { problems.push(`${what} are not all labelled as copies: ${JSON.stringify(labels)}`); return }
      if (new Set(numbers).size !== numbers.length) problems.push(`${what} repeat a copy number: ${JSON.stringify(numbers)}`)
    }
    const commands = result.timelineSourceCommands
    if (!commands) problems.push('the [+] panel / Delete drive reported nothing')
    else {
      if (commands.clipsBefore !== 2) problems.push(`the [+] drive started with ${commands.clipsBefore} clips rather than two`)
      if (!commands.cutReachable) problems.push('the [+] on a cut cannot be clicked: the trim handle is over it')
      if (!commands.panelDivider) problems.push('the [+] panel draws no rule before its source command')
      if (commands.clipsAfterAdd !== 3) problems.push(`ADD SOURCE inserted ${(commands.clipsAfterAdd || 0) - 2} clips rather than one`)
      checkCopyNumbers(commands.labelsAfterAdd, 'the three copies')
      // The Delete key asks the SAME question the clip's own REMOVE SOURCE asks — the menu's confirmation —
      // rather than a second panel of its own.
      if (!String(commands.deleteConfirm).startsWith('REMOVE ')) problems.push(`the Delete key did not ask the REMOVE SOURCE question: ${JSON.stringify(commands.deleteConfirm)}`)
      if (!commands.menuHadKeepIt) problems.push(`the Delete key's question is not the menu's own shape`)
      if (commands.clipsAfterDelete !== 2) problems.push(`answering the Delete question left ${commands.clipsAfterDelete} clips rather than two`)
    }
    // DUPLICATE, COPY AND PASTE: the sub-question is offered, every route leaves a distinct copy of the file,
    // and the counts move by one insert each time.
    const duplicateDrive = result.timelineDuplicate
    if (!duplicateDrive) problems.push('the DUPLICATE / paste drive reported nothing')
    else {
      if (duplicateDrive.dupBefore !== 2) problems.push(`the duplicate drive started with ${duplicateDrive.dupBefore} clips rather than two`)
      if (duplicateDrive.dupAfterPaste !== 3) problems.push(`paste left ${duplicateDrive.dupAfterPaste} clips rather than three`)
      if (!duplicateDrive.hasEndOption) problems.push('the DUPLICATE question offers no AT THE END')
      if (duplicateDrive.duplicateHead !== 'DUPLICATE') problems.push(`the DUPLICATE heading names more than the command: ${JSON.stringify(duplicateDrive.duplicateHead)}`)
      const subAnswers = (duplicateDrive.subAnswers || []).map((value) => String(value ?? ''))
      if (!(subAnswers.includes('PLACE AFTER') && subAnswers.includes('AT THE END') && subAnswers.includes('CANCEL'))) problems.push(`the DUPLICATE answers are not the indented set: ${JSON.stringify(subAnswers)}`)
      if (duplicateDrive.dupAfterMenu !== 4) problems.push(`DUPLICATE PLACE AFTER left ${duplicateDrive.dupAfterMenu} clips rather than four`)
      checkCopyNumbers(duplicateDrive.dupLabels, 'the duplicated copies')
    }
    // THE COPY NUMBERS WHEN A SHORTER LIST IS PUSHED BACK: the third copy must not read a figure another copy
    // already carries, which is the label bug exactly.
    const numbersDrive = result.copyNumbers
    if (!numbersDrive) problems.push('the copy-numbers drive reported nothing')
    else {
      checkCopyNumbers(numbersDrive.pairLabelsAfterAdd, 'the copies after ADD SOURCE')
      checkCopyNumbers(numbersDrive.pairLabelsAfterPush, 'the copies after the queue pushed a shorter list back')
    }
    // THE SPLIT VIEW DURING A TRIM. The monitor has to show the neighbour's edge frame beside the clip being
    // trimmed, on the side the handle is on, labelled for which edge it is — and take it away on release.
    const splitView = result.splitView
    if (!splitView) problems.push('the split-view drive reported nothing')
    else {
      if (splitView.splitPanes !== 2) problems.push(`dragging a handle drew ${splitView.splitPanes} panes rather than the two the cut joins`)
      if (splitView.splitSide !== 'left') problems.push(`the IN handle's neighbour pane is on the ${JSON.stringify(splitView.splitSide)} rather than the left`)
      const splitLabels = (splitView.splitLabels || []).map((value) => String(value ?? ''))
      if (splitLabels[0] !== 'PREV LAST' || splitLabels[1] !== 'THIS CLIP') problems.push(`the IN handle's two panes are labelled ${JSON.stringify(splitLabels)} rather than PREV LAST and THIS CLIP`)
      if (!splitView.splitFrameHidden) problems.push('the export frame enclosure is not hidden while a trim is in hand')
      if (!splitView.splitGone) problems.push('the two-up view outlived the handle it belongs to')
      // THE SKIMMER STAYS PUT while a handle is dragged: the preview follows the HANDLE, so the reader keeps
      // the place they set the skimmer to rather than having it driven onto the landing frame.
      if (Number(splitView.playheadBefore) !== Number(splitView.playheadDuring)) problems.push(`dragging a trim handle moved the skimmer from ${splitView.playheadBefore}s to ${splitView.playheadDuring}s, so the reader's own place was lost`)
    }
    // THE AUDIO LANE'S OWN CONTROLS. An added track is a lane of its own and gets the same trim handles the
    // video lane's clips do, and a [+] whose panel offers ADD SOURCE; a fade on it is not written by the
    // encoder, so the fade items are disabled and say so rather than drawing a ramp the file would not hold.
    const audioLane = result.audioLane
    if (!audioLane) problems.push('the audio-lane drive reported nothing')
    else {
      if (audioLane.laneCount !== 2) problems.push(`the multitrack job drew ${audioLane.laneCount} lanes rather than a video lane and one audio track`)
      if (audioLane.audioHandles !== 2) problems.push(`the added audio track's clip drew ${audioLane.audioHandles} trim handles rather than two`)
      if (audioLane.audioSplitPanes !== 0) problems.push(`dragging a SOUND lane's handle drew ${audioLane.audioSplitPanes} split-view panes; there is no frame to judge a cut against on a sound lane`)
      if (!audioLane.audioPlayheadStayed) problems.push('dragging a sound lane\u2019s handle moved the skimmer, which is the reader\u2019s own place')
      if (!audioLane.hasBoundary) problems.push('the added audio track\'s clip drew no [+]')
      if (String(audioLane.audioPanelTitle ?? '') !== 'FADE IN') problems.push(`the added track's [+] panel is headed ${JSON.stringify(audioLane.audioPanelTitle)} rather than FADE IN`)
      // A fade on an added track IS written now, so the control is offered, not gated — and choosing it files
      // a record under THAT track's own clip key, not under the timeline's shared head key.
      if (audioLane.fadeDisabled) problems.push('the added track\'s [+] panel still disables the fade')
      if (String(audioLane.blockedNote ?? '') !== '') problems.push(`the added track's [+] panel still says the fade is unavailable: ${JSON.stringify(audioLane.blockedNote)}`)
      if (!audioLane.audioAddSource) problems.push('the added track\'s [+] panel offers no ADD SOURCE')
      const fadeKeys = (audioLane.fadeKeys || []).map((key) => String(key))
      if (!fadeKeys.some((key) => key.endsWith('::head'))) problems.push(`choosing FADE on the added track wrote no head fade for it: ${JSON.stringify(fadeKeys)}`)
      if (fadeKeys.some((key) => key === '#head' || key === '#tail')) problems.push(`the added track's fade was filed under the timeline's own edge key, which the main lane shares: ${JSON.stringify(fadeKeys)}`)
    }
    // A QUICK LOOK TRIM FROM THE QUEUE LANDS ON A DIRTY WINDOW. The helper's points reach their clip and the
    // window's own trim of another clip survives — the case the trims-in-`editableSlice` change broke.
    const qlMerge = result.quickLookMerge
    if (!qlMerge) problems.push('the quick-look merge drive reported nothing')
    else {
      const labels = (qlMerge.afterPushLabels || []).map((value) => String(value ?? ''))
      if (labels.length !== 2) problems.push(`the merge drive drew ${labels.length} clips rather than two`)
      else {
        if (!labels[1].includes('00:00:02')) problems.push(`the queue's QUICK LOOK trim did not reach the second clip: ${JSON.stringify(labels[1])}`)
        if (qlMerge.windowTrim == null || labels[0] !== qlMerge.windowTrim) problems.push(`the queue's push dropped the window's own trim of the first clip: ${JSON.stringify([qlMerge.windowTrim, labels[0]])}`)
      }
    }
    // RESET TRIM AND REPLACE SOURCE from the clip's menu.
    const repairs = result.clipRepairs
    if (!repairs) problems.push('the clip-repairs drive reported nothing')
    else {
      if (repairs.resetDisabled) problems.push('RESET TRIM is out of reach on a clip that HAS a trim')
      if (!String(repairs.afterReset ?? '').includes('00:00:12')) problems.push(`RESET TRIM left the clip at ${JSON.stringify(repairs.afterReset)} rather than the whole 12s source`)
      if (String(repairs.afterReset ?? '').includes('TRIMMED')) problems.push(`RESET TRIM left the clip marked TRIMMED: ${JSON.stringify(repairs.afterReset)}`)
      const ids = (repairs.repairIds || []).map((value) => String(value ?? ''))
      if (ids.length !== 2) problems.push(`REPLACE SOURCE sent ${ids.length} clip ids rather than two`)
      else {
        if (ids[0] !== 'pair-0') problems.push(`REPLACE SOURCE re-id'd the clip it did not replace: ${JSON.stringify(ids)}`)
        if (ids[1] === 'pair-1') problems.push('REPLACE SOURCE gave the replaced clip no id of its own, so the old clip’s records would follow it')
      }
      if (repairs.repairTrims && Object.prototype.hasOwnProperty.call(repairs.repairTrims, 'pair-0')) problems.push(`RESET TRIM left the record behind: ${JSON.stringify(repairs.repairTrims)}`)
    }
    // A PLACEHOLDER IN THE CLIP'S OWN PLACE, on any lane — the answer that works where REPLACE SOURCE cannot.
    const replaceBlank = result.replaceBlank
    if (!replaceBlank) problems.push('the replace-with-blank drive reported nothing')
    else {
      if (!replaceBlank.offered) problems.push('a VIDEO clip offered no REPLACE WITH BLANK')
      if (!String(replaceBlank.path ?? '').startsWith('placeholder:video:')) problems.push(`REPLACE WITH BLANK left ${JSON.stringify(replaceBlank.path)} rather than a blank`)
      // AND IT KEEPS THE CLIP'S OWN LENGTH rather than the file's: the clip this drive replaces is TRIMMED to
      // 6s-10s, so it stands at 4s and the blank takes a 4s trim — the stamp the reader was looking at does not
      // move, which is the whole of "the same length".
      if (!(Math.abs(Number(replaceBlank.length) - 4) < 0.6)) problems.push(`REPLACE WITH BLANK did not keep the clip's own length: trim ${JSON.stringify(replaceBlank.length)} against the clip's 4s (the file is 12s)`)
      if (!String(replaceBlank.shown ?? '').includes('00:00:04')) problems.push(`REPLACE WITH BLANK left the clip reading ${JSON.stringify(replaceBlank.shown)} rather than its own 4s`)
    }
    const replaceSilence = result.replaceSilence
    if (!replaceSilence) problems.push('the replace-with-silence drive reported nothing')
    else {
      if (!replaceSilence.offered) problems.push('an AUDIO TRACK offered no REPLACE WITH SILENCE')
      if (!replaceSilence.source?.disabled) problems.push('REPLACE SOURCE was offered on an added audio track, whose file is not in the source list')
      if (!replaceSilence.source?.titled) problems.push('the REPLACE SOURCE that cannot be used on a track said nothing about why')
      if (!String(replaceSilence.trackPath ?? '').startsWith('placeholder:audio:')) problems.push(`REPLACE WITH SILENCE left the track at ${JSON.stringify(replaceSilence.trackPath)} rather than a silence`)
      // The track is the WHOLE of its 12s file, so the silence takes 12s — the pair with the trimmed clip above
      // shows the length follows the CLIP, not the file it replaced.
      if (!(Math.abs(Number(replaceSilence.length) - 12) < 0.6)) problems.push(`REPLACE WITH SILENCE did not keep the track's length: trim ${JSON.stringify(replaceSilence.length)} against the fixture's 12s`)
      if (!String(replaceSilence.shown ?? '').includes('00:00:12')) problems.push(`REPLACE WITH SILENCE left the track reading ${JSON.stringify(replaceSilence.shown)} rather than its own 12s`)
    }
    // ASKED OF A SELECTION, it runs on EVERY clip in hand and each takes its OWN lane's kind.
    const replaceMixed = result.replaceMixed
    if (!replaceMixed) problems.push('the mixed replace drive reported nothing')
    else {
      if (replaceMixed.label !== 'REPLACE WITH BLANK / SILENCE (2)') problems.push(`a mixed selection's replace item reads ${JSON.stringify(replaceMixed.label)} rather than naming both kinds and the count`)
      if (!String(replaceMixed.source ?? '').startsWith('placeholder:video:')) problems.push(`the VIDEO clip of a mixed selection became ${JSON.stringify(replaceMixed.source)} rather than a blank`)
      if (!String(replaceMixed.track ?? '').startsWith('placeholder:audio:')) problems.push(`the AUDIO track of a mixed selection became ${JSON.stringify(replaceMixed.track)} rather than a silence`)
      if (!(Math.abs(Number(replaceMixed.sourceLength) - 12) < 0.6)) problems.push(`the video clip's length was not kept across a multi-replace: ${JSON.stringify(replaceMixed.sourceLength)}`)
      if (!(Math.abs(Number(replaceMixed.trackLength) - 12) < 0.6)) problems.push(`the track's length was not kept across a multi-replace: ${JSON.stringify(replaceMixed.trackLength)}`)
    }
    // THE TIMELINE KICKER'S UNIT MENU.
    const stampMenu = result.stampMenu
    if (!stampMenu) problems.push('the stamp-menu drive reported nothing')
    else {
      const items = (stampMenu.stampItems || []).map((value) => String(value ?? ''))
      if (!(items.includes('TIMESTAMP') && items.includes('FRAMESTAMP'))) problems.push(`the kicker's menu does not offer both units: ${JSON.stringify(items)}`)
      if (stampMenu.afterStamp === stampMenu.beforeStamp) problems.push(`choosing FRAMESTAMP left the clip's line unchanged: ${JSON.stringify(stampMenu.afterStamp)}`)
      if (stampMenu.savedMode !== 'framestamp') problems.push(`the chosen unit was not written back as a setting: ${JSON.stringify(stampMenu.savedMode)}`)
    }
    // THE MODE FOLLOWS THE LIST: duplicating a CONVERT's only source makes the job a STITCH, on screen too.
    const modeChange = result.modeChange
    if (!modeChange) problems.push('the mode-change drive reported nothing')
    else {
      if (modeChange.beforeMode !== 'TRANSCODE') problems.push(`the CONVERT job's timeline did not open reading TRANSCODE: ${JSON.stringify(modeChange.beforeMode)}`)
      if (modeChange.clips !== 2) problems.push(`duplicating the source left ${modeChange.clips} clips rather than two`)
      if (modeChange.afterMode !== 'STITCH') problems.push(`duplicating a CONVERT's source did not make the window a STITCH: ${JSON.stringify(modeChange.afterMode)}`)
    }
    // THE EMPTY AUDIO LANE: somewhere to add sound in any mode, with a [+] offering ADD SOURCE alone.
    const emptyLane = result.emptyLane
    if (!emptyLane) problems.push('the empty-lane drive reported nothing')
    else {
      if (emptyLane.laneCount !== 2) problems.push(`a CONVERT with no audio drew ${emptyLane.laneCount} lanes rather than a video lane and an empty AUDIO lane`)
      if (emptyLane.hasClip) problems.push('the empty AUDIO lane drew a clip')
      if (!emptyLane.hasMark) problems.push('the empty AUDIO lane drew no [+]')
      if (!String(emptyLane.panelTitle ?? '').includes('EMPTY')) problems.push(`the empty lane's [+] panel is headed ${JSON.stringify(emptyLane.panelTitle)} rather than naming the empty lane`)
      const emptyButtons = (emptyLane.buttons || []).map((value) => String(value ?? ''))
      if (!emptyButtons.includes('ADD SOURCE')) problems.push(`the empty lane's [+] panel offers no ADD SOURCE: ${JSON.stringify(emptyButtons)}`)
      if (!emptyButtons.includes('ADD SILENCE')) problems.push(`the empty lane's [+] panel offers no ADD SILENCE: ${JSON.stringify(emptyButtons)}`)
      if (emptyButtons.includes('FADE')) problems.push(`the empty lane's [+] panel offers a FADE with no clip to fade: ${JSON.stringify(emptyButtons)}`)
      // ADD SILENCE places a placeholder named `SILENCE 1` — not a scheme where a file name would go — and it
      // is drawn with the same two trim handles every clip has, which is what makes it stretchable.
      if (!emptyLane.silencePlaced) problems.push(`clicking ADD SILENCE placed no clip named SILENCE 1: ${JSON.stringify(emptyLane.silenceNames)}`)
      if (emptyLane.silenceHandles !== 2) problems.push(`the SILENCE clip drew ${emptyLane.silenceHandles} trim handles rather than two`)
    }
    // A BLANK IS PREVIEWED IN THE MONITOR, not only boxed on the timeline. Its colour is painted into a box of
    // the monitor's own — which has to have a SIZE, or the colour goes into nothing and the monitor shows the
    // frame's black while the timeline's clip box, painting the colour itself, shows it.
    const blankPreview = result.blankPreview
    if (!blankPreview) problems.push('the blank-preview drive reported nothing')
    else {
      if (!blankPreview.clipPlaced) problems.push('the BLANK was not drawn on the timeline')
      const clipFill = String(blankPreview.clipBackground ?? '')
      const monitorFill = String(blankPreview.monitorBackground ?? '')
      if (clipFill !== 'rgb(204, 51, 68)') problems.push(`the timeline box is not the clip's own colour: ${clipFill} rather than rgb(204, 51, 68)`)
      if (!blankPreview.monitorPresent) problems.push('the monitor drew no blank picture at all')
      if (!(blankPreview.monitorWidth > 0 && blankPreview.monitorHeight > 0)) problems.push(`the monitor's blank box has no size: ${blankPreview.monitorWidth}x${blankPreview.monitorHeight}`)
      if (monitorFill !== clipFill) problems.push(`the monitor's blank is ${monitorFill} while the timeline's is ${clipFill}`)
      // The transport must carry the playhead THROUGH a blank, which has no element to advance it.
      if (blankPreview.playStarted && !(blankPreview.reached > blankPreview.blankStart + 0.6)) problems.push(`the transport stalled on the blank: the playhead reached ${blankPreview.reached}s from its start at ${blankPreview.blankStart}s`)
      if (blankPreview.playStarted && blankPreview.reached < 0) problems.push('the playhead could not be read while playing over a blank')
      // THE VIDEO CODEC LINE, which the inspector had only for the sound — so a picture's own codec could not
      // be read at all, while its AUDIO CODEC could.
      if (blankPreview.videoCodecLine !== 'H264') problems.push(`the inspector draws no VIDEO CODEC line for a video clip: ${JSON.stringify(blankPreview.videoCodecLine)}`)
      if (!blankPreview.audioCodecLine) problems.push(`the inspector draws no AUDIO CODEC line, so the pair cannot be compared: ${JSON.stringify(blankPreview.audioCodecLine)}`)
      // THE FILL COLOR, as a SWATCH on the label's own row and in the value column the stamps above occupy —
      // not an elongated well stretched across the row.
      if (blankPreview.fillLabel !== 'FILL COLOR') problems.push(`the BLANK's colour is on a row labelled ${JSON.stringify(blankPreview.fillLabel)} rather than FILL COLOR`)
      if (!blankPreview.swatchInValueColumn) problems.push("the BLANK's colour swatch is not in the row's value column")
      if (blankPreview.swatchWidth !== blankPreview.swatchHeight) problems.push(`the BLANK's colour control is ${blankPreview.swatchWidth}x${blankPreview.swatchHeight} rather than a square`)
      if (!(blankPreview.swatchWidth > 0 && blankPreview.swatchWidth <= 24)) problems.push(`the BLANK's colour swatch is ${blankPreview.swatchWidth}px across, which is not a small square`)
      if (String(blankPreview.swatchValue) !== '#cc3344') problems.push(`the BLANK's swatch shows ${JSON.stringify(blankPreview.swatchValue)} rather than its own colour`)
    }
    // THE FIRST SOUND ASKS HOW THE TRACKS RELATE.
    const audioAsk = result.audioAsk
    if (!audioAsk) problems.push('the audio-ask drive reported nothing')
    else {
      const askButtons = (audioAsk.askButtons || []).map((value) => String(value ?? ''))
      if (!(askButtons.includes('MULTI-TRACK') && askButtons.includes('STITCH TRACKS'))) problems.push(`the first-sound question does not offer both arrangements: ${JSON.stringify(askButtons)}`)
      if (audioAsk.comboMode !== 'stitch') problems.push(`choosing STITCH TRACKS did not reach the queue as comboMode: ${JSON.stringify(audioAsk.comboMode)}`)
      if (audioAsk.trackCount !== 1) problems.push(`the answered add left ${audioAsk.trackCount} tracks rather than one`)
      if (audioAsk.lanesAfterAsk !== 2) problems.push(`a sequenced track did not land on one lane beside the video: ${audioAsk.lanesAfterAsk} lanes`)
    }
    // AN ALL-SOUND STITCH HAS NO TRACK LANE: a [+] on it adds the source to the SEQUENCE, so a clip appears
    // rather than a track that no lane would draw and the encoder's stitch path would not write.
    const soundStitchAdd = result.soundStitchAdd
    if (!soundStitchAdd) problems.push('the stitch-of-sounds [+] drive reported nothing')
    else {
      if (soundStitchAdd.headTitle !== 'FADE IN FROM SILENCE') problems.push(`an all-sound lane's edge fade is headed ${JSON.stringify(soundStitchAdd.headTitle)} rather than FADE IN FROM SILENCE`)
      if (soundStitchAdd.after !== soundStitchAdd.before + 1) problems.push(`the [+] on a stitch of sounds added ${soundStitchAdd.after - soundStitchAdd.before} clips rather than one`)
      if (soundStitchAdd.sourceCount !== 3) problems.push(`the added sound did not land in the sequence: ${soundStitchAdd.sourceCount} sources`)
      if (soundStitchAdd.trackCount !== 0) problems.push(`the added sound was routed to ${soundStitchAdd.trackCount} track(s) on a job with no track lane`)
    }
    // THE DELETE KEY REACHES AN ADDED AUDIO TRACK, and KEEP IT dismisses the question.
    const trackDelete = result.trackDelete
    if (!trackDelete) problems.push('the track-delete drive reported nothing')
    else {
      if (!String(trackDelete.head ?? '').startsWith('REMOVE ')) problems.push(`the Delete key did not ask about an added audio track: ${JSON.stringify(trackDelete.head)}`)
      if (trackDelete.lanesAfter !== trackDelete.lanesBefore - 1) problems.push(`removing an audio track left ${trackDelete.lanesAfter} lanes rather than ${trackDelete.lanesBefore - 1}`)
      if (trackDelete.tracksAfter !== 1) problems.push(`the patch carried ${trackDelete.tracksAfter} tracks rather than one`)
    }
    const keepIt = result.keepIt
    if (!keepIt) problems.push('the KEEP IT drive reported nothing')
    else {
      if (keepIt.menuOpen) problems.push('KEEP IT re-opened the clip menu rather than dismissing the question')
      if (keepIt.clips !== 1) problems.push(`KEEP IT left ${keepIt.clips} clips rather than the one it started with`)
    }
    // AN AUDIO LANE'S FADE IS HEARD: at the head of a 1s fade the track's element is at zero, and without the
    // fade it is at full level.
    const audioFadePreview = result.audioFadePreview
    if (!audioFadePreview) problems.push('the audio-fade preview drive reported nothing')
    else {
      if (!(audioFadePreview.faded !== null && audioFadePreview.faded < 0.05)) problems.push(`a 1s head fade left the track's element at ${audioFadePreview.faded} rather than near zero`)
      if (!(audioFadePreview.plain !== null && audioFadePreview.plain > 0.9)) problems.push(`a track with no fade was not at full level: ${audioFadePreview.plain}`)
    }
    // A CLIP'S OWN MUTE, from its context menu: the item is offered, the box is shaded, and the mute reaches
    // the queue as the clip's embedded record.
    const clipMute = result.clipMute
    if (!clipMute) problems.push('the clip-mute drive reported nothing')
    else {
      if (!clipMute.hadItem) problems.push('a clip with sound offered no MUTE CLIP in its context menu')
      if (clipMute.shadedBefore) problems.push('a clip was drawn muted before it was muted')
      // A PICTURE'S SOUND IS NOT THE PICTURE: muting it must not dim or hatch the frames, only mark the sound.
      if (clipMute.shadedAfter) problems.push('muting a PICTURE clip shaded its box: the frames are still there')
      if (clipMute.markedBefore) problems.push('a clip’s sound was marked dropped before it was muted')
      if (!clipMute.markedAfter) problems.push('muting a picture clip did not mark its soundtrack on the clip itself')
      if (!(clipMute.mutedIndexes || []).length) problems.push(`muting a clip wrote no muted stream to the queue: ${JSON.stringify(clipMute.mutedIndexes)}`)
    }
    // A PINCH INSIDE THE FRAME CROPS; ONE OUTSIDE IT ZOOMS THE VIEWER, and neither does the other's job.
    const pinch = result.pinch
    if (!pinch) problems.push('the pinch drive reported nothing')
    else {
      if (pinch.bandsBefore !== 0) problems.push(`an uncropped clip drew ${pinch.bandsBefore} crop bands before any pinch`)
      if (!(pinch.bandsAfterCropPinch > 0)) problems.push('a pinch inside the frame drew no crop: the picture was not scaled')
      if (pinch.zoomAfterCropPinch !== pinch.zoomBeforePinch) problems.push(`a pinch inside the frame moved the viewer's zoom from ${JSON.stringify(pinch.zoomBeforePinch)} to ${JSON.stringify(pinch.zoomAfterCropPinch)}`)
      if (!pinch.zoomAfterViewerPinch || pinch.zoomAfterViewerPinch === pinch.zoomBeforePinch) problems.push(`a pinch outside the frame left the viewer's zoom at ${JSON.stringify(pinch.zoomAfterViewerPinch)}`)
      if (pinch.bandsAfterViewerPinch !== pinch.bandsAfterCropPinch) problems.push(`a pinch outside the frame changed the crop too (${pinch.bandsAfterCropPinch} bands became ${pinch.bandsAfterViewerPinch})`)
      if (!pinch.crop || !(pinch.crop.left > 0 || pinch.crop.top > 0 || pinch.crop.right > 0 || pinch.crop.bottom > 0)) problems.push(`the pinch wrote no crop to the job: ${JSON.stringify(pinch.crop)}`)
    }
    // RESOLUTION SAYS CUSTOM WHILE AN EXACT SIZE OVERRIDES IT — the named resolution would be naming a figure the
    // export does not use. And clearing the size puts the name back, so the row is a readout of what is in force.
    const customFrame = result.customFrame
    if (!customFrame) problems.push('the exact-size drive reported nothing')
    else {
      if (customFrame.value !== 'custom') problems.push(`RESOLUTION reads ${JSON.stringify(customFrame.value)} while an exact size overrides it`)
      if (customFrame.label !== 'CUSTOM') problems.push(`RESOLUTION is written ${JSON.stringify(customFrame.label)} while an exact size overrides it`)
      if (!customFrame.offersCustom) problems.push('RESOLUTION offers no CUSTOM entry to carry the state')
      if (!customFrame.customDisabled) problems.push('the CUSTOM entry can be chosen from the list, though the size fields are where a custom size is set')
      if (customFrame.clearedValue !== '1080p') problems.push(`clearing the exact size left RESOLUTION reading ${JSON.stringify(customFrame.clearedValue)} rather than 1080p`)
    }
    // A clip that IS sound is the other half of that rule: the box is hatched, because the sound is the whole of it.
    const soundClipMute = result.soundClipMute
    if (!soundClipMute) problems.push('the sound-clip mute drive reported nothing')
    else {
      if (!soundClipMute.hadItem) problems.push('a clip of sound offered no MUTE CLIP in its context menu')
      if (soundClipMute.shadedBefore) problems.push('a clip of sound was drawn muted before it was muted')
      if (!soundClipMute.shadedAfter) problems.push('muting a clip OF SOUND did not shade its box, which is all there is of it')
    }
    // A mute on a COMBO's clip reaches the MONITOR, which used to apply it only where the in-place controls
    // were offered.
    const comboMute = result.comboMute
    if (!comboMute) problems.push('the combo-mute drive reported nothing')
    else if (comboMute.videoMuted !== true) problems.push(`a clip muted in a COMBO was still audible in the monitor: video element muted=${JSON.stringify(comboMute.videoMuted)}`)
    // ADD SOURCE ON A MULTI-TRACK'S VIDEO LANE adds the picture to the join.
    const videoAdd = result.videoAdd
    if (!videoAdd) problems.push('the video-lane ADD SOURCE drive reported nothing')
    else {
      if (videoAdd.after !== videoAdd.before + 1) problems.push(`ADD SOURCE on a multi-track's video lane added ${videoAdd.after - videoAdd.before} clips rather than one`)
      if (videoAdd.sourceCount !== 2) problems.push(`the added picture did not land in the join: ${videoAdd.sourceCount} sources`)
      if (!(videoAdd.minWidth > 1)) problems.push(`an added picture drew at ${videoAdd.minWidth}px: its source was never probed, so it had no length`)
    }
    // A MUTE LANDS ON THE CLIP IT WAS PUT ON, not on the lane's first clip.
    const stitchMute = result.stitchMute
    if (!stitchMute) problems.push('the stitch-mute drive reported nothing')
    else {
      if (stitchMute.count !== 2) problems.push(`a stitch of two sounds drew ${stitchMute.count} elements rather than two`)
      if (stitchMute.firstMuted !== false) problems.push(`muting a stitch's SECOND clip silenced the first: ${JSON.stringify(stitchMute.firstMuted)}`)
      if (stitchMute.secondMuted !== true) problems.push(`muting a stitch's second clip did not silence it: ${JSON.stringify(stitchMute.secondMuted)}`)
    }
    const seqMute = result.seqMute
    if (!seqMute) problems.push('the sequenced-mute drive reported nothing')
    else {
      if (seqMute.count !== 2) problems.push(`a sequenced lane of two tracks drew ${seqMute.count} elements rather than two`)
      if (seqMute.firstMuted !== false) problems.push(`muting a sequenced lane's second track silenced the first: ${JSON.stringify(seqMute.firstMuted)}`)
      if (seqMute.secondMuted !== true) problems.push(`muting a sequenced lane's second track did not silence it: ${JSON.stringify(seqMute.secondMuted)}`)
    }
    // A COMBO'S OWN MODE, IN THE TITLE AND ON THE LANES.
    const comboMode = result.comboMode
    if (!comboMode) problems.push('the combo-mode drive reported nothing')
    else {
      if (comboMode.comboStitchTitle !== 'STITCH UP MEDIA // EDIT JOB // COMBO (STITCH TRACKS)') problems.push(`a sequenced COMBO's title reads ${JSON.stringify(comboMode.comboStitchTitle)}`)
      if (comboMode.comboStitchLanes !== 2) problems.push(`a sequenced COMBO drew ${comboMode.comboStitchLanes} lanes rather than the video and one sequenced audio lane`)
      if (comboMode.comboMultiTitle !== 'STITCH UP MEDIA // EDIT JOB // COMBO (MULTI-TRACK)') problems.push(`a stacked COMBO's title reads ${JSON.stringify(comboMode.comboMultiTitle)}`)
      if (comboMode.comboMultiLanes !== 3) problems.push(`a stacked COMBO drew ${comboMode.comboMultiLanes} lanes rather than the video and one lane per track`)
    }
    // HOW SEVERAL AUDIO LANES GO INTO THE FILE: the TRACK OUTPUT setting, offered where the file can carry
    // either answer and refused (with its reason) where it cannot.
    const trackOutput = result.trackOutput
    if (!trackOutput) problems.push('the track-output drive reported nothing')
    else {
      if (!trackOutput.laneDrawn) problems.push('a multi-track with lanes drew no TRACK OUTPUT control in the AUDIO pane')
      if (trackOutput.laneValue !== 'separate') problems.push(`a job that says nothing laid its lanes out as ${JSON.stringify(trackOutput.laneValue)} rather than a stream each`)
      if (trackOutput.laneDisabled) problems.push('TRACK OUTPUT was disabled on a job whose container can carry either layout')
      if (String(trackOutput.laneOptions) !== 'separate:on,mixdown:on') problems.push(`TRACK OUTPUT offered ${JSON.stringify(trackOutput.laneOptions)} rather than both entries choosable`)
      if (trackOutput.laneChose !== 'mixdown') problems.push(`choosing MIXDOWN did not reach the queue as the preset: ${JSON.stringify(trackOutput.laneChose)}`)
      // THE CLIPPING GUARD, offered only for a sum: not drawn while the lanes are apart, drawn once they are
      // summed, OFF by default, and reaching the queue when it is turned on.
      if (trackOutput.lanePreventBefore) problems.push('PREVENT CLIPPING was drawn while the lanes were still separate, where nothing is added to anything')
      if (!trackOutput.lanePreventShown) problems.push('a MIXDOWN offered no PREVENT CLIPPING control')
      if (trackOutput.lanePreventDefault !== false) problems.push(`PREVENT CLIPPING did not start OFF: ${JSON.stringify(trackOutput.lanePreventDefault)}`)
      if (trackOutput.laneGuard !== true) problems.push(`turning PREVENT CLIPPING on did not reach the queue: ${JSON.stringify(trackOutput.laneGuard)}`)
      if (trackOutput.sequencedPrevent) problems.push('PREVENT CLIPPING was offered on a SEQUENCED set, which is concatenated rather than summed')
      if (!trackOutput.wavPrevent) problems.push('PREVENT CLIPPING was withheld on a wav, whose lanes are summed and can clip')
      if (!trackOutput.drawingPrevent) problems.push('PREVENT CLIPPING was withheld on a DRAWING, whose own graph sums the lanes and is guarded too')
      if (!trackOutput.sequencedDisabled) problems.push('TRACK OUTPUT was offered on a SEQUENCED set of tracks, which is one stream already')
      if (trackOutput.sequencedValue !== 'mixdown') problems.push(`a sequenced set read as ${JSON.stringify(trackOutput.sequencedValue)} rather than the one stream it already is`)
      if (!String(trackOutput.sequencedNote || '').includes('SEQUENCED')) problems.push(`a sequenced set gave no reason on the setting: ${JSON.stringify(trackOutput.sequencedNote)}`)
      if (trackOutput.wavDisabled) problems.push('TRACK OUTPUT was disabled on a one-track container rather than refusing only SEPARATE')
      if (String(trackOutput.wavOptions) !== 'separate:off,mixdown:on') problems.push(`a wav export offered ${JSON.stringify(trackOutput.wavOptions)} rather than MIXDOWN alone`)
      if (trackOutput.wavValue !== 'mixdown') problems.push(`a one-track container read as ${JSON.stringify(trackOutput.wavValue)} rather than the sum it will write`)
      if (!String(trackOutput.wavNote || '').includes('CARRIES ONE AUDIO TRACK')) problems.push(`a one-track container named no reason: ${JSON.stringify(trackOutput.wavNote)}`)
      if (!trackOutput.drawingDisabled) problems.push('TRACK OUTPUT was offered on a DRAWING, which builds its own mix')
      if (trackOutput.drawingValue !== 'mixdown') problems.push(`a drawing read as ${JSON.stringify(trackOutput.drawingValue)} rather than the mix it draws`)
      if (!String(trackOutput.drawingNote || '').includes('SUMM')) problems.push(`a drawing gave no reason on the setting: ${JSON.stringify(trackOutput.drawingNote)}`)
    }
    const embedded = result.embeddedAudio
    if (!embedded) problems.push('the embedded-audio drive reported nothing')
    else {
      if (!(embedded.streamRows >= 1)) problems.push(`a video that carries a soundtrack offered ${JSON.stringify(embedded.streamRows)} embedded-stream rows in PROPERTIES`)
      if (embedded.dotDimmedBefore) problems.push('the clip\u2019s own audio indicator started dimmed')
      if (!embedded.dotDimmedAfter) problems.push('muting the only embedded stream did not dim the clip\u2019s audio indicator')
      if (!(embedded.embedKeys || []).length) problems.push('a mute on an embedded stream did not reach the queue as embeddedAudio')
      const extractTrack = embedded.extractTrack
      if (!extractTrack || extractTrack.streamIndex !== 0 || !extractTrack.sourceClipId) problems.push(`EXTRACT AUDIO TO TRACK did not land a track naming the stream it came from: ${JSON.stringify(extractTrack)}`)
    }
    // A PER-CLIP LEVEL ON A SOUND SOURCE.
    const soundLevel = result.soundLevel
    if (!soundLevel) problems.push('the sound-level drive reported nothing')
    else {
      if (!soundLevel.hasField) problems.push('a sound clip offered no LEVEL field in PROPERTIES')
      if (soundLevel.gainDb !== -15) problems.push(`a sound clip\u2019s level did not reach the queue as embeddedAudio: ${JSON.stringify(soundLevel.gainDb)}`)
    }
    // A TRACK'S OWN LEVEL, ON ITS LANE.
    const trackGain = result.trackGain
    if (!trackGain) problems.push('the track-gain drive reported nothing')
    else {
      if (trackGain.shown !== '0') problems.push(`a track\u2019s LEVEL started at ${JSON.stringify(trackGain.shown)} rather than unity`)
      if (trackGain.gainDb !== -12) problems.push(`a track\u2019s LEVEL did not reach the queue as its own gainDb: ${JSON.stringify(trackGain.gainDb)}`)
    }
    // SHIFT SELECTION, GROUP RESET TRIM AND GROUP REMOVE.
    const groups = result.timelineGroups
    if (!groups) problems.push('the group-selection drive reported nothing')
    else {
      if (groups.groupSelected !== 3) problems.push(`Shift selected ${groups.groupSelected} clips rather than the run of three`)
      if (!/RESET TRIM \(3\)/.test(String(groups.resetLabel ?? ''))) problems.push(`the group\u2019s RESET TRIM reads ${JSON.stringify(groups.resetLabel)} rather than naming the three`)
      if (groups.groupTrimPoints != null) problems.push(`RESET TRIM on a group left trims behind: ${JSON.stringify(groups.groupTrimPoints)}`)
      if (!/REMOVE 2 CLIPS/.test(String(groups.removeHead ?? ''))) problems.push(`the group removal is headed ${JSON.stringify(groups.removeHead)}`)
      if (groups.remaining !== 1) problems.push(`removing two of three clips left ${JSON.stringify(groups.remaining)}`)
    }
    // THE SPLIT: a bare C cuts the selected clip in two at the skimmer.
    const split = result.splitClip
    if (!split) problems.push('the split drive reported nothing')
    else {
      if (split.before !== 1) problems.push(`the split drive started with ${split.before} clips rather than one`)
      if (split.after !== 2) problems.push(`pressing C made ${split.after} clips rather than two (key gave ${split.afterKey}, menu disabled ${JSON.stringify(split.menuDisabled)}, skimmer ${JSON.stringify(split.readout)} of ${JSON.stringify(split.clipText)})`)
      if (split.paths !== 2 || split.halves !== 2 || split.idCount !== 2) problems.push(`the split\u2019s lists do not line up: paths ${split.paths}, halves ${split.halves}, ids ${split.idCount} (${JSON.stringify(split.trims)})`)
    }
    // THE CAPTIONS: a lane of cue blocks under the clips they caption, a click that seeks, and a tab whose
    // edits reach the queue. The lane is read on a job with none first, because a lane drawn for every job would
    // pass every check below while telling a reader their job has captions it does not have.
    const captions = result.captions
    if (!captions) problems.push('the captions drive reported nothing')
    else {
      if (captions.headsBefore !== 0 || captions.blocksBefore !== 0) problems.push(`a job with no subtitle drew ${captions.headsBefore} caption head(s) and ${captions.blocksBefore} cue block(s)`)
      if (captions.heads !== 1) problems.push(`a job with captions drew ${captions.heads} caption lane head(s) rather than one`)
      if (captions.clips !== 1) problems.push(`the captioned job drew ${captions.clips} clips rather than the one it has \u2014 a subtitle must never become a clip`)
      if (captions.blocks !== 2) problems.push(`the lane drew ${captions.blocks} cue block(s) rather than the two on the job: ${JSON.stringify(captions.blockTexts)}`)
      if (!String(captions.blockTexts).includes('FIRST CAPTION')) problems.push(`the cue blocks carry ${JSON.stringify(captions.blockTexts)} rather than the caption's own words`)
      if (captions.toggle && captions.toggle.checked) problems.push('BURN-IN CAPTIONS starts checked, though this job has not asked to burn anything')
      if (captions.toggle && captions.toggle.disabled) problems.push('BURN-IN CAPTIONS is locked for a job that has a subtitle and an encoded picture')
      if (!captions.burnIn || captions.burnIn.checked !== true || captions.burnIn.disabled !== false) problems.push(`turning BURN-IN CAPTIONS on left it ${JSON.stringify(captions.burnIn)}`)
      if (captions.appliedBurnIn !== true) problems.push(`BURN-IN CAPTIONS did not reach the preset: ${JSON.stringify(captions.appliedBurnIn)}`)
      // THE LANE'S MARK IS THE PREVIEW SWITCH.
      const head = captions.ccHead
      if (!head || head.shown !== true) problems.push(`the caption lane's mark starts ${JSON.stringify(head && head.shown)} rather than shown`)
      else {
        if (head.hidden !== true) problems.push('clicking the caption lane\u2019s mark did not invert it to hidden')
        if (!head.overlayHidden) problems.push('the caption is still drawn over the monitor after it was hidden')
        if (!head.overlayShownAgain) problems.push('the caption did not come back when the mark was clicked again')
      }
      // THE CUE'S OWN MENU, with the one command it must carry.
      const menu = captions.cueMenu
      if (!menu) problems.push('the caption block reported no context menu')
      else {
        if (String(menu.head) !== 'CAPTION 1') problems.push(`the caption menu is headed ${JSON.stringify(menu.head)} rather than CAPTION 1`)
        if (!(menu.items || []).includes('REMOVE CAPTION')) problems.push(`the caption menu offers ${JSON.stringify(menu.items)} rather than REMOVE CAPTION`)
        if (menu.rowsAfterRemove !== 1 || menu.blocksAfterRemove !== 1) problems.push(`REMOVE CAPTION left ${JSON.stringify(menu.rowsAfterRemove)} row(s) and ${JSON.stringify(menu.blocksAfterRemove)} block(s)`)
        if (menu.cuesAfterRemove !== 1) problems.push(`REMOVE CAPTION did not reach the queue: the job still carries ${JSON.stringify(menu.cuesAfterRemove)} cues`)
      }
      // The cue's block and the skimmer are two readings of the SAME figure, so a click that seeks has to leave the
      // skimmer INSIDE the block that was clicked — under the pointer for a real click, at the block's middle for one
      // with no pointer in it. Read against the block's own bounds: a skimmer left where it was, or moved to a nearby
      // cue, both pass an inequality and neither is the rule.
      const cueLeft = parseFloat(String(captions.secondCueLeft))
      const cueWidth = parseFloat(String(captions.secondCueWidth))
      const onCue = parseFloat(String(captions.playheadOnCue))
      if (!(Number.isFinite(onCue) && onCue >= cueLeft - 0.5 && onCue <= cueLeft + cueWidth + 0.5)) problems.push(`clicking a cue left the skimmer at ${JSON.stringify(captions.playheadOnCue)} rather than inside the block ${JSON.stringify(captions.secondCueLeft)}+${JSON.stringify(captions.secondCueWidth)} (was ${JSON.stringify(captions.playheadAtRest)})`)
      if (captions.rows !== 2) problems.push(`the CAPTIONS tab drew ${captions.rows} cue row(s) rather than the two on the job`)
      // THE PANE FITS ITS ROWS. Measured before this pass: the pane was 329 wide with 357 of content, every row overran
      // it, and focusing a field scrolled the hidden overflow sideways so the track's own name was cut off on the left.
      const overflow = captions.overflow
      if (!overflow) problems.push('the CAPTIONS pane reported nothing about its width')
      else {
        if (!(overflow.scrollWidth <= overflow.clientWidth + 1)) problems.push(`the CAPTIONS pane's content is ${JSON.stringify(overflow.scrollWidth)} wide in a ${JSON.stringify(overflow.clientWidth)} pane, so it still overflows sideways`)
        if (overflow.rowsWiderThanPane !== 0) problems.push(`${overflow.rowsWiderThanPane} cue row(s) are wider than the CAPTIONS pane (row ${JSON.stringify(overflow.rowWidth)})`)
        if (overflow.scrollLeft !== 0) problems.push(`the CAPTIONS pane is scrolled sideways by ${JSON.stringify(overflow.scrollLeft)}px, which is what crops its left edge`)
        if (!(overflow.rowLefts || []).every((left) => Math.abs(left - 14) < 1.5)) problems.push(`the cue rows begin at ${JSON.stringify(overflow.rowLefts)} rather than at the pane's own padding`)
      }
      if (JSON.stringify(captions.groups) !== JSON.stringify(['STYLE', 'CUES'])) problems.push(`the CAPTIONS tab groups read ${JSON.stringify(captions.groups)} rather than STYLE then CUES`)
      if (JSON.stringify(captions.times) !== JSON.stringify(['00:00:01,000', '00:00:03,000', '00:00:05,000', '00:00:07,000'])) problems.push(`the cue times read ${JSON.stringify(captions.times)} rather than SRT's own spelling`)
      // THE CAPTION IN THE MONITOR, on the cue the lane was clicked on, with the style it was given.
      const overlay = captions.overlay
      if (!overlay) problems.push('the monitor reported no caption overlay')
      else {
        if (overlay.text !== 'SECOND CAPTION') problems.push(`the monitor shows ${JSON.stringify(overlay.text)} rather than the cue under the skimmer`)
        if (!overlay.inside) problems.push('the caption is drawn outside the frame window rather than over the picture')
        if (overlay.pointer !== 'none') problems.push(`the caption overlay takes pointer events (${JSON.stringify(overlay.pointer)}), so it steals the picture's own drags`)
      }
      const after = captions.overlayAfter
      if (!after || after.colour !== 'rgb(255, 184, 77)') problems.push(`choosing AMBER left the monitor's caption at ${JSON.stringify(after && after.colour)}`)
      if (!after || !(parseFloat(String(after.size)) > parseFloat(String(captions.overlay && captions.overlay.size)))) problems.push(`raising SIZE did not grow the monitor's caption: ${JSON.stringify(captions.overlay && captions.overlay.size)} to ${JSON.stringify(after && after.size)}`)
      // THE STYLE'S PLACE: ALIGN and POSITION are drawn as controls and the monitor's span follows both.
      const align = captions.align
      if (!align) problems.push('the CAPTIONS STYLE group reported no alignment controls')
      else {
        if (JSON.stringify(align.labels) !== JSON.stringify(['L', 'C', 'R'])) problems.push(`the alignment controls read ${JSON.stringify(align.labels)} rather than L, C, R`)
        if (!String(align.right).includes('is-on')) problems.push(`choosing R left its own control at ${JSON.stringify(align.right)}`)
        if (!align.placed || align.placed.left !== '20%') problems.push(`raising X did not place the words at 20%: ${JSON.stringify(align.placed && align.placed.left)}`)
        if (!align.placed || align.placed.bottom !== '50%') problems.push(`raising Y did not put the words' bottom at 50%: ${JSON.stringify(align.placed && align.placed.bottom)}`)
        if (!align.placed || align.placed.align !== 'right') problems.push(`a right-aligned caption is drawn ${JSON.stringify(align.placed && align.placed.align)}`)
        // X IS A MOVE, NOT A RESIZE: the same words at two X positions keep the same width.
        if (typeof align.widthAtTwenty !== 'number' || typeof align.widthAtEightyFive !== 'number') problems.push(`the caption's box width could not be read (${JSON.stringify(align.widthAtTwenty)}, ${JSON.stringify(align.widthAtEightyFive)})`)
        else if (Math.abs(align.widthAtTwenty - align.widthAtEightyFive) > 1) problems.push(`moving X from 20% to 85% resized the caption from ${align.widthAtTwenty}px to ${align.widthAtEightyFive}px`)
      }
      // DELETE TAKES THE CAPTION IN HAND, after the menu has taken the other one.
      const deletion = captions.delete
      if (!deletion) problems.push('the DELETE drive reported nothing')
      else {
        if (deletion.selectedBeforeDelete !== 1) problems.push(`the last cue was not selected before DELETE: ${JSON.stringify(deletion.selectedBeforeDelete)}`)
        if (deletion.blocksAfterDelete !== 0) problems.push(`DELETE left ${JSON.stringify(deletion.blocksAfterDelete)} cue block(s) on the lane`)
        if (deletion.cuesAfterDelete !== 0) problems.push(`DELETE left ${JSON.stringify(deletion.cuesAfterDelete)} cue(s) on the applied job`)
      }
      // THE EDGE DRAG: the end moved, the start held, and both reached the queue.
      const before = captions.times || []
      const dragged = captions.draggedTimes || []
      if (dragged[0] !== before[0]) problems.push(`dragging a cue's END moved its START too: ${JSON.stringify(before[0])} to ${JSON.stringify(dragged[0])}`)
      if (!(parseFloat(String(captions.appliedEnd)) > 3)) problems.push(`dragging the cue's end did not reach the queue: end is ${JSON.stringify(captions.appliedEnd)}`)
      if (String(dragged[1]) === String(before[1])) problems.push(`the lane drag left the cue's end at ${JSON.stringify(dragged[1])}`)
      const style = captions.appliedStyle
      if (!style || style.color !== 'amber' || style.size !== 9 || style.align !== 'right' || style.x !== 20 || style.y !== 50) problems.push(`the caption's appearance did not reach the queue: ${JSON.stringify(style)}`)
      if (captions.appliedText !== 'EDITED CAPTION') problems.push(`an edited caption did not reach the queue: ${JSON.stringify(captions.appliedText)}`)
      if (captions.appliedCues !== 2) problems.push(`the applied job carries ${captions.appliedCues} cues rather than two`)
    }
    // A VOICE TAKE: armed green, recording red, PAUSED amber, and landed as a track at the skimmer.
    const take = result.take
    if (!take) problems.push('the take drive reported nothing')
    else {
      if (!take.armed?.offered) problems.push('the empty audio lane\u2019s panel offered no REC AUDIO')
      if (!take.armed?.present || !String(take.armed.state).includes('is-standby')) problems.push(`REC AUDIO left no armed dot: ${JSON.stringify(take.armed)}`)
      if (!String(take.recording?.state).includes('is-recording') || take.recording?.pressed !== 'true') problems.push(`SHIFT+SPACE did not start the take: ${JSON.stringify(take.recording)}`)
      if (take.recording?.lane !== 1) problems.push(`a running take drew ${JSON.stringify(take.recording?.lane)} take row(s)`)
      if (!take.recording?.wave) problems.push('a running take drew no growing waveform')
      if (!String(take.paused?.state).includes('is-paused') || !/PAUSED/.test(String(take.paused?.label))) problems.push(`SPACE did not pause the take: ${JSON.stringify(take.paused)}`)
      if (!String(take.resumed?.state).includes('is-recording')) problems.push(`SPACE did not carry the take on: ${JSON.stringify(take.resumed)}`)
      if (!take.dotGone) problems.push('the dot is still drawn after the take was stopped and saved')
      const skimmerAt = parseFloat(String(take.playheadOnTake))
      const takeAt = parseFloat(String(take.takeOffsetLeft))
      if (!(Number.isFinite(skimmerAt) && Number.isFinite(takeAt) && Math.abs(skimmerAt - takeAt) <= 2)) problems.push(`the take landed at ${JSON.stringify(take.takeOffsetLeft)} rather than at the skimmer's ${JSON.stringify(take.playheadOnTake)}`)
      const slidTo = parseFloat(String(take.slidLeft))
      if (!(Number.isFinite(slidTo) && Number.isFinite(takeAt) && slidTo > takeAt + 50)) problems.push(`dragging the track left its gap at ${JSON.stringify(take.slidLeft)} from ${JSON.stringify(take.takeOffsetLeft)}`)
      if (!take.boundaryRecOffered) problems.push('the fade/cut bar offered no REC AUDIO')
      if (take.patchTracks !== 1 || take.patchPath !== '/tmp/take.wav') problems.push(`the take did not reach the job as a track: ${JSON.stringify(take.patchTracks)} ${JSON.stringify(take.patchPath)}`)
      if (!(Number(take.patchOffset) > 0)) problems.push(`the take's track reached the queue at offset ${JSON.stringify(take.patchOffset)}`)
    }
    // THE CUES IN HAND: four ways to select a run, Shift+Up/Down, Cmd+M and Cmd+Enter.
    const cueRun = result.cueRun
    if (!cueRun) problems.push('the caption-run drive reported nothing')
    else {
      if (cueRun.oneInHand?.selected !== 1 || cueRun.oneInHand?.active !== 0) problems.push(`a plain click left ${JSON.stringify(cueRun.oneInHand)} in hand`)
      if (cueRun.twoInHand?.selected !== 2) problems.push(`Cmd+click left ${JSON.stringify(cueRun.twoInHand)} in hand rather than two cues`)
      if (cueRun.toggledOff?.selected !== 1) problems.push(`Cmd+clicking a second time left ${JSON.stringify(cueRun.toggledOff)} in hand rather than one`)
      if (cueRun.runByShiftClick?.selected !== 2) problems.push(`Shift+click took ${JSON.stringify(cueRun.runByShiftClick)} rather than a run of two`)
      if (cueRun.runByShiftArrow?.selected !== 2 || cueRun.runByShiftArrow?.active !== 1) problems.push(`Shift+ArrowDown took ${JSON.stringify(cueRun.runByShiftArrow)} rather than a run of two ending on the second cue`)
      const split = cueRun.afterSplit || {}
      if (split.rows !== 3) problems.push(`Cmd+Enter left ${JSON.stringify(split.rows)} cue row(s) rather than three`)
      const splitTexts = split.texts || []
      if (splitTexts[0] !== 'FIRST' || splitTexts[1] !== 'CAPTION') problems.push(`the split wrote ${JSON.stringify(splitTexts)} rather than FIRST then CAPTION`)
      const splitTimes = split.times || []
      if (String(splitTimes[1]) !== String(splitTimes[2])) problems.push(`the split halves do not meet: ${JSON.stringify(splitTimes[1])} then ${JSON.stringify(splitTimes[2])}`)
      const merged = cueRun.afterMerge || {}
      if (merged.rows !== 2) problems.push(`Cmd+M left ${JSON.stringify(merged.rows)} cue row(s) rather than two`)
      if (String((merged.texts || [])[0]) !== 'FIRST\nCAPTION') problems.push(`the merge wrote ${JSON.stringify((merged.texts || [])[0])} rather than the two halves on two lines`)
      if (String((merged.times || [])[0]) !== '00:00:01,000' || String((merged.times || [])[1]) !== '00:00:03,000') problems.push(`the merge kept ${JSON.stringify((merged.times || []).slice(0, 2))} rather than 1.000 to 3.000`)
      if (cueRun.shortcutSubscribed !== 1) problems.push(`the window subscribed ${JSON.stringify(cueRun.shortcutSubscribed)} editor-shortcut listener(s) rather than one`)
      const cuePatch = cueRun.patchCues || []
      if (cuePatch.length !== 2 || cuePatch[0]?.text !== 'FIRST\nCAPTION' || Math.abs(cuePatch[0].start - 1) > 0.001 || Math.abs(cuePatch[0].end - 3) > 0.001) problems.push(`the merged cue did not reach the queue: ${JSON.stringify(cuePatch[0])}`)
    }
    // THE CUES SEARCH: it narrows the rows, says how many it found, says when it found none, and clears.
    const search = result.cueSearch
    if (!search) problems.push('the cue search drive reported nothing')
    else {
      if (search.searchSecond?.rows !== 1) problems.push(`searching SECOND left ${JSON.stringify(search.searchSecond?.rows)} cue row(s) rather than one`)
      if (String(search.searchSecond?.count) !== '1 OF 2') problems.push(`the search count reads ${JSON.stringify(search.searchSecond?.count)} rather than 1 OF 2`)
      if (!String(search.searchSecond?.facts || '').includes('1 OF 2')) problems.push(`the track's facts read ${JSON.stringify(search.searchSecond?.facts)} rather than 1 OF 2 cues`)
      if (search.searchNone?.rows !== 0) problems.push(`a search that matches nothing left ${JSON.stringify(search.searchNone?.rows)} cue row(s)`)
      if (!String(search.searchNone?.note || '').includes('NO CAPTION MATCHES')) problems.push(`a search that matches nothing says ${JSON.stringify(search.searchNone?.note)}`)
      if (search.searchCleared?.rows !== 2 || String(search.searchCleared?.count) !== '2 CUE(S)') problems.push(`clearing the search left ${JSON.stringify(search.searchCleared)}`)
    }
    if (result.errors && result.errors.length) problems.push(...result.errors.map((error) => 'the page threw: ' + error))
  }
  console.log(JSON.stringify(result, null, 2))
  fs.unlinkSync(htmlPath)
  fs.unlinkSync(bundle)
  try { fs.rmSync(fixtureDir, { recursive: true, force: true }) } catch {}
  if (problems.length) {
    console.error(`\n${problems.length} MOUNT PROBLEM(S)\n${problems.map((problem) => `  - ${problem}`).join('\n')}\n`)
  } else {
    console.log('\nTHE EDITOR WINDOW RENDERS\n')
  }
  app.exit(problems.length ? 1 : 0)
}).catch((error) => { console.error('HARNESS FAILED', error); app.exit(1) })
