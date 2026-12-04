import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { build } from 'esbuild'
import { createRscHtmlScriptMarkers } from '@ainess/rsc/html'

test('overlapping restorations during document parsing move a script only once and can retry', async t => {
  const chrome = process.env.AINESS_TEST_CHROMIUM_EXECUTABLE ?? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find(path => existsSync(path))
  if (!chrome) return t.skip('Chromium is unavailable')
  const directory = await mkdtemp(join(tmpdir(), 'rsc-html-browser-'))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  const markers = createRscHtmlScriptMarkers()
  const outer = createRscHtmlScriptMarkers()
  const anchor = markers.placeholder(0)
  const tail = markers.tail(0)
  const script = '<script>document.body.dataset.runs = Number(document.body.dataset.runs || 0) + 1</script>'
  const source = `
    import { restoreRscHtmlScripts as restore } from '@ainess/rsc/html/browser'
    const parent = document.getElementById('parent')
    const child = document.getElementById('child')
    const empty = document.getElementById('empty')
    const retry = document.getElementById('retry')
    const removed = document.getElementById('removed')
    async function check() {
      const caller = new AbortController()
      const reason = new Error('restoration cancelled')
      caller.signal.addEventListener('abort', event => event.stopImmediatePropagation())
      const interrupted = restore(child, caller.signal).then(() => {
        throw new Error('aborted restoration completed')
      }, error => {
        if (error !== reason) throw error
        document.body.dataset.aborted = document.readyState
      })
      caller.abort(reason)
      const overlapping = [restore(child), restore(child), restore(parent)]
      await restore(empty)
      document.body.dataset.early = document.readyState
      await Promise.all(overlapping)
      await interrupted
      await restore(parent)
      if (child.querySelectorAll('script').length !== 1) throw new Error('Script restored outside its root')
      await restore(removed)
      if (document.getElementById('ordinary').parentElement !== document.body) throw new Error('Unrelated node moved')
      try { await restore(retry) } catch { document.body.dataset.missing = 'reported' }
      document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(markers.tail(1) + '<script type="application/json">{}</script>')})
      await restore(retry)
      document.body.dataset.retried = String(retry.querySelectorAll('script').length)
    }
    check().catch(error => { document.body.dataset.error = error.message })
  `
  const root = fileURLToPath(new URL('../', import.meta.url))
  await build({ stdin: { contents: source, resolveDir: root }, bundle: true, outfile: join(directory, 'probe.js') })
  const removeSelf = '<script>document.currentScript.remove()</script>'
  const survivor = '<script type="application/json">42</script>'
  const html = '<!doctype html><body><div id="parent"><section id="child">' + anchor + '</section></div>' +
    '<div id="retry">' + markers.placeholder(1) + '</div><div id="empty"></div>' +
    '<div id="removed">' + [2, 3, 4, 5].map(markers.placeholder).join('') + '</div><script src="./probe.js"></script>' +
    tail + script + markers.tail(2) + removeSelf + markers.tail(3) + survivor +
    markers.tail(4) + removeSelf + '<span id="ordinary"></span>' +
    markers.tail(5) + outer.placeholder(0) + outer.tail(0) + removeSelf + '</body>'
  const page = join(directory, 'page.html')
  await writeFile(page, html)
  const { stdout } = await promisify(execFile)(chrome, [
    '--headless', '--no-sandbox', '--disable-gpu', `--user-data-dir=${join(directory, 'profile')}`,
    '--dump-dom', pathToFileURL(page).href,
  ], { timeout: 15_000, maxBuffer: 1_048_576 })
  assert.doesNotMatch(stdout, /data-error=/)
  assert.match(stdout, /<div id="removed"><script type="application\/json">42<\/script><\/div>/)
  for (const attribute of ['early="loading"', 'aborted="loading"', 'missing="reported"', 'runs="1"', 'retried="1"']) {
    assert.ok(stdout.includes(`data-${attribute}`), stdout)
  }
})
