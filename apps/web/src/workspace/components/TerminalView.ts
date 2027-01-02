import { TerminalTarget } from '@harness/contracts/user-terminal'
import type { TerminalFrame, TerminalSize } from '@harness/contracts/user-terminal'
import { Effect, Equal, Queue, Schema, Stream } from 'effect'
import { Command, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { TerminalPreferences } from '../../settings/terminal-preferences.ts'
import { acceptsSources, CiteSource } from '../cite-source.ts'
import { ChipTarget } from '../message-draft.ts'
import { TerminalInput } from '../services/TerminalInput.ts'
import { TerminalWatch } from '../services/TerminalWatch.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { loadTerminalScreen } from '../terminal-screen.ts'
import { TerminalMatches, TerminalSearch } from '../terminal-search.ts'
import type { TerminalSelection } from '../terminal-selection.ts'
import { MessageFileViewer } from './MessageFileLink.ts'
import { terminalCiteToolbar, TerminalExcerpt, terminalExcerpt } from './TerminalCiteToolbar.ts'
import { terminalSearchBar } from './TerminalSearchBar.ts'

const ScreenState = Schema.Literals(['Connected', 'Disconnected', 'NotStarted', 'NotLoaded'])

const TerminalFile = Schema.Struct({
  path: Schema.String,
  line: Schema.UndefinedOr(Schema.Number),
  column: Schema.UndefinedOr(Schema.Number),
})

const TerminalViewMessage = UiSchema.TaggedEnum({
  ChangedScreen: { screen: ScreenState },
  ChangedInput: { lost: Schema.Boolean },
  OpenedSearch: { request: Schema.Natural },
  ChangedMatches: { matches: TerminalMatches },
  EditedSearch: { query: Schema.String },
  SteppedSearch: { direction: TerminalSearch.fields.direction },
  ClosedSearch: {},
  OpenedFile: { request: Schema.Natural, file: TerminalFile },
  ClosedFile: {},
  ChangedSelection: { excerpt: Schema.NullOr(TerminalExcerpt) },
  ClickedCite: {},
  CitedSelection: { added: Schema.Boolean },
})

type Notice = typeof TerminalViewMessage.Type

const resizeRetry = '1 second'

const writing = () => document.activeElement?.matches('message-field') === true

const ShowTerminal = Mount.makeStream(
  'ShowTerminal',
  {
    args: {
      target: TerminalTarget,
      look: TerminalPreferences,
      search: Schema.NullOr(TerminalSearch),
      file: Schema.Boolean,
      cited: Schema.Natural,
    },
  },
  (container: HTMLElement, { target, look, search, file, cited }, changes) =>
    Stream.callback<Notice, never, TerminalInput | TerminalWatch | WorkspaceClient>((notices) => {
      const changed = (screen: typeof ScreenState.Type) =>
        Queue.offer(notices, TerminalViewMessage.ChangedScreen({ screen }))

      return Effect.gen(function* () {
        const client = yield* WorkspaceClient
        const watch = yield* TerminalWatch
        const input = yield* TerminalInput
        const sizes = yield* Queue.sliding<TerminalSize>(1)
        const early: Array<string> = []
        const open = yield* Effect.tryPromise(loadTerminalScreen)

        let run = 0
        let shown = false
        let started = false
        let requests = 0
        let current = { look, search, file, cited }

        const typed = (data: string) => {
          if (started) {
            input.send(target, { run, data })
          } else {
            early.push(data)
          }
        }

        const sendEarly = () => {
          for (const data of early.splice(0)) {
            input.send(target, { run, data })
          }
        }

        yield* Effect.addFinalizer(() => Effect.sync(sendEarly))

        const selected = (selection: TerminalSelection | null) =>
          Queue.offerUnsafe(
            notices,
            TerminalViewMessage.ChangedSelection({
              excerpt:
                selection && acceptsSources(target.id)
                  ? terminalExcerpt(container, selection)
                  : null,
            }),
          )

        const screen = yield* Effect.acquireRelease(
          Effect.try(() =>
            open(container, look, {
              typed,
              resized: (size) => Queue.offerUnsafe(sizes, size),
              searched: () =>
                Queue.offerUnsafe(
                  notices,
                  TerminalViewMessage.OpenedSearch({ request: ++requests }),
                ),
              matched: (matches) =>
                Queue.offerUnsafe(notices, TerminalViewMessage.ChangedMatches({ matches })),
              openedFile: ({ path, line, column }) =>
                Queue.offerUnsafe(
                  notices,
                  TerminalViewMessage.OpenedFile({
                    request: ++requests,
                    file: { path, line, column },
                  }),
                ),
              selected,
            }),
          ),
          (opened) => Effect.sync(() => opened.dispose()),
        )

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            input.watchLoss(target, (lost) =>
              Queue.offerUnsafe(notices, TerminalViewMessage.ChangedInput({ lost })),
            ),
          ),
          (stop) => Effect.sync(stop),
        )

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            const previous = current

            current = next

            if (!Equal.equals(previous.look, next.look)) {
              screen.restyle(next.look)
            }

            if (!Equal.equals(previous.search, next.search)) {
              screen.find(next.search)
            }

            if (previous.cited !== next.cited) {
              screen.clearSelection()
            }

            if ((previous.search && !next.search) || (previous.file && !next.file && !writing())) {
              screen.focus()
            }
          }),
        ).pipe(Effect.forkScoped)

        const sendSize = Effect.gen(function* () {
          const size = yield* Queue.take(sizes)

          const sent = yield* client.ResizeTerminal({ ...target, ...size }).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          )

          if (sent) {
            if (!started) {
              started = true

              sendEarly()

              yield* changed('Connected')
            }

            return
          }

          if (!started) {
            yield* changed('NotStarted')
          }

          yield* Effect.sleep(resizeRetry)

          if ((yield* Queue.size(sizes)) === 0) {
            yield* Queue.offer(sizes, size)
          }
        })

        const show = (frame: TerminalFrame) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => screen.show(frame))

            run = frame.run

            if (!shown) {
              shown = true

              yield* Effect.forkScoped(Effect.forever(sendSize))
            }

            if (started) {
              yield* changed('Connected')
            }
          })

        yield* watch
          .screen(target, changed('Disconnected'))
          .pipe(Stream.runForEach(show), Effect.ignore, Effect.forkScoped)
      }).pipe(Effect.catch(() => changed('NotLoaded')))
    }).pipe(Stream.changes),
)

