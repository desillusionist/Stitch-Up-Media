// Renders a QUEUE card in a real page and reports what it drew and WHERE it put it.
//
// The queue had no render coverage at all: `check-mount` mounts the EDIT JOB window, `measure` measures
// hand-written markup, and `verify` is arithmetic — so a card that set its filename at the wrong size, or ran a
// divider short of the card's edge, or put the status in the wrong corner, could only be found by looking at it.
// This is where looking is replaced by measuring. It bundles a tiny entry that mounts `TaskCard` with a stubbed
// bridge, expands it, and reports the geometry; the checks below say what the numbers have to be.
//
// Run with `npm run check-queue`.
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.join(__dirname, '..')
const entry = path.join(__dirname, 'queueMountEntry.tsx')
const bundle = path.join(__dirname, '.queue-mount.js')
const cssPath = path.join(root, 'dist', 'assets')

execFileSync(path.join(root, 'node_modules', '.bin', 'esbuild'), [entry, '--bundle', '--format=iife', '--platform=browser', '--jsx=automatic', '--loader:.css=empty', '--define:process.env.NODE_ENV="development"', `--outfile=${bundle}`, '--log-level=warning'], { stdio: 'inherit' })

// The built stylesheet, so the render is laid out as the app lays it out rather than as an unstyled page.
const css = fs.existsSync(cssPath)
  ? fs.readdirSync(cssPath).find((name) => name.endsWith('.css'))
  : undefined
const style = css ? `<link rel="stylesheet" href="${path.join(cssPath, css)}">` : ''

const htmlPath = path.join(__dirname, '.queue-mount.html')
fs.writeFileSync(htmlPath, `<!doctype html><html><head><meta charset="utf-8">${style}</head><body><script>${fs.readFileSync(bundle, 'utf8')}</script></body></html>`, 'utf8')

