import { expect, test } from 'bun:test'

import { selectTests } from './select-tests.ts'

test('selects zero tests when only documentation changes', () => {
  expect(selectTests('core', ['README.md', 'dev/docs/TOOLING.md'])).toEqual({
    mode: 'selected',
    reason: '2 non-core file(s) changed',
    files: [],
  })

  expect(selectTests('browser', ['README.md', 'dev/docs/TOOLING.md'])).toEqual({
    mode: 'selected',
    reason: '2 non-browser file(s) changed',
    files: [],
  })
})

test('fails closed to the full suite when an unknown file outside rules changes', () => {
  const coreAll = selectTests('core', undefined)
  const coreUnknown = selectTests('core', ['unrecognized-root-config.yaml'])
  const browserAll = selectTests('browser', undefined)
  const browserUnknown = selectTests('browser', ['unrecognized-root-config.yaml'])

  expect(coreUnknown.mode).toBe('all')
  expect(coreUnknown.files).toEqual(coreAll.files)
  expect(browserUnknown.mode).toBe('all')
  expect(browserUnknown.files).toEqual(browserAll.files)
})

test('tracks string-referenced worker modules and keeps core and browser suites disjoint', () => {
  const coreAll = new Set(selectTests('core', undefined).files)
  const browserAll = new Set(selectTests('browser', undefined).files)

  expect(browserAll.size).toBeGreaterThan(10)

  for (const file of browserAll) {
    expect(coreAll.has(file)).toBe(false)
  }

  const workerSelection = selectTests('core', ['packages/agent-loop/src/database-worker.ts'])

  expect(workerSelection.mode).toBe('selected')
  expect(workerSelection.files).toContain('packages/agent-loop/src/database-pool.test.ts')
  expect(workerSelection.files).toContain('apps/cli/src/main.test.ts')
  expect(selectTests('browser', ['packages/agent-loop/src/database-worker.ts']).files).toEqual([])
})

test('routes browser fixture changes only to affected browser tests', () => {
  const fixture = ['apps/web/src/workspace/components', 'Conversation.window.fixture.ts'].join('/')
  const browserSelection = selectTests('browser', [fixture])
  const coreSelection = selectTests('core', [fixture])

  expect(browserSelection.mode).toBe('selected')

  expect(browserSelection.files).toEqual([
    'apps/web/src/workspace/components/Conversation.disclosure.test.ts',
    'apps/web/src/workspace/components/Conversation.position.test.ts',
    'apps/web/src/workspace/components/Conversation.window.test.ts',
    'apps/web/src/workspace/components/JumpToQuestion.window.test.ts',
    'apps/web/src/workspace/components/RunFold.window.test.ts',
    'apps/web/src/workspace/components/TurnNavigator.window.test.ts',
  ])

  expect(coreSelection.files).toEqual([])
})

test('resolves package subpath imports when tracing web module changes', () => {
  const target = ['apps/web/src/components', 'ReturnFocus.ts'].join('/')
  const selection = selectTests('core', [target])

  expect(selection.mode).toBe('selected')
  expect(selection.files).toContain('apps/web/src/App.workers.test.ts')
})

test.each(['dither-worker', 'highlight-worker'])(
  'selects the server test when the computed %s entry changes',
  (entry) => {
    const selection = selectTests('core', [`apps/web/src/${entry}.ts`])

    expect(selection.mode).toBe('selected')
    expect(selection.files).toContain('apps/server/src/server.test.ts')
  },
)

test.each(['sidecar.ts', 'sidecar-session.ts'])(
  'selects the sidecar tests when %s changes',
  (name) => {
    const selection = selectTests('core', [['apps/desktop/src', name].join('/')])

    expect(selection.mode).toBe('selected')
    expect(selection.files).toContain('apps/desktop/src/sidecar.test.ts')
    expect(selection.files).toContain('apps/desktop/src/compiled-upgrade.test.ts')
  },
)

test('runs both full suites when the shared import resolver changes', () => {
  for (const suite of ['core', 'browser'] as const) {
    expect(selectTests(suite, ['dev/scripts/workspace-packages.ts']).mode).toBe('all')
  }
})

test('fails closed to the full suite when a workspace module is deleted', () => {
  const coreAll = selectTests('core', undefined)
  const selection = selectTests('core', ['apps/web/src/components/deleted-helper.ts'])

  expect(selection.mode).toBe('all')
  expect(selection.files).toEqual(coreAll.files)
})

test('runs every browser test and only the server tests that read stylesheets when one changes', () => {
  const stylesheet = ['apps/web/src/styles.css']
  const core = selectTests('core', stylesheet)

  expect(selectTests('browser', stylesheet).mode).toBe('all')
  expect(core.mode).toBe('selected')
  expect(core.files).toContain('apps/server/src/web-assets.test.ts')
  expect(core.files).toContain('apps/server/src/server.test.ts')
  expect(core.files).not.toContain('packages/agent-loop/src/database-pool.test.ts')
})
