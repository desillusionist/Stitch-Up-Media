/**
 * The Dock bar's arithmetic, without a Dock.
 *
 * `BrowserWindow.setProgressBar` cannot be read back, so what is verified here is the figure the window would be
 * given: the mean of the live jobs, the ceiling below full, the throttle and its jump bypass, and the clear on the
 * LAST finish with no second clear after it. The sink is a recording function and the clock is a number, so every
 * one of those is a plain reading rather than a wait.
 */
const { DockProgress } = require('./.dockProgress.cjs')

let failures = 0
const check = (label, actual, expected) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  if (!same) failures++
  console.log(`${same ? 'ok  ' : 'FAIL'} ${label}${same ? '' : `\n       got      ${JSON.stringify(actual)}\n       expected ${JSON.stringify(expected)}`}`)
}

const run = () => {
  const sent = []
  let at = 0
  const dock = new DockProgress((progress) => sent.push({ at, progress }), () => at)
  return { sent, dock, setAt: (value) => { at = value }, getAt: () => at }
}

{
  const { sent, dock } = run()
  // A job that ends before it ever reported leaves nothing on the Dock and nothing to clear.
  dock.finish('ghost')
  check('a finish before anything was shown says nothing', sent, [])
}

{
  const { sent, dock, setAt } = run()
  setAt(0)
  dock.update('a', 0.2)
  check('the first update is shown at once', sent, [{ at: 0, progress: 0.2 }])

  setAt(100)
  dock.update('a', 0.21)
  check('a small change inside the throttle window is dropped', sent.length, 1)

  setAt(100)
  dock.update('a', 0.4)
  check('a real jump is shown whatever the clock says', sent[sent.length - 1], { at: 100, progress: 0.4 })

  dock.update('a', 1)
  check('a progress event never claims a full bar', sent[sent.length - 1].progress, 0.99)

  setAt(500)
  dock.update('b', 0.1)
  check('two live jobs read their mean', sent[sent.length - 1].progress, (0.99 + 0.1) / 2)

  setAt(600)
  dock.finish('a')
  check('finishing one job republishes the other at once', sent[sent.length - 1], { at: 600, progress: 0.1 })

  setAt(700)
  dock.finish('b')
  check('the last job finishing clears the bar', sent[sent.length - 1], { at: 700, progress: -1 })

  const cleared = sent.length
  setAt(800)
  dock.finish('b')
  check('a repeated finish does not clear a second time', sent.length, cleared)
}

{
  const { sent, dock, setAt } = run()
  setAt(0)
  dock.update('c', 0.3)
  setAt(100)
  dock.update('c', 0.31)
  check('an update inside the window with no jump waits', sent.length, 1)
  setAt(200)
  dock.update('c', 0.32)
  check('and one after it is shown', sent[sent.length - 1], { at: 200, progress: 0.32 })
  dock.update('c', 0.3201)
  check('a sub-six-per-cent step right after a send is still dropped', sent.length, 2)
}

{
  const { sent, dock, setAt } = run()
  setAt(0)
  dock.update('d', Number.NaN)
  check('a value that is not a number is ignored', sent, [])
  dock.update('d', -3)
  check('and a negative one is held at the floor', sent[sent.length - 1].progress, 0)
  dock.finish('d')
  check('clearing it', sent[sent.length - 1].progress, -1)
}

console.log(failures === 0 ? '\nTHE DOCK BAR FOLLOWS THE ENCODING\n' : `\n${failures} DOCK CHECK(S) FAILED\n`)
process.exit(failures === 0 ? 0 : 1)