app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1000, height: 900, show: false })
  await win.loadFile(htmlPath)
  const deadline = Date.now() + 60000
  let done = false
  while (!done && Date.now() < deadline) {
    done = await win.webContents.executeJavaScript('Boolean(window.__QUEUE_DONE)')
    if (!done) await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const result = await win.webContents.executeJavaScript('window.__QUEUE_RESULT')
  const problems = []
  const drawn = result && result.drawn
  if (!result) problems.push('the page never reported anything')
  else {
    if (!done) problems.push('the card never finished drawing')
    if (!drawn || !drawn.card) problems.push('no card was drawn at all')
    if (!drawn || !drawn.sources || !drawn.sourceName) problems.push('the card drew no source rows to compare the output row against')
    if (!drawn || !drawn.output || !drawn.outputName || !drawn.outputRow) problems.push('the card drew no output row')
    if (!drawn || !drawn.preset) problems.push('the card drew no preset badge')
    if (!drawn || !drawn.status) problems.push('the card drew no status')

    // THE OUTPUT LABEL, uppercased.
    if (result.labels?.output !== 'OUTPUT:') problems.push(`the output row is labelled ${JSON.stringify(result.labels?.output)} rather than OUTPUT:`)
    // THE CC MARK IS PART OF THE METADATA: same line as the FPS, after it, and no longer a stray button in the row.
    const cc = result.ccMark
    if (!cc) problems.push('the card reported nothing about its CC mark')
    else {
      if (cc.strayButtons !== 0) problems.push(`${cc.strayButtons} CC button(s) are still drawn as a row control rather than in the metadata line`)
      if (!cc.inMetadata) problems.push(`a source with a subtitle drew no CC mark in its metadata line (${JSON.stringify(cc.text)})`)
      if (!cc.afterText) problems.push('the CC mark is not the last thing on the metadata line, so it does not follow the FPS')
      if (!/FPS$/.test(String(cc.text))) problems.push(`the metadata line before the CC mark reads ${JSON.stringify(cc.text)} rather than ending in an FPS figure`)
      if (cc.separator !== '\u00b7') problems.push(`the CC mark is separated by ${JSON.stringify(cc.separator)} rather than the line's own \u00b7`)
      if (!/subtitle/i.test(String(cc.title))) problems.push(`the CC mark's title reads ${JSON.stringify(cc.title)} rather than naming the subtitle`)
    }

    // THE TYPE the filename is set in. The row sits OUTSIDE the box that set the source rows' size, so a name
    // left to inherit is set at the card's own — which is the whole of the fault.
    if (result.type?.output !== result.type?.source) problems.push(`the output filename is set at ${JSON.stringify(result.type?.output)} where a source's own name is set at ${JSON.stringify(result.type?.source)}`)
    // AN ADDED TRACK'S NAME IS SET LIKE A SOURCE'S, not left to inherit the card's own type. The track row is
    // the third kind of name the card draws, and before this the row was never measured at all.
    if (result.type?.track !== result.type?.source) problems.push(`an added track's name is set at ${JSON.stringify(result.type?.track)} where a source's own name is set at ${JSON.stringify(result.type?.source)}`)

    // AND IT CRAWLS WHEN IT DOES NOT FIT: a track to run on, the class that starts it, and a fixture that really
    // overruns — without the last, the first two would pass on a name with nothing to crawl about.
    if (!result.crawling?.hasTrack) problems.push('the output name has no track to crawl on')
    if (!result.crawling?.overflow) problems.push('the fixture output name did not overrun its column, so nothing was tested')
    if (!result.crawling?.armed) problems.push('an overrun output name was not marked as cropped, so it never crawls')

    // AN ADDED AUDIO TRACK IS A ROW A READER CAN CLICK, exactly as a source row is. The reported fault was that
    // its name was a SPAN — no click, no title — while only the sources' names were buttons. So the track's name
    // must be a button carrying the same `title`, and, being long in the fixture, it must overrun its column and
    // be marked to crawl on a track, just as a source's is.
    const rows = result.rows
    if (!rows) problems.push('no source or track rows were measured')
    else {
      if (rows.sourceTag !== 'BUTTON') problems.push(`a source's name is a ${JSON.stringify(rows.sourceTag)}, not a clickable button`)
      if (rows.trackTag !== 'BUTTON') problems.push(`an added track's name is a ${JSON.stringify(rows.trackTag)}, not a clickable button — so it cannot replace its media`)
      if (rows.trackTitle !== 'Click to replace media') problems.push(`an added track's name is titled ${JSON.stringify(rows.trackTitle)} rather than Click to replace media`)
      if (!rows.trackOverflow) problems.push('the fixture track name did not overrun its column, so nothing was tested')
      if (!rows.trackCrawls) problems.push('an overrun track name was not marked as cropped, so it never crawls')
      if (!rows.trackHasTrack) problems.push('the track name has no track to crawl on')
    }

    // AND A CLICK ASKS TO REPLACE THE RIGHT THING: the track row must name ITS track (by id, since its path is
    // shared with the visual it was extracted from), and the source row must name its own place in the list.
    const calls = result.replaceCalls || []
    const askedTrack = calls.some((call) => call.kind === 'track' && call.target === 'track-a')
    const askedSource = calls.some((call) => call.kind === 'source' && call.target === '/media/JapaneseFashionVlogger.mp4#0')
    if (!askedTrack) problems.push(`clicking an added track's name did not ask to replace that track; it asked ${JSON.stringify(calls)}`)
    if (!askedSource) problems.push(`clicking a source's name did not ask to replace that source; it asked ${JSON.stringify(calls)}`)

    // AND A DROP HIGHLIGHT IS RAISED ONLY WHILE A DRAG IS OVER THE CARD. The reported fault was a card that stayed
    // looking SELECTED for good: the highlight is the card's own drop state, not selection, and it used to be
    // cleared only on a leave whose target was the card itself — so crossing the card's own rows, or ending the
    // drag on another card, left it raised. It must stand while the pointer is INSIDE the card, and clear the
    // moment the pointer is OUTSIDE it or the drag ends anywhere.
    const drag = result.dragHighlight
    if (!drag) problems.push('the card reported nothing about its drop highlight')
    else {
      if (!drag.afterOver) problems.push('dragging files over a card did not raise its drop highlight')
      if (!drag.afterInnerLeave) problems.push("a dragleave with the pointer still inside the card cleared the highlight, so dragging over a card's own rows would flicker")
      if (drag.afterOuterLeave) problems.push('a dragleave with the pointer outside the card left the highlight raised, which is the stuck highlight the bug reported')
      if (!drag.afterOverAgain) problems.push('the drop highlight could not be raised a second time')
      if (drag.afterDragEnd) problems.push('a drag that ended elsewhere left the highlight raised, which is the stuck highlight the bug reported')
    }

    // THE DIVIDERS reach the card's own right margin.
    const edges = result.edges
    const marginRight = edges && edges.card ? edges.card.right - edges.cardPadding : null
    if (!edges || !edges.sources || !edges.card) problems.push('the card or the sources panel was not measured')
    else if (Math.abs(edges.sources.right - marginRight) > 1) problems.push(`the sources panel stops at ${edges.sources.right} where the card's margin is at ${marginRight}`)

    // THE PRESET above the panel's TOP divider, in the same top-right corner; and the STATUS under the output
    // row, at the bottom-right.
    const order = result.order
    if (!order || !order.preset || !order.sources) problems.push('the preset was not measured against the panel')
    else {
      if (!(order.preset.bottom <= order.sources.top + 0.5)) problems.push(`the preset badge stands at ${order.preset.bottom} rather than above the panel's top edge at ${order.sources.top}`)
      if (Math.abs(order.preset.right - marginRight) > 1) problems.push(`the preset badge ends at ${order.preset.right} rather than at the card's margin, ${marginRight}`)
    }
    if (!order || !order.outputRow || !order.status) problems.push('the status was not measured against the output row')
    else {
      if (!(order.status.top >= order.outputRow.bottom - 0.5)) problems.push(`the status stands at ${order.status.top} rather than under the output row, which ends at ${order.outputRow.bottom}`)
      if (Math.abs(order.status.right - marginRight) > 1) problems.push(`the status ends at ${order.status.right} rather than at the card's margin, ${marginRight}`)
    }

    if (result.errors && result.errors.length) problems.push(...result.errors.map((error) => 'the page threw: ' + error))

    // THE SETTINGS PANEL OPENS rather than blanking the window — see the drive for why it is opened from CLOSED.
    const settings = result.settings
    if (!settings) problems.push('the settings drive reported nothing')
    else {
      if (settings.closedNodes !== 0) problems.push(`a CLOSED settings panel drew ${settings.closedNodes} nodes`)
      if (!settings.opened) problems.push('opening SETTINGS drew no panel: the window blanked instead')
      if (!settings.showsVersion) problems.push(`SETTINGS did not show the running version: ${JSON.stringify(settings.text)}`)
      // THE SCOPE MENU IS DRAWN LIKE THE APP'S OTHER MENUS, and its entries fit.
    const menu = result.startMenu
    if (!menu) problems.push('the start-menu drive reported nothing')
    else {
      if (menu.below !== true) problems.push('the scope menu is not drawn below the button it belongs to')
      if (menu.onScreen !== true) problems.push('the scope menu runs off the window')
      if (!menu.textFits) problems.push('a scope entry\u2019s text does not fit its own box')
      if (!menu.chosenColour || menu.chosenColour !== menu.accent) problems.push(`the chosen scope reads ${JSON.stringify(menu.chosenColour)} rather than the app accent ${JSON.stringify(menu.accent)}`)
      if (!/^"> "?/.test(String(menu.chosenMarked))) problems.push(`the chosen scope carries no mark: ${JSON.stringify(menu.chosenMarked)}`)
    }

    // THE LINK DIALOG: text inside its buttons, one baseline for the pair, and a destination row that does not collide.
    const dialog = result.youtubeDialog
    if (!dialog) problems.push('the link dialog drive reported nothing')
    else {
      if (!dialog.drawn) problems.push('the link dialog drew no box')
      if (dialog.withinViewport !== true) problems.push('the link dialog is wider than the window')
      if (dialog.actionsFit !== true) problems.push('a link-dialog button\u2019s text hangs over its own border')
      if (dialog.actionsAligned !== true) problems.push('the link dialog\u2019s two actions are not on one baseline')
      if (dialog.destinationApart !== true) problems.push('the download path and its CHOOSE button overlap')
      if (dialog.destinationInside !== true) problems.push('the CHOOSE button reaches outside the dialog')
    }

    // START QUEUE CARRIES A SCOPE, and the caret offers exactly the two answers.
    const scope = result.startScope
    if (!scope) problems.push('the start-scope drive reported nothing')
    else {
      if (!scope.offered.includes("MARKED 'READY'")) problems.push(`the scope menu offers ${JSON.stringify(scope.offered)} rather than MARKED 'READY' and SELECTED ONLY`)
      if (!scope.offered.includes('SELECTED ONLY')) problems.push(`the scope menu offers ${JSON.stringify(scope.offered)} rather than MARKED 'READY' and SELECTED ONLY`)
      if (JSON.stringify(scope.starts) !== JSON.stringify(['ready', 'selected'])) problems.push(`START QUEUE started with ${JSON.stringify(scope.starts)} rather than a default start then the chosen SELECTED ONLY`)
    }
    // THE CARD'S OWN MENU NAMES THE RIGHT ACTION: a waiting job is ENCODE SELECTED, a running one is STOP ENCODING,
    // and the stop reaches the handler rather than the encode it replaced.
    const stopMenu = result.stopEncoding
    if (!stopMenu) problems.push('the job menu drive reported nothing')
    else {
      if (stopMenu.idleLabel !== 'ENCODE SELECTED') problems.push(`a waiting job's menu reads ${JSON.stringify(stopMenu.idleLabel)} rather than ENCODE SELECTED`)
      // WITH NOTHING PICKED IN THE QUEUE, the card the menu was opened on IS what ENCODE SELECTED starts.
      if (JSON.stringify(stopMenu.idleCalls) !== JSON.stringify(['queue-card-check'])) problems.push(`ENCODE SELECTED with no selection handed over ${JSON.stringify(stopMenu.idleCalls)} rather than the card's own job`)
      if (!stopMenu.stopOffered) problems.push(`a running job's menu offers ${JSON.stringify(stopMenu.menuLabels)} rather than STOP ENCODING`)
      if (JSON.stringify(stopMenu.calls) !== JSON.stringify(['stop:queue-card-check'])) problems.push(`STOP ENCODING called ${JSON.stringify(stopMenu.calls)} rather than the stop handler once`)
      if (!stopMenu.menuClosed) problems.push('the job menu stayed open after STOP ENCODING was chosen')
    }
    // THE PROGRESS BAR IS A CHARGING BATTERY: a row of cells in the track, and the fill inverts the cell it covers
    // rather than drawing a diagonal hatch.
    const bar = result.progressBar
    if (!bar?.present) problems.push('a running card drew no progress bar')
    else {
      if (!/90deg/.test(String(bar.track))) problems.push(`the progress track's cells are drawn ${JSON.stringify(bar.track)}`)
      if (!/90deg/.test(String(bar.fill))) problems.push(`the progress fill is drawn ${JSON.stringify(bar.fill)}`)
      if (/135deg/.test(String(bar.fill))) problems.push(`the progress fill is still the diagonal hatch: ${JSON.stringify(bar.fill)}`)
      if (!/width:\s*40%/.test(String(bar.width))) problems.push(`the progress fill is ${JSON.stringify(bar.width)} rather than 40% wide`)
    }
    // A LONG DURATION IS AN HOUR-LONG TIMECODE, in the window's own HH:MM:SS.FF shape.
    const longDuration = result.longDuration
    if (!longDuration) problems.push('the long-duration drive reported nothing')
    else {
      if (longDuration.row !== '02:12:43.00') problems.push(`a 2:12:43 source row reads ${JSON.stringify(longDuration.row)}`)
      if (longDuration.total !== '02:12:43.00') problems.push(`a 2:12:43 total reads ${JSON.stringify(longDuration.total)}`)
    }
    // THE CONTROLS THE PLATFORM PAINTS ARE TINTED. A checkbox and a range slider are drawn by the system, so
      // `accent-color` is the only thing that reaches them — and it was still the modern palette's Apple blue.
      const accent = settings.accentColor || {}
      if (!accent.palette) problems.push('the panel reported no palette colour to compare its native controls against')
      if (accent.range !== accent.palette) problems.push(`the parallel limit slider is tinted ${JSON.stringify(accent.range)} rather than the app accent ${JSON.stringify(accent.palette)}`)
      if (accent.checkbox !== accent.palette) problems.push(`a settings checkbox is tinted ${JSON.stringify(accent.checkbox)} rather than the app accent ${JSON.stringify(accent.palette)}`)
      if (settings.selectionBackground !== accent.palette) problems.push(`selected text is highlighted ${JSON.stringify(settings.selectionBackground)} rather than the app accent ${JSON.stringify(accent.palette)}`)
      if (!settings.hasUpdateButton) problems.push('SETTINGS drew no CHECK FOR UPDATES control')
      if ((settings.errorsWhileOpening || []).length) problems.push(...settings.errorsWhileOpening.map((error) => 'opening SETTINGS threw: ' + error))
    }
  }
  console.log(JSON.stringify(result, null, 2))
  fs.unlinkSync(htmlPath)
  fs.unlinkSync(bundle)
  if (problems.length) {
    console.error(`\n${problems.length} CARD PROBLEM(S)\n${problems.map((problem) => `  - ${problem}`).join('\n')}\n`)
  } else {
    console.log('\nTHE CARD OFFERS ITS OUTPUT AND HOLDS ITS MARGINS\n')
  }
  app.exit(problems.length ? 1 : 0)
}).catch((error) => { console.error('HARNESS FAILED', error); app.exit(1) })
