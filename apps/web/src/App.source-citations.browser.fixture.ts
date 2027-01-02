import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue, Stream } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { defaultPreferences } from './settings/preferences.ts'
import { parentId, parentThread, sideChatServer } from './side-chats.test-utils.ts'
import { TerminalWatch } from './workspace/services/TerminalWatch.ts'

const config = [
  "import { defineConfig } from 'vite'",
  '',
  'export default defineConfig({',
  "  base: '/',",
  '  server: { port: 5173 },',
  '})',
  '',
].join('\n')

const message = (sequence: number, role: 'User' | 'Assistant', text: string) => ({
  _tag: 'Message' as const,
  sequence,
  role,
  text,
  sentAt: null,
})

const lines = { startLine: 3, endLine: 4 }
const quoted = "export default defineConfig({\n  base: '/',"
const sent = 'config.ts L3 to L4 old.ts L1 see Terminal 1 lines 2-3'

const { runId: _run, ...settled } = parentThread

const thread: ThreadDetail = {
  ...settled,
  status: 'Idle',
  sequence: 4,
  timeline: [
    message(1, 'User', 'Why does the build fail?'),
    {
      ...message(2, 'Assistant', 'The base path is set in [the config](src/config.ts).'),
      final: true as const,
    },
    {
      ...message(3, 'User', sent),
      mentions: [
        {
          start: 0,
          end: 18,
          target: {
            _tag: 'FileCitation',
            citation: { path: 'src/config.ts', ...lines, text: quoted, comment: 'Keep this?' },
          },
        },
        {
          start: 19,
          end: 28,
          target: {
            _tag: 'FileCitation',
            citation: { path: 'src/config.ts', startLine: 1, endLine: 1, text: 'const old = 1' },
          },
        },
        {
          start: 33,
          end: 53,
          target: {
            _tag: 'TerminalCitation',
            citation: {
              terminal: 'gone',
              name: 'Terminal 1',
              startLine: 2,
              endLine: 3,
              text: '$ bun run build\nerror: missing base',
            },
          },
        },
      ],
    },
    { ...message(4, 'Assistant', 'Both are fine.'), final: true as const },
  ],
}

let refusing = false

const side: ThreadDetail = {
  ...settled,
  id: ThreadId.make('side'),
  title: 'Where is the base path?',
  status: 'Idle',
  coordinator: parentId,
  sideChat: { access: 'ReadOnly' },
  sequence: 2,
  timeline: [
    message(1, 'User', 'Where is the base path?'),
    { ...message(2, 'Assistant', 'In [the config](src/config.ts).'), final: true as const },
  ],
}

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

const on = (name: string, listener: (event: Event) => void) =>
  document.addEventListener(name, listener)

on('refuse', () => {
  refusing = true
})

on('accept', () => {
  refusing = false
})

Effect.gen(function* () {
  const frames = yield* Queue.unbounded<{
    readonly _tag: 'Snapshot' | 'Output'
    readonly run: number
    readonly output: string
  }>()

  yield* Queue.offer(frames, {
    _tag: 'Snapshot',
    run: 1,
    output: '$ bun test\r\n2 pass\r\n1 fail\r\n$ ',
  })

  on('output', (event) => {
    if ('detail' in event) {
      Queue.offerUnsafe(frames, { _tag: 'Output', run: 1, output: String(event.detail) })
    }
  })

  const { app, received } = yield* sideChatServer([thread, side], {
    submits: Effect.suspend(() =>
      refusing ? Effect.fail(new WorkspaceError({ reason: 'Unavailable' })) : Effect.void,
    ),
    files: (path) =>
      path === 'src/config.ts'
        ? { name: 'config.ts', mediaType: 'text/plain', base64: btoa(config) }
        : undefined,
    terminals: Layer.succeed(TerminalWatch, {
      list: () =>
        Stream.concat(
          Stream.make([{ id: 'first', number: 1, status: 'Running' as const }]),
          Stream.never,
        ),
      screen: () => Stream.fromQueue(frames),
    }),
  })

  yield* BrowserHost.mountEffect(
    app(),
    { selected: parentId, initialPreferences: { ...defaultPreferences } },
    root,
  )

  on('list-requests', () => {
    root.dataset['requests'] = JSON.stringify(received)
  })

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
