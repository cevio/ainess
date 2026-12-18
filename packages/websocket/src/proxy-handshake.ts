import { createHash } from 'node:crypto'
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http'
import { isIP } from 'node:net'
import type { WebSocketProxyDecision, WebSocketProxyMatch } from './types.js'

const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const protectedFields = new Set([
  'connection', 'upgrade', 'host', 'proxy-connection', 'keep-alive', 'transfer-encoding',
  'proxy-authorization', 'proxy-authenticate', 'content-length', 'trailer', 'te', 'expect', 'origin',
])
const protocolField = 'sec-websocket-protocol'
const extensionsField = 'sec-websocket-extensions'

function validHostname(name: string) {
  if (typeof name !== 'string' || name.length > 254 || name.includes('%')) return false
  return isIP(name) !== 0 || name.replace(/\.$/, '').split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

function validAuthority(authority: string) {
  const match = /^(\[[^\]]+\]|[^:]+)(?::([0-9]+))?$/.exec(authority)
  if (!match || (match[2] && Number(match[2]) > 65535)) return false
  const host = match[1]
  return host.startsWith('[') ? isIP(host.slice(1, -1)) === 6 : validHostname(host)
}

function validPath(path: string) {
  return typeof path === 'string' && /^\/(?!\/)[\x21-\x7e]*$/.test(path) && !/[#\\]/.test(path)
}

function trimOWS(value: string) {
  let start = 0
  let end = value.length
  while (value[start] === ' ' || value[start] === '\t') start++
  while (value[end - 1] === ' ' || value[end - 1] === '\t') end--
  return value.slice(start, end)
}

function tokens(value?: string) {
  return value?.split(',').map(trimOWS) ?? []
}

function upgradeFields(message: IncomingMessage) {
  const { headers, headersDistinct } = message
  const connection = tokens(headers.connection?.toLowerCase())
  if (message.httpVersion !== '1.1' || headersDistinct.upgrade?.length !== 1 ||
    headers.upgrade?.toLowerCase() !== 'websocket' || !connection.includes('upgrade') ||
    connection.some(name => !token.test(name) || name === 'origin' || name.startsWith('sec-websocket-')) ||
    headers['transfer-encoding'] !== undefined) return
  return new Set(connection)
}

interface Extension { name: string, params: Map<string, string | undefined> }

function validDeflateParameter(key: string, value: string | undefined, response: boolean) {
  if (key === 'server_no_context_takeover' || key === 'client_no_context_takeover') return value === undefined
  if (key === 'client_max_window_bits' && !response && value === undefined) return true
  return (key === 'server_max_window_bits' || key === 'client_max_window_bits') &&
    value !== undefined && /^(?:[89]|1[0-5])$/.test(value)
}

function parseExtensions(value: string | undefined, response: boolean): Extension[] | undefined {
  if (value === undefined) return []
  const extensions: Extension[] = []
  // A quoted extension parameter must itself be a token after unescaping (RFC 6455 section 9.1).
  for (const part of value.split(',')) {
    const [name, ...fields] = part.split(';').map(trimOWS)
    if (!token.test(name)) return
    const params = new Map<string, string | undefined>()
    for (const field of fields) {
      const [key, raw, extra] = field.split('=')
      if (!token.test(key) || params.has(key) || extra !== undefined) return
      const param = raw?.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, '$1') : raw
      if (param !== undefined && !token.test(param)) return
      if (name === 'permessage-deflate' && !validDeflateParameter(key, param, response)) return
      params.set(key, param)
    }
    extensions.push({ name, params })
  }
  return extensions
}

function compatible(offer: Extension, selected: Extension) {
  if (offer.name !== selected.name) return false
  const { params } = selected
  if (offer.name !== 'permessage-deflate') {
    return [...params].every(([key, value]) => offer.params.has(key) && offer.params.get(key) === value)
  }
  // RFC 7692 section 7.1 permits the server to add takeover flags and limit its own window.
  if (params.has('client_max_window_bits') && !offer.params.has('client_max_window_bits')) return false
  const limit = offer.params.get('server_max_window_bits')
  return (!offer.params.has('server_no_context_takeover') || params.has('server_no_context_takeover')) &&
    (limit === undefined || Number(params.get('server_max_window_bits')) <= Number(limit))
}

