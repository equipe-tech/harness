import { expect, test } from 'bun:test'

import { unscopedHas } from './unscoped-has.ts'

const found = (...lists: ReadonlyArray<string>) =>
  unscopedHas([
    {
      path: 'apps/web/src/styles.css',
      text: lists.map((list) => `${list} {\n  padding: 0;\n}\n`).join(''),
    },
  ]).map(({ selector }) => selector)

test('reports a :has() selector whose styled element could be any element', () => {
  expect(
    found(
      '.tabs:has(> :nth-child(3)) > :first-child',
      '.page:has(> .facts) > *',
      '.page:has(> .facts) > :not(.facts)',
      '.page:has(> .facts) > :nth-child(2n + 1)',
      '.page:has(> .facts) > :is(.main, *)',
      '.page:has(> .facts) > :is(*, .main)',
      '.page:has(> .facts) ::before',
      ':has(> .facts)',
    ),
  ).toEqual([
    '.tabs:has(> :nth-child(3)) > :first-child',
    '.page:has(> .facts) > *',
    '.page:has(> .facts) > :not(.facts)',
    '.page:has(> .facts) > :nth-child(2n + 1)',
    '.page:has(> .facts) > :is(.main, *)',
    '.page:has(> .facts) > :is(*, .main)',
    '.page:has(> .facts) ::before',
    ':has(> .facts)',
  ])
})

test('allows a :has() selector that names the styled element', () => {
  expect(
    found(
      '.tabs:has(> :nth-child(3))',
      '.tabs:has(> :nth-child(3)) > .tab:first-child',
      '.tabs:has(> :nth-child(3)) > :where(.tab):first-child',
      '.page:has(> .facts) > :where(.main, .side > .facts)',
      '.page:has(> .facts) > :is(.main, .facts)',
      '.page:has(> .facts) > ul::before',
      '.page:has(> .facts) > [data-wide]',
      '.page:has(> .facts, .main) > #title',
      ':is(.head:has(:focus-visible), .head[data-open]) > .row:not(:active)',
    ),
  ).toEqual([])
})

test('allows any styled element when the selector has no :has()', () => {
  expect(found('.card > *', '.card > :first-child')).toEqual([])
})

test('reports one selector of a list inside a container query without its neighbors', () => {
  const text = [
    '@container workers (width >= 832px) {',
    '  .page > *,',
    '  .page:has(> .facts) > .main,',
    '  .page:has(> .facts)',
    '    > * {',
    '    padding: 0;',
    '  }',
    '}',
    '',
  ].join('\n')

  expect(unscopedHas([{ path: 'apps/web/src/pull-request.css', text }])).toEqual([
    { path: 'apps/web/src/pull-request.css', selector: '.page:has(> .facts) > *' },
  ])
})

test('checks a nested rule against every selector of its parent', () => {
  const text = [
    '.card:has(> .flag),',
    '.panel {',
    '  > * {',
    '    padding: 0;',
    '  }',
    '  &:hover,',
    '  > .title {',
    '    margin: 0;',
    '  }',
    '}',
    '',
  ].join('\n')

  expect(unscopedHas([{ path: 'apps/web/src/styles.css', text }])).toEqual([
    { path: 'apps/web/src/styles.css', selector: '.card:has(> .flag), .panel { > *' },
  ])
})
