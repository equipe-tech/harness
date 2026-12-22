import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { privateMemory } from '@harness/contracts/memory'
import type {
  MemoryEvidence,
  MemoryReceipt,
  MemoryUpdate,
  MemoryView,
} from '@harness/contracts/memory'
import { WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue } from 'effect'
import { RpcGroup } from 'effect/rpc'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { button } from '../../projects/components/project-dialog-play.test-utils.ts'
import { workspaceHttp } from '../../workspace-rpc.test-utils.ts'
import { MemoryPage } from './MemoryPage.ts'

const requests = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) =>
      rpc._tag === 'ListProjects' ||
      rpc._tag === 'GetMemory' ||
      rpc._tag === 'GetMemoryEvidence' ||
      rpc._tag === 'UpdateMemory',
  ),
)

const select = (name: string) => HtmlLocator.role('combobox', { name })
const option = (name: string) => HtmlLocator.role('option', { name })

test('changing projects drops the previous notes and only permits a decision linked to the current source revision', () =>
  Effect.gen(function* () {
    const project = '/work/atlas'
    const source = { thread: ThreadId.make('plan'), sequence: 3, revision: 2 }
    const selected = { source, label: 'user', excerpt: 'Always use metric.' }
    const note = { kind: 'Decision', topic: 'Units', text: 'Metric', source } as const
    const local: MemoryView = { project, version: 'b', entries: [], policy: privateMemory }
    const prefs = { kind: 'Preference', topic: 'Time', text: 'Local time', source: null } as const
    const current = yield* Queue.unbounded<MemoryView>()
    const evidence = yield* Queue.unbounded<MemoryEvidence>()
    const calls: Array<MemoryUpdate> = []

    const client = workspaceHttp(requests).pipe(
      Layer.provide(
        requests.toLayer({
          ListProjects: () => Effect.succeed([{ name: 'Atlas', path: project, shown: '~/atlas' }]),
          GetMemory: ({ project }) =>
            project
              ? Queue.take(current)
              : Effect.succeed({
                  project: null,
                  version: 'a',
                  entries: [{ ...prefs, id: 'p', available: true, updatedAt: 1 }],
                  policy: privateMemory,
                }),
          GetMemoryEvidence: ({ sequence }) =>
            sequence ? Queue.take(evidence) : Effect.succeed({ events: [selected] }),
          UpdateMemory: (update) => {
            calls.push(update)

            return Effect.succeed({
              ...local,
              version: 'c',
              savedId: 'n',
              entries: [{ ...note, id: 'n', available: true, updatedAt: 2 }],
            })
          },
        }),
      ),
    )

    const play = yield* HtmlPlay.make(MemoryPage.pipe(Component.provide(client)), {
      live: true,
      threads: [
        { id: ThreadId.make('out'), project: '/work/other', title: 'Other' },
        { id: source.thread, project, title: 'Planning' },
      ],
    })

    yield* play.expect(Locator.text('Local time')).toExist()

    yield* play.click(select('Manage memory'))

    yield* play.click(option('Atlas'))

    yield* play.expect(Locator.text('Local time')).toBeAbsent()

    yield* play.expect(button('Add preference')).toBeAbsent()

    yield* Queue.offer(current, local)

    yield* play.click(button('Add decision'))

    yield* play.type(HtmlLocator.label('Topic'), 'Units')

    yield* play.type(HtmlLocator.label('Decision'), 'Metric')

    yield* play.expect(button('Save note')).toBeDisabled()

    yield* play.click(select('Source thread'))

    yield* play.expect(option('Other')).toBeAbsent()

    yield* play.click(option('Planning'))

    yield* play.click(button('Use #3 · user'))

    yield* play.expect(button('Save note')).toBeDisabled()

    yield* Queue.offer(evidence, { events: [{ ...selected, source: { ...source, revision: 4 } }] })

    yield* play.expect(HtmlLocator.role('alert')).toHaveText('This source is no longer available.')

    yield* play.expect(button('Save note')).toBeDisabled()

    yield* play.click(button('Change source'))

    yield* play.click(button('Use #3 · user'))

    yield* Queue.offer(evidence, { events: [selected] })

    yield* play.expect(button('Save note')).toBeDisabled(false)

    yield* play.click(button('Save note'))

    yield* play.expect(button('Edit Units')).toExist()

    expect(calls).toEqual([
      {
        project: '/work/atlas',
        version: 'b',
        change: {
          _tag: 'Save',
          id: null,
          note: {
            kind: 'Decision',
            topic: 'Units',
            text: 'Metric',
            source: { thread: ThreadId.make('plan'), sequence: 3, revision: 2 },
          },
        },
      },
    ])
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  ))

test('typing during a save can be saved again while the next memory read is pending', () =>
  Effect.gen(function* () {
    const reads = yield* Queue.unbounded<MemoryView>()
    const replies = yield* Queue.unbounded<MemoryReceipt>()
    const calls: Array<MemoryUpdate> = []
    const empty: MemoryView = { project: null, version: 'a', entries: [], policy: privateMemory }
    const note = { kind: 'Preference', topic: 'Units', text: 'Metric', source: null } as const

    const saved = (version: string, text: string) => ({
      ...empty,
      version,
      savedId: 'units',
      entries: [{ ...note, text, id: 'units', available: true, updatedAt: 1 }],
    })

    const client = workspaceHttp(requests).pipe(
      Layer.provide(
        requests.toLayer({
          ListProjects: () => Effect.succeed([]),
          GetMemory: () => Queue.take(reads),
          GetMemoryEvidence: () => Effect.succeed({ events: [] }),
          UpdateMemory: (update) => {
            calls.push(update)

            return Queue.take(replies)
          },
        }),
      ),
    )

    const play = yield* HtmlPlay.make(MemoryPage.pipe(Component.provide(client)), {
      live: true,
      threads: [],
    })

    const text = HtmlLocator.label('Preference')

    yield* Queue.offer(reads, empty)

    yield* play.click(button('Add preference'))

    yield* play.type(HtmlLocator.label('Topic'), 'Units')

    yield* play.type(text, 'Metric')

    yield* play.click(button('Save note'))

    yield* play.type(text, 'Metric only')

    yield* Queue.offer(replies, saved('b', 'Metric'))

    yield* play.expect(button('Save note')).toBeDisabled(false)

    yield* play.click(button('Save note'))

    yield* Queue.offer(replies, saved('c', 'Metric only'))

    yield* play.expect(button('Edit Units')).toExist()

    expect(calls.map(({ version, change }) => ({ version, change }))).toEqual([
      { version: 'a', change: { _tag: 'Save', id: null, note } },
      {
        version: 'b',
        change: { _tag: 'Save', id: 'units', note: { ...note, text: 'Metric only' } },
      },
    ])
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer()),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  ))
