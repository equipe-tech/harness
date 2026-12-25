import { expect, test } from 'bun:test'

import { Headers, HttpServerResponse } from 'effect/http'

import { webAsset, webAssetResponse } from './web-asset.ts'

const source = 'export const ready = true\n'.repeat(100)
const script = webAsset(new TextEncoder().encode(source), 'text/javascript;charset=utf-8')

const respond = (headers: Record<string, string>, asset = script) =>
  HttpServerResponse.toWeb(webAssetResponse(asset, { headers: Headers.fromInput(headers) }))

const tagFor = (headers: Record<string, string>) => respond(headers).headers.get('etag') ?? ''

test.each([
  ['gzip, deflate, br, zstd', 'gzip'],
  ['br;q=1, GZIP;q=0.5', 'gzip'],
  ['*', 'gzip'],
  ['gzip;q=0, *', null],
  ['gzip; q=0.0', null],
  ['identity;q=0.5, gzip;q=0.5', 'gzip'],
  ['gzip;q=0.5, identity;q=0', 'gzip'],
  ['identity;q=1, gzip;q=0.1', null],
  ['identity, *;q=0.5', null],
  ['gzip;q=0, identity;q=0', null],
  ['br', null],
  ['', null],
])('answers Accept-Encoding %p with the encoding %p', (accepted, encoding) => {
  const response = respond({ 'accept-encoding': accepted })

  expect(response.headers.get('content-encoding')).toBe(encoding)
  expect(response.headers.get('vary')).toBe('Accept-Encoding')
})

test('sends the same script in either encoding under its own tag', async () => {
  const plain = respond({})
  const compressed = respond({ 'accept-encoding': 'gzip' })

  const body = await compressed.arrayBuffer()

  expect(await plain.text()).toBe(source)

  expect(new TextDecoder().decode(Bun.gunzipSync(body))).toBe(source)
  expect(body.byteLength).toBeLessThan(source.length)
  expect(plain.headers.get('etag')).toMatch(/^"[^"]+"$/u)
  expect(compressed.headers.get('etag')).toMatch(/^W\/"[^"]+"$/u)
  expect(compressed.headers.get('etag')).not.toBe(`W/${plain.headers.get('etag')}`)
})

test('sends fonts and very small files uncompressed', async () => {
  const font = respond({ 'accept-encoding': 'gzip' }, webAsset(new Uint8Array(4096), 'font/woff2'))

  const small = respond({ 'accept-encoding': 'gzip' }, webAsset(new Uint8Array([10]), 'text/css'))

  expect(font.headers.get('content-encoding')).toBeNull()

  expect((await font.bytes()).byteLength).toBe(4096)

  expect(small.headers.get('content-encoding')).toBeNull()
})

test.each([
  ['the exact tag', (tag: string) => tag],
  ['a strong form of the tag', (tag: string) => tag.replace('W/', '')],
  ['a list that holds the tag', (tag: string) => `"older", W/"with,comma", ${tag}`],
  ['any stored copy', () => '*'],
])('answers 304 without a body for %s', async (_, candidates) => {
  const accepted = { 'accept-encoding': 'gzip' }
  const tag = tagFor(accepted)
  const response = respond({ ...accepted, 'if-none-match': candidates(tag) })

  expect(response.status).toBe(304)
  expect(response.headers.get('etag')).toBe(tag)
  expect(response.headers.get('vary')).toBe('Accept-Encoding')

  expect(await response.text()).toBe('')
})

test('sends the file when the stored copy has another encoding or older content', () => {
  const older = webAsset(new TextEncoder().encode(`${source}old()`), script.type)
  const olderTag = respond({}, older).headers.get('etag') ?? ''

  expect(respond({ 'if-none-match': tagFor({ 'accept-encoding': 'gzip' }) }).status).toBe(200)
  expect(respond({ 'if-none-match': olderTag }).status).toBe(200)
  expect(respond({ 'if-none-match': '' }).status).toBe(200)
})

test.each([
  ['the exact tag', (tag: string) => tag],
  ['a list that holds the tag', (tag: string) => `"older", W/"with,comma", ${tag}`],
  ['any copy', () => '*'],
])('sends the plain file when If-Match names %s', async (_, condition) => {
  const response = respond({ 'if-match': condition(tagFor({})) })

  expect(response.status).toBe(200)

  expect(await response.text()).toBe(source)
})

test.each([
  ['another tag', {}, () => '"older"'],
  ['a weak form of the plain tag', {}, () => `W/${tagFor({})}`],
  ['the weak gzip tag', { 'accept-encoding': 'gzip' }, tagFor],
  ['the plain tag for a gzip response', { 'accept-encoding': 'gzip' }, () => tagFor({})],
])('answers 412 before 304 when If-Match names %s', async (_, accepted, condition) => {
  const tag = tagFor(accepted)

  const response = respond({
    ...accepted,
    'if-match': condition(accepted),
    'if-none-match': tag,
  })

  expect(response.status).toBe(412)
  expect(response.headers.get('etag')).toBe(tag)

  expect(await response.text()).toBe('')
})
