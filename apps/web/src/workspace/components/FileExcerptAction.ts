import { ThreadId } from '@harness/contracts/ids'
import { fileCitationCommentLimit, fileCitationRange } from '@harness/contracts/source-citation'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Command, Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { paintHighlight } from '../citation-highlight.ts'
import { acceptsSources, CiteSource } from '../cite-source.ts'
import { fileExcerpt } from '../file-excerpt.ts'
import { fileSelectionPlace, fileTextClass, selectedFileText } from '../file-selection.ts'
import { ChipTarget } from '../message-draft.ts'
import { observeSelectionActions } from '../passage-selection.ts'
import { isElement } from '../reference-drag.ts'
import { PlaceToolbar, pressToolbar, toolbarClass, ToolbarPlace } from './PassageAction.ts'

const Lines = Schema.Struct({ startLine: Schema.Natural, endLine: Schema.Natural })

const FileSelection = Schema.Struct({ lines: Lines, place: ToolbarPlace })

const FileExcerptMessage = UiSchema.TaggedEnum({
  ChangedSelection: { selection: Schema.NullOr(FileSelection) },
  ClickedQuote: {},
  ClickedComment: {},
  EditedComment: { text: Schema.String },
  SubmittedComment: { quotes: Schema.Boolean },
  CancelledComment: {},
  AddedExcerpt: { added: Schema.Boolean, closes: Schema.Boolean },
})

const touchesFile = (target: EventTarget | null) =>
  isElement(target) && target.closest(`.${fileTextClass}`) !== null

const FollowFileSelection = Mount.makeStream(
  'FollowFileSelection',
  { args: { thread: ThreadId } },
  (host: HTMLElement, { thread }) =>
    Stream.callback<typeof FileSelection.Type | null>((queue) =>
      Effect.gen(function* () {
        const container = 'parentElement' in host ? host.parentElement : null

        if (container === null || typeof ResizeObserver === 'undefined') {
          return
        }

        const listening = new AbortController()
        const { signal } = listening
        const toolbar = () => host.querySelector<HTMLElement>(`.${toolbarClass}`)

        const show = (releaseX: number | null, touchClearance: number) => {
          const selected = acceptsSources(thread) ? selectedFileText(container) : undefined

          const place =
            selected && fileSelectionPlace(container, selected, releaseX, touchClearance)

          Queue.offerUnsafe(queue, selected && place ? { lines: selected.lines, place } : null)
        }

        const actions = observeSelectionActions(
          {
            element: container,
            actions: toolbar,
            touchable: touchesFile,
            selected: show,
            dismissed: () => {
              Queue.offerUnsafe(queue, null)
            },
          },
          signal,
        )

        host.ownerDocument.addEventListener(
          'keydown',
          (event) => {
            const shown = toolbar()

            if (shown !== null) {
              pressToolbar(shown, event)
            }
          },
          { capture: true, signal },
        )

        const resizes = new ResizeObserver(actions.refresh)

        resizes.observe(container)

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            resizes.disconnect()

            listening.abort()
          }),
        )
      }),
    ),
)

const ClearSelection = Command.make('ClearQuotedSelection', {}, () =>
  Effect.sync(() => {
    document.getSelection()?.removeAllRanges()

    return Component.noop
  }),
)

const commentHighlight = 'harness-file-comment'

const HoldCommentedLines = Mount.make('HoldCommentedLines', {}, (field: HTMLTextAreaElement) =>
  Effect.gen(function* () {
    const { ownerDocument: document } = field
    const container = 'closest' in field ? field.closest('.message-file-preview') : null
    const range = container && selectedFileText(container)?.range

    if (range) {
      yield* Effect.acquireRelease(
        Effect.sync(() => paintHighlight(document, commentHighlight, range)),
        (clear) => Effect.sync(() => clear?.()),
      )
    }

    field.focus({ preventScroll: true })

    return Component.noop
  }),
)

type Press = Pick<Html.KeyPayload, 'key' | 'composing' | 'meta' | 'ctrl' | 'repeat'>

const commentKey = ({ key, composing, meta, ctrl, repeat }: Press) => {
  if (composing) {
    return undefined
  }

  if (key === 'Escape') {
    return FileExcerptMessage.CancelledComment()
  }

  return key === 'Enter' && (meta || ctrl) && !repeat
    ? FileExcerptMessage.SubmittedComment({ quotes: false })
    : undefined
}

const actionLook = buttonClass({ variant: 'ghost', size: 'xs' })

const Draft = Schema.Struct({ ...FileSelection.fields, text: Schema.String })

const commentCard = (
  h: Html.H<typeof FileExcerptMessage.Type>,
  { lines, place, text }: typeof Draft.Type,
  refused: boolean,
) => {
  const blank = text.trim() === ''

  return h.div
    .key('comment')
    .class('file-comment')
    .attrs({ role: 'group', 'aria-label': `Comment on ${fileCitationRange(lines)}` })
    .onMount(PlaceToolbar({ place, label: `${refused}` }))
    .children(
      h.textarea
        .class('citation-comment-field')
        .attrs({
          'aria-label': `Comment on ${fileCitationRange(lines)}`,
          placeholder: 'Add a comment…',
          rows: '2',
          dir: 'auto',
          maxlength: String(fileCitationCommentLimit),
        })
        .onMount(HoldCommentedLines())
        .value(text)
        .on('input', ({ value }) => FileExcerptMessage.EditedComment({ text: value }))
        .on('keydown', commentKey, { preventDefault: true }),
      refused &&
        h.p.key('refused').attr('role', 'alert').children('The message has no room for this.'),
      h.div.class('citation-comment-actions').children(
        h.button
          .class(actionLook)
          .attr('type', 'button')
          .on('click', FileExcerptMessage.CancelledComment())
          .children('Cancel'),
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attr('type', 'button')
          .on('click', FileExcerptMessage.SubmittedComment({ quotes: true }))
          .children('Cite'),
        h.button
          .class(buttonClass({ size: 'xs' }))
          .attr('type', 'button')
          .disabled(blank)
          .on('click', FileExcerptMessage.SubmittedComment({ quotes: false }))
          .children('Comment'),
      ),
    )
}

