import { Effect, Layer, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { BrowserHost, Html } from 'effect/ui/html'

import { AppMessage } from '../../app-state.ts'
import { boardTask, openedBoard } from '../board-page.fixture.ts'
import { api, boardView, web } from './BoardBody.fixture.ts'
import { boardBody } from './BoardBody.ts'

const full = document.body.hasAttribute('data-full')
const long = 'Unbroken'.repeat(14)
const member = { ...web, title: long }

const done = Array.from({ length: full ? 126 : 4 }, (_, index) =>
  boardTask(`${full ? long : 'Done'} ${index}`, { _tag: 'Completed', member: member.id }),
)

const moving = boardTask('Port the parser', { _tag: 'Claimed', member: member.id })
const moved = { ...moving, state: { _tag: 'Completed', member: member.id } } as const
const ready = boardTask('Write the fixture', { _tag: 'Open' }, { ready: true })

const detail = {
  ...moving,
  expected: `First line\n${long}`,
  needs: [{ id: ready.id, title: long, state: 'Open' as const }],
  lastEdit: { reason: long, member: member.id },
  lastResolution: { reason: long, member: member.id, resolution: long },
}

const Fixture = Html.component({
  name: 'BoardBodyFixture',
  model: Schema.Struct({
    moved: Schema.Boolean,
    expanded: Schema.Boolean,
    focusedRow: Schema.NullOr(Schema.String),
  }),
  message: AppMessage,
}).make({
  init: () => ({ moved: false, expanded: full, focusedRow: null }),
  update: ($, message) => {
    switch (message._tag) {
      case 'ClosedInbox':
        return $.evolve({ moved: true })
      case 'FocusedOverviewRow':
        return $.evolve({ focusedRow: message.row })
      case 'ToggledFinishedTasks':
        return $.evolve({ expanded: (expanded) => !expanded })
      default:
        return $.model
    }
  },
  view: (h, model) => {
    const page = openedBoard({
      open: model.moved ? [ready] : [moving, ready],
      finished: { tasks: model.moved ? [moved, ...done] : done },
      ...(full && {
        detail,
        guarantee: { criteria: long, reviewer: member.id, status: 'Working' },
      }),
    })

    return h.main.children(
      boardBody(
        h,
        boardView(
          { _tag: 'Opened', page },
          { task: full ? moving.id : null, finished: model.expanded },
          { members: [api, member], threads: [api, member], focusedRow: model.focusedRow },
        ),
      ),
      h.button.attr('id', 'move').on('click', AppMessage.ClosedInbox()).children('Move'),
    )
  },
})

BrowserHost.mount(Fixture, {}, document.body).pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.launch,
  Effect.runFork,
)
