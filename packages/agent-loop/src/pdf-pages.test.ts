import { expect, test } from 'bun:test'

import { pdfPages } from './pdf-pages.ts'
import { pdfWithPages } from './pdf.fixture.ts'

const minimal =
  '%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF'

const pages = (text: string) => pdfPages(new TextEncoder().encode(text))

const withObject = (object: string) => minimal.replace('%%EOF', `${object}\n%%EOF`)

test('counts the pages of an explicit, uncompressed page tree', () => {
  expect(pages(minimal)).toBe(1)
  expect(pdfPages(pdfWithPages(101))).toBe(101)
})

test('ignores names inside strings, comments and streams', () => {
  expect(pages(withObject(String.raw`4 0 obj (a \) (/Encrypt) b) endobj`))).toBe(1)
  expect(pages(withObject('% /Type /Page /Encrypt'))).toBe(1)
  expect(pages(withObject('4 0 obj << >> stream\n/Type /Page (\nendstream endobj'))).toBe(1)
})

test.each([
  ['not a PDF', 'This is not a PDF'],
  ['a truncated file', minimal.slice(0, -5)],
  ['a file without pages', minimal.replace('/Type /Page /Parent', '/Parent')],
  ['a count that disagrees with the pages', minimal.replace('/Count 1', '/Count 2')],
  ['an indirect page count', minimal.replace('/Count 1', '/Count 9 0 R')],
  ['an indirect page type', withObject('4 0 obj << /Type 9 0 R >> endobj')],
  ['an indirect list of children', minimal.replace('[3 0 R]', '9 0 R')],
  ['an encrypted file', withObject('trailer << /Encrypt 9 0 R >>')],
  ['compressed objects', withObject('4 0 obj << /Type /ObjStm >> endobj')],
  ['a cross-reference stream', withObject('4 0 obj << /Type /XRef >> endobj')],
  ['an updated file', withObject('trailer << /Prev 9 >>')],
  ['an escaped name', withObject('4 0 obj << /Type /P#61ge >> endobj')],
  ['an open string', withObject('(')],
  ['an open stream', withObject('stream')],
])('does not count the pages of %s', (_name, text) => {
  expect(pages(text)).toBeUndefined()
})
