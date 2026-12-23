import { expect, test } from 'bun:test'

import { MarkdownParser } from 'effect/ui/html'
import type { Markdown } from 'effect/ui/html'

import { chipLabel, gitHubUrlTarget, referenceLink, statusTargets } from './github-links.ts'
import { linkReference, messageLinkParts, withReferenceLinks } from './message-links.ts'

const shown = (text: string) =>
  messageLinkParts(text).map((part) =>
    typeof part === 'string'
      ? part
      : part._tag === 'Url'
        ? ['url', part.url]
        : [
            'reference',
            part.label,
            referenceLink(part.reference, { owner: 'team', name: 'app' })?.url,
          ],
  )

test('splits URLs and GitHub references out of plain text', () => {
  expect(
    shown(
      'See https://github.com/team/app/pull/4#discussion_r9), #12, other/lib#3, a1b2c3d and @octo.',
    ),
  ).toEqual([
    'See ',
    ['url', 'https://github.com/team/app/pull/4#discussion_r9'],
    '), ',
    ['reference', '#12', 'https://github.com/team/app/issues/12'],
    ', ',
    ['reference', 'other/lib#3', 'https://github.com/other/lib/issues/3'],
    ', ',
    ['reference', 'a1b2c3d', 'https://github.com/team/app/commit/a1b2c3d'],
    ' and ',
    ['reference', '@octo', 'https://github.com/octo'],
    '.',
  ])
})

test('keeps emails, packages, file names, plain numbers, hex words and URL fragments as text', () => {
  const text =
    'mail me@example.com, use @effect/platform, see @shot.png v#2.1, 1234567 defaced issue#4 path/#5 x@abc1234'

  expect(shown(text)).toEqual([text])
})

test('trims excess closing delimiters without removing balanced pairs', () => {
  const suffix = ')]'.repeat(4000)

  expect(shown(`(https://example.com/a(b)[c]${suffix}.`)).toEqual([
    '(',
    ['url', 'https://example.com/a(b)[c]'],
    `${suffix}.`,
  ])
})

test('keeps a trailing underscore in the URL destination', () => {
  expect(shown('See https://example.com/report_.')).toEqual([
    'See ',
    ['url', 'https://example.com/report_'],
    '.',
  ])
})

test('links all-digit and all-letter SHAs only when qualified', () => {
  expect(shown('other/lib@1234567 1234567 defaced other/lib@defaced')).toEqual([
    ['reference', 'other/lib@1234567', 'https://github.com/other/lib/commit/1234567'],
    ' 1234567 defaced ',
    ['reference', 'other/lib@defaced', 'https://github.com/other/lib/commit/defaced'],
  ])
})

test('reads the item, comment, review and commit a GitHub URL names', () => {
  expect(
    [
      'https://github.com/team/app/pull/410#discussion_r4875602442',
      'https://github.com/team/app/issues/7#issuecomment-55',
      'https://github.com/team/app/pull/8#pullrequestreview-66',
      'https://github.com/team/app/pull/9/commits/abcdef1234567',
      'https://github.com/team/app/commit/abcdef1',
      'https://github.com/team/app/pull/10/files',
      'https://github.com/team/app/tree/main',
      'https://gist.github.com/team/1',
    ].map(gitHubUrlTarget),
  ).toEqual([
    {
      _tag: 'Item',
      owner: 'team',
      name: 'app',
      number: 410,
      subject: { _tag: 'ReviewComment', id: 4_875_602_442 },
    },
    {
      _tag: 'Item',
      owner: 'team',
      name: 'app',
      number: 7,
      subject: { _tag: 'IssueComment', id: 55 },
    },
    { _tag: 'Item', owner: 'team', name: 'app', number: 8, subject: { _tag: 'Review', id: 66 } },
    {
      _tag: 'Item',
      owner: 'team',
      name: 'app',
      number: 9,
      subject: { _tag: 'Commit', sha: 'abcdef1234567' },
    },
    { _tag: 'Commit', owner: 'team', name: 'app', sha: 'abcdef1' },
    { _tag: 'Item', owner: 'team', name: 'app', number: 10 },
    undefined,
    undefined,
  ])
})

test('leaves a short reference unlinked without a GitHub remote', () => {
  const [part] = messageLinkParts('#12')

  expect(
    typeof part === 'object' && part._tag === 'Reference' && referenceLink(part.reference, null),
  ).toBe(undefined)
})

const inlineShape = (node: Markdown.Inline) => {
  switch (node._tag) {
    case 'Link':
      return [linkReference(node)?._tag ?? 'Url', node.url]
    case 'Text':
    case 'InlineCode':
      return [node._tag, node.value]
    default:
      return node._tag
  }
}

test('links references in markdown text but not in code or link labels', () => {
  const { blocks } = withReferenceLinks(
    MarkdownParser.parseMarkdownLenient('Fixes #3, not `#4` or [#5](https://example.com).', {
      islands: {},
    }).document,
  )

  const [paragraph] = blocks

  expect(paragraph?._tag === 'Paragraph' && paragraph.content.map(inlineShape)).toEqual([
    ['Text', 'Fixes '],
    ['Item', '#3'],
    ['Text', ', not '],
    ['InlineCode', '#4'],
    ['Text', ' or '],
    ['Url', 'https://example.com'],
    ['Text', '.'],
  ])
})

test('keeps qualified GitHub references intact beside file paths in assistant prose', () => {
  const text = 'acme/site.js#42 acme/site.js@a1b2c3d src/site.js#L42'
  const { document } = MarkdownParser.parseMarkdownLenient(text, { islands: {} })
  const [paragraph] = withReferenceLinks(document).blocks

  expect(paragraph?._tag === 'Paragraph' && paragraph.content.map(inlineShape)).toEqual([
    ['Item', 'acme/site.js#42'],
    ['Text', ' '],
    ['Commit', 'acme/site.js@a1b2c3d'],
    ['Text', ' '],
    ['Url', 'src/site.js#L42'],
  ])
})

test('shortens a bare GitHub URL and keeps a written label', () => {
  const pull = 'https://github.com/team/app/pull/7'

  expect([
    chipLabel(pull, pull),
    chipLabel(`${pull}#issuecomment-5`, `${pull}#issuecomment-5`),
    chipLabel(pull, '#7'),
    chipLabel(pull, 'the totals fix'),
    chipLabel('https://github.com/team/app', 'https://github.com/team/app'),
  ]).toEqual(['app#7', 'app#7 (comment)', '#7', undefined, undefined])
})

const read = (number: number) =>
  statusTargets(gitHubUrlTarget(`https://github.com/team/app/pull/${number}`))

test('reads no status for a number outside the GraphQL integer range', () => {
  expect([read(2_147_483_647), read(2_147_483_648)]).toEqual([
    [{ owner: 'team', name: 'app', number: 2_147_483_647 }],
    [],
  ])
})