const selectionToolbar = (
  h: Html.H<typeof FileExcerptMessage.Type>,
  { place }: typeof FileSelection.Type,
  refused: boolean,
) => {
  const label = refused ? 'Cannot add citation' : 'Cite'

  return h.div
    .key('shown')
    .class(toolbarClass)
    .attrs({ role: 'toolbar', 'aria-label': 'Selection actions', tabindex: '-1' })
    .onMount(PlaceToolbar({ place, label }))
    .on('pointerdown', () => undefined, { preventDefault: true })
    .on('mousedown', () => undefined, { preventDefault: true })
    .children(
      h.button
        .key('cite')
        .class(actionLook)
        .attrs({
          type: 'button',
          'data-cite': '',
          'aria-label': refused
            ? 'The message has no room for this citation'
            : 'Cite selection in composer',
          'aria-keyshortcuts': 'Alt+Shift+C',
        })
        .disabled(refused)
        .on('click', FileExcerptMessage.ClickedQuote())
        .children(icon(h, 'quote'), label),
      h.button
        .key('comment')
        .class(actionLook)
        .attrs({ type: 'button', 'aria-label': 'Comment on selection' })
        .disabled(refused)
        .on('click', FileExcerptMessage.ClickedComment())
        .children(icon(h, 'pen'), 'Comment'),
    )
}

export const FileExcerptAction = Html.component({
  name: 'FileExcerptAction',
  props: Schema.Struct({ thread: ThreadId, path: Schema.String, text: Schema.String }),
  model: Schema.Struct({
    selection: Schema.NullOr(FileSelection),
    draft: Schema.NullOr(Draft),
    refused: Schema.Boolean,
    added: Schema.Boolean,
  }),
  message: FileExcerptMessage,
  events: UiSchema.TaggedEnum({ Cited: {}, ChangedCommenting: { commenting: Schema.Boolean } }),
}).make({
  init: () => ({ selection: null, draft: null, refused: false, added: false }),
  update: {
    ChangedSelection: ($, { selection }) =>
      $.model.draft !== null || (selection === null && $.model.selection === null)
        ? $.model
        : $.evolve({ selection: () => selection, refused: false, added: false }),
    ClickedQuote: ($) => {
      const { thread, path, text } = $.props
      const lines = $.model.selection?.lines

      return lines === undefined
        ? $.model
        : $.run(
            CiteSource.make({
              thread,
              target: ChipTarget.FileCitation({ citation: fileExcerpt(path, text, lines) }),
              focused: false,
            }).pipe(
              Command.map((added) => FileExcerptMessage.AddedExcerpt({ added, closes: true })),
            ),
          )
    },
    ClickedComment: ($) => {
      const { selection } = $.model

      return selection === null
        ? $.model
        : $.evolve({ selection: null, draft: () => ({ ...selection, text: '' }) }).emit({
            _tag: 'ChangedCommenting',
            commenting: true,
          })
    },
    EditedComment: ($, { text }) =>
      $.evolve({ draft: (draft) => draft && { ...draft, text }, refused: false }),
    SubmittedComment: ($, { quotes }) => {
      const { thread, path, text } = $.props
      const { draft } = $.model
      const blank = draft?.text.trim() === ''

      return draft === null || (blank && !quotes)
        ? $.model
        : $.run(
            CiteSource.make({
              thread,
              target: ChipTarget.FileCitation({
                citation: fileExcerpt(path, text, draft.lines, draft.text),
              }),
              focused: false,
            }).pipe(
              Command.map((added) => FileExcerptMessage.AddedExcerpt({ added, closes: blank })),
            ),
          )
    },
    CancelledComment: ($) =>
      $.evolve({ draft: null, refused: false })
        .run(ClearSelection.make())
        .emit({ _tag: 'ChangedCommenting', commenting: false }),
    AddedExcerpt: ($, { added, closes }) => {
      if (!added) {
        return $.evolve({ refused: true })
      }

      const settled = $.evolve({ selection: null, draft: null, refused: false, added: !closes })
        .run(ClearSelection.make())
        .emit({ _tag: 'ChangedCommenting', commenting: false })

      return closes ? settled.emit({ _tag: 'Cited' }) : settled
    },
  },
  view: (h, { selection, draft, refused, added }) =>
    h.div
      .class('passage-actions')
      .onMount(
        FollowFileSelection({ thread: h.props.thread }).pipe(
          Mount.map((next) => FileExcerptMessage.ChangedSelection({ selection: next })),
        ),
      )
      .children(
        selection !== null && selectionToolbar(h, selection, refused),
        draft !== null && commentCard(h, draft, refused),
        added &&
          h.p
            .key('added')
            .class('citation-notice file-comment-added')
            .attr('role', 'status')
            .children('Comment added to your message'),
      ),
})