const screenText: Record<Exclude<typeof ScreenState.Type, 'Connected'>, string> = {
  Disconnected: 'The screen is not up to date. Reconnecting…',
  NotStarted: 'Could not start the shell. Retrying…',
  NotLoaded: 'Could not load the terminal. Reload the page.',
}

const emptySearch: TerminalSearch = { query: '', direction: 'Next', step: 0 }

export const TerminalView = Html.component({
  name: 'TerminalView',
  props: Schema.Struct({
    target: TerminalTarget,
    name: Schema.NonEmptyString,
    look: TerminalPreferences,
  }),
  model: Schema.Struct({
    screen: ScreenState,
    lost: Schema.Boolean,
    search: Schema.NullOr(TerminalSearch),
    matches: Schema.NullOr(TerminalMatches),
    file: Schema.NullOr(TerminalFile),
    request: Schema.Natural,
    excerpt: Schema.NullOr(TerminalExcerpt),
    refused: Schema.Boolean,
    cited: Schema.Natural,
  }),
  message: TerminalViewMessage,
}).make({
  init: () => ({
    screen: 'Connected',
    lost: false,
    search: null,
    matches: null,
    file: null,
    request: 0,
    excerpt: null,
    refused: false,
    cited: 0,
  }),
  update: {
    ChangedScreen: ($, { screen }) => $.evolve({ screen }),
    ChangedInput: ($, { lost }) => $.evolve({ lost }),
    OpenedSearch: ($, { request }) =>
      $.evolve({ request, search: (search) => search ?? emptySearch }),
    ChangedMatches: ($, { matches }) => $.evolve({ matches }),
    EditedSearch: ($, { query }) =>
      $.evolve({ search: (search) => search && { ...search, query, direction: 'Next' as const } }),
    SteppedSearch: ($, { direction }) =>
      $.evolve({ search: (search) => search && { ...search, direction, step: search.step + 1 } }),
    ClosedSearch: ($) => $.evolve({ search: null, matches: null }),
    OpenedFile: ($, { file, request }) => $.evolve({ file, request }),
    ClosedFile: ($) => $.evolve({ file: null }),
    ChangedSelection: ($, { excerpt }) =>
      $.evolve({ excerpt: () => excerpt, refused: excerpt !== null && $.model.refused }),
    ClickedCite: ($) => {
      const { target, name } = $.props
      const { excerpt } = $.model

      return excerpt === null
        ? $.model
        : $.run(
            CiteSource.make({
              thread: target.id,
              target: ChipTarget.TerminalCitation({
                citation: { terminal: target.terminal, name, ...excerpt.source },
              }),
              focused: true,
            }).pipe(Command.map((added) => TerminalViewMessage.CitedSelection({ added }))),
          )
    },
    CitedSelection: ($, { added }) =>
      added
        ? $.evolve({ excerpt: null, refused: false, cited: (cited) => cited + 1 })
        : $.evolve({ refused: true }),
  },
  view: (h, { screen, lost, search, matches, file, request, excerpt, refused, cited }) => {
    const { target, look } = h.props

    return h.div.class('terminal-view').children(
      screen !== 'Connected' &&
        h.p.class('background-alert').attr('role', 'alert').children(screenText[screen]),
      lost &&
        h.p
          .class('background-alert')
          .attr('role', 'alert')
          .children('Some input did not reach the shell.'),
      search &&
        terminalSearchBar(h, `search-${request}`, search, matches, {
          edited: (query) => TerminalViewMessage.EditedSearch({ query }),
          stepped: (direction) => TerminalViewMessage.SteppedSearch({ direction }),
          closed: TerminalViewMessage.ClosedSearch(),
        }),
      h.div
        .key('screen')
        .class('terminal-screen')
        .onMount(ShowTerminal({ target, look, search, file: file !== null, cited })),
      excerpt && terminalCiteToolbar(h, excerpt, refused, TerminalViewMessage.ClickedCite()),
      file &&
        MessageFileViewer(h, {
          key: `file-${request}`,
          props: { thread: target.id, ...file, opened: true },
          slots: { label: '' },
          onEmit: { Closed: () => TerminalViewMessage.ClosedFile() },
        }),
    )
  },
})
