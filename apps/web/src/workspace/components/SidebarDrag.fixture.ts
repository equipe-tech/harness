import { ThreadId } from '@harness/contracts/ids'
import { PlacementSide } from '@harness/contracts/thread-placement'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html } from 'effect/ui/html'

import { SidebarSelection } from '../sidebar-selection.ts'
import { sidebarDrag } from './SidebarDrag.ts'

const thread = (id: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: ThreadId.make(id),
  project: '/one',
  projectName: 'Project',
  provider: 'Codex',
  status: 'Idle',
  title: id,
  lastActivityAt: null,
  ...overrides,
})

const group = (id: string) => ({ id, name: 'Shared name' })

const selection: SidebarSelection = {
  project: '/one',
  anchor: ThreadId.make('picked'),
  expectedMemberships: [
    { thread: ThreadId.make('hidden'), group: 'original' },
    { thread: ThreadId.make('picked'), group: null },
  ],
}

const Message = UiSchema.TaggedEnum({
  Refreshed: {},
  Dropped: {
    project: Schema.String,
    group: Schema.optionalKey(Schema.NullOr(Schema.String)),
    place: Schema.optionalKey(Schema.Struct({ anchor: ThreadId, side: PlacementSide })),
    expectedMemberships: SidebarSelection.fields.expectedMemberships,
  },
})

const Fixture = Html.component({
  name: 'SidebarDragFixture',
  model: Schema.Struct({ refreshed: Schema.Boolean, drops: Schema.Array(Schema.String) }),
  message: Message,
}).make({
  init: () => ({ refreshed: false, drops: [] }),
  update: {
    Refreshed: ($) => $.evolve({ refreshed: true }),
    Dropped: ($, { _tag, ...drop }) =>
      $.evolve({ drops: [...$.model.drops, JSON.stringify(drop)] }),
  },
  view: (h, { refreshed, drops }) => {
    const rows = [
      thread('picked'),
      thread('single', { group: group(refreshed ? 'changed' : 'first') }),
      thread('member', { group: group(refreshed ? 'new-target' : 'second'), pinnedAt: 1 }),
      thread('pinned', { pinnedAt: 2 }),
      thread('other', { group: group('second'), project: '/two' }),
      thread('worker', { coordinator: ThreadId.make('picked') }),
      thread('archived', { archivedAt: 1 }),
      thread('starting', { starting: true }),
    ]

    const hidden = thread('hidden', {
      project: document.body.hasAttribute('data-mixed') ? '/two' : '/one',
      group: group('newer'),
    })

    return h.aside
      .class('sidebar', 'sidebar-open')
      .onMount(sidebarDrag([...rows, hidden], refreshed ? null : selection, Message.Dropped))
      .children(
        rows.map(({ id }) =>
          h.button
            .key(id)
            .class('thread-row')
            .attrs({ id, draggable: 'true', 'data-drag-thread': id })
            .children(h.span.children(id)),
        ),
        h.button.attrs({ id: 'project', 'data-drop-project': '/one' }).children('Project'),
        h.button.attrs({ id: 'foreign', 'data-drop-project': '/two' }).children('Project'),
        h.button
          .attrs({ id: 'heading', 'data-drop-project': '/one', 'data-drop-group': 'second' })
          .children(h.span.children('Shared name')),
        h.button
          .attr('id', 'refresh')
          .on('click', Message.Refreshed())
          .children(refreshed ? 'Done' : 'Refresh'),
        h.output.children(drops.join('\n')),
      )
  },
})

BrowserHost.mount(Fixture, {}, document.body).pipe(Layer.launch, Effect.runFork)