export function clientHandshake({ request, requestTarget }: WebSocketProxyMatch) {
  const { headers: h, headersDistinct: raw } = request
  const connection = upgradeFields(request)
  const key = h['sec-websocket-key']
  const protocols = tokens(h[protocolField])
  const extensions = parseExtensions(h[extensionsField], false)
  const origin = h.origin
  if (!connection || request.method !== 'GET' || !validPath(requestTarget) ||
    !h.host || raw.host?.length !== 1 || !validAuthority(h.host) || (raw.authorization?.length ?? 0) > 1 ||
    h['sec-websocket-version'] !== '13' || !key || !/^[+/0-9A-Za-z]{21}[AQgw]==$/.test(key) ||
    (h['content-length'] !== undefined && h['content-length'] !== '0') || h.expect !== undefined ||
    (origin !== undefined && origin !== 'null' &&
      (!/^[a-z][a-z0-9+.-]*:\/\//i.test(origin) || !validAuthority(origin.slice(origin.indexOf('//') + 2)))) ||
    protocols.some(name => !token.test(name)) || new Set(protocols).size !== protocols.length || !extensions) return

  const headers: OutgoingHttpHeaders = Object.create(null)
  headers.connection = 'Upgrade'
  headers.upgrade = 'websocket'
  headers['sec-websocket-key'] = key
  headers['sec-websocket-version'] = '13'
  for (const field of ['origin', protocolField, extensionsField]) {
    if (h[field] !== undefined) headers[field] = h[field]
  }
  return { headers, key, connection, protocols, extensions }
}

type Handshake = NonNullable<ReturnType<typeof clientHandshake>>

export function upstreamRequest(input: WebSocketProxyMatch, handshake: Handshake, decision: WebSocketProxyDecision) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision) ||
    ('status' in decision) === ('target' in decision)) throw new TypeError()
  if ('status' in decision) {
    const { status } = decision
    if (!Number.isInteger(status) || status < 400 || status > 599) throw new TypeError()
    return status
  }
  const { target, requestTarget: path = input.requestTarget, forwardHeaders = [] } = decision
  const { hostname, port, protocol } = target
  if (Array.isArray(target) || !validHostname(hostname) || !Number.isInteger(port) || port < 1 || port > 65535 ||
    (protocol !== 'ws:' && protocol !== 'wss:') || (path !== input.requestTarget && !validPath(path)) ||
    !Array.isArray(forwardHeaders)) {
    throw new TypeError()
  }
  const { connection, headers } = handshake
  const incoming = input.request.headers
  for (const field of forwardHeaders) {
    if (typeof field !== 'string' || !token.test(field)) throw new TypeError()
    const name = field.toLowerCase()
    if (!protectedFields.has(name) && !name.startsWith('sec-websocket-') && !connection.has(name) &&
      Object.hasOwn(incoming, name)) headers[name] = incoming[name]
  }
  return { protocol, hostname, port, path, headers }
}

export function switchingProtocols(response: IncomingMessage, handshake: Handshake) {
  const { headers: h, headersDistinct: raw } = response
  const accept = createHash('sha1').update(handshake.key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  const protocol = h[protocolField]
  const extensions = parseExtensions(h[extensionsField], true)
  if (response.statusCode !== 101 || !upgradeFields(response) || h['content-length'] !== undefined ||
    h['sec-websocket-accept'] !== accept || (protocol !== undefined && !handshake.protocols.includes(protocol)) ||
    (raw[extensionsField]?.length ?? 0) > 1 || !extensions ||
    new Set(extensions.map(ext => ext.name)).size !== extensions.length ||
    extensions.some(ext => !handshake.extensions.some(offer => compatible(offer, ext)))) return
  const fields = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket',
    'Sec-WebSocket-Accept: ' + accept]
  if (protocol) fields.push('Sec-WebSocket-Protocol: ' + protocol)
  if (extensions.length) fields.push('Sec-WebSocket-Extensions: ' + h[extensionsField])
  return fields.join('\r\n') + '\r\n\r\n'
}

function validChallenge(value: string) {
  const word = token.source.slice(1, -1)
  const param = new RegExp(String.raw`(${word})[ \t]*=[ \t]*(?:${word}|"(?:[^"\\]|\\.)*")`, 'y')
  const scheme = new RegExp(word, 'y')
  const credentials = /[a-z0-9._~+/-]+=*(?=[ \t]*(?:,|$))/iy
  const comma = /[ \t]*,[ \t]*/y
  let offset = 0
  function eat(pattern: RegExp) {
    pattern.lastIndex = offset
    const match = pattern.exec(value)
    if (match) offset = pattern.lastIndex
    return match
  }
  const names = new Set<string>()
  let parameters = false
  do {
    let field = parameters && eat(param)
    if (!field) {
      if (!eat(scheme)) return false
      parameters = !!eat(/ +/y) && !eat(credentials)
      if (!parameters) continue
      names.clear()
      field = eat(param)
      if (!field) return false
    }
    const name = field[1].toLowerCase()
    if (names.has(name)) return false
    names.add(name)
  } while (eat(comma))
  return offset === value.length
}

export function errorHeaders(response: IncomingMessage): string[] {
  const connection = tokens(response.headers.connection?.toLowerCase())
  if (response.statusCode === 401 && !connection.includes('www-authenticate')) {
    return (response.headersDistinct['www-authenticate'] ?? []).filter(validChallenge)
      .map(value => 'WWW-Authenticate: ' + value)
  }
  const retry = response.headersDistinct['retry-after']
  if ((response.statusCode === 429 || response.statusCode === 503) && retry?.length === 1 &&
    !connection.includes('retry-after') && /^\d+$/.test(retry[0])) return ['Retry-After: ' + retry[0]]
  return []
}
