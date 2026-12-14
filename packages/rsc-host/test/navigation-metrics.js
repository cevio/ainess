import assert from 'node:assert/strict'
import { rscNavigationMediaType } from '../dist/navigation-shape.js'

/**
 * Attach before the initial goto. Each sample covers just the requests since
 * the previous sample, including preloads, with no URL-based deduplication.
 * @param {import('playwright-core').Page} page
 * @param {number} [latency]
 */
export async function navigationMetrics(page, latency = 0) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  if (latency) await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency, downloadThroughput: -1, uploadThroughput: -1,
  })

  /** @type {Map<string, {url: URL, parent: string, script: boolean, cached: boolean, status?: number}>} */
  const requests = new Map()
  const pending = new Set()
  let flight = 0
  cdp.on('Network.requestWillBeSent', ({ requestId, request, type, initiator }) => {
    if (!/^https?:/.test(request.url)) return
    const url = new URL(request.url)
    const parent = initiator.stack?.callFrames[0]?.url || initiator.url || ''
    const script = type === 'Script' || /\.m?js$/.test(url.pathname)
    requests.set(requestId, { url, parent, script, cached: false })
    pending.add(requestId)
  })
  cdp.on('Network.requestServedFromCache', ({ requestId }) => {
    const entry = requests.get(requestId)
    if (entry) entry.cached = true
  })
  cdp.on('Network.responseReceived', ({ requestId, response }) => {
    const entry = requests.get(requestId)
    if (!entry) return
    if (response.mimeType === rscNavigationMediaType) flight++
    entry.script ||= /(?:java|ecma)script/.test(response.mimeType)
    entry.status = response.status
    entry.cached ||= !!response.fromDiskCache
  })
  /** @param {{requestId: string}} event */
  function finish({ requestId }) {
    pending.delete(requestId)
  }
  cdp.on('Network.loadingFinished', finish)
  cdp.on('Network.loadingFailed', finish)

  return async () => {
    // Playwright can report the interaction before CDP reports a preload
    // started by it. Give those events a frame and drain pending responses.
    do {
      await page.evaluate(() => new Promise(requestAnimationFrame))
    } while (pending.size)
    const sample = [...requests]
    const flights = flight
    requests.clear()
    flight = 0
    /** @type {Map<string, number>} */
    const depths = new Map()
    const files = []
    const sources = []
    let artifactBytes = 0
    let runtimeBytes = 0
    for (const [requestId, { url, parent, script, status, cached }] of sample) {
      if (!script) continue
      assert.equal(status, 200, url.href)
      const { body, base64Encoded } = await cdp.send('Network.getResponseBody', { requestId })
      const source = Buffer.from(body, base64Encoded ? 'base64' : 'utf8')
      assert.ok(source.length, url.href)
      sources.push(source)
      const depth = (depths.get(parent) ?? 0) + 1
      depths.set(url.href, depth)
      const artifact = url.pathname.startsWith('/assets/')
      const bytes = cached ? 0 : source.length
      if (artifact) artifactBytes += bytes
      else runtimeBytes += bytes
      files.push({ url: url.pathname + url.search, bytes, depth, cached, artifact })
    }
    const cacheHits = files.filter(file => file.cached).length
    return {
      requests: files.length - cacheHits, urls: depths.size, cacheHits, bytes: artifactBytes + runtimeBytes,
      depth: Math.max(0, ...files.map(file => file.depth)), runtimeBytes, artifactBytes, flight: flights, files,
      source: Buffer.concat(sources).toString(),
    }
  }
}
