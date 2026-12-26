import { expect, test } from 'bun:test'
import { resolve } from 'node:path'

import { fingerprint } from './instrument.ts'
import { checkBoundary, reviewedSyntax } from './reviewed-sources.ts'

const protocol = 'packages/agent-loop/src/database-protocol.ts'

test('the reviewed protocol rejects changed wait IDs but tolerates display-only fields', async () => {
  const body = await Bun.file(resolve(import.meta.dir, '../../../..', protocol)).text()

  const display = body.replace(
    'type WorkspaceThreadRow = {',
    'type WorkspaceThreadRow = { readonly badge: string;',
  )

  const changed = body.replace(
    'readonly waits: ReadonlyArray<number>',
    'readonly waits: ReadonlyArray<string>',
  )

  expect(checkBoundary(protocol, body)).toBe(fingerprint(body))
  expect(checkBoundary(protocol, display)).toBe(fingerprint(display))
  expect(fingerprint(display)).not.toBe(fingerprint(body))
  expect(() => checkBoundary(protocol, changed)).toThrow('Unreviewed source')
})

const storeSyntax = (source: string) =>
  reviewedSyntax('packages/agent-loop/src/thread-store.ts', source)

test('reviewing an append protects its arguments, not commas or unrelated re-export names', () => {
  const original = storeSyntax("export { read } from './events.ts'; append(events, unless)")

  expect(storeSyntax("export { read, list } from './events.ts'; append( events, unless, )")).toBe(
    original,
  )

  expect(storeSyntax("export { read } from './events.ts'; append(events)")).not.toBe(original)

  expect(storeSyntax("export { read } from './other.ts'; append(events, unless)")).not.toBe(
    original,
  )
})

const protocolSyntax = (source: string) => reviewedSyntax(protocol, source)

test('the syntax review includes executable logic, writer tags and SQL text', () => {
  expect(protocolSyntax('if (saved.length > 0) done()')).not.toBe(
    protocolSyntax('if (saved.length === 0) done()'),
  )

  expect(protocolSyntax("writer('SQL')")).not.toBe(protocolSyntax("writer('Observation')"))

  expect(protocolSyntax('const sql = `SELECT 1 WHERE ? <>`')).not.toBe(
    protocolSyntax('const sql = `SELECT 1 WHERE ? =`'),
  )
})
