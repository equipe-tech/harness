import type { ThreadId } from '@harness/contracts/ids'
import { pullRequestTextLimit } from '@harness/contracts/pull-request-detail'
import type { DiffFile, DiffFiles } from '@harness/contracts/pull-request-detail'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import { counted } from '../count-label.ts'
import { diffBlocks, firstRows, rowLimit, splitAfter } from '../diff-lines.ts'
import type { DiffBlock, DiffLine, DiffSide } from '../diff-lines.ts'
import { fileName } from '../file-mentions.ts'
import { LineField } from '../pull-request-page-fields.ts'
import { changeOf, isViewed, sendingChange, shownFile } from '../pull-request-page.ts'
import type { LineRange, PullRequestPage } from '../pull-request-page.ts'

type PickedLine = Pick<LineRange, 'path' | 'side'> & {
  readonly line: number
  readonly extend: boolean
}

export type DiffActions<M> = {
  readonly picked: (path: string) => M
  readonly selected: (id: ThreadId, line: PickedLine) => M
  readonly cleared: M
  readonly edited: (slot: string, text: string) => M
  readonly submitted: (id: ThreadId) => M
  readonly toggledPost: M
  readonly showedMore: M
}

type DiffView<M> = {
  readonly id: ThreadId
  readonly files: DiffFiles
  readonly slot: string
  readonly page: PullRequestPage
  readonly wide: boolean
  readonly live: boolean
  readonly agent: boolean
  readonly github: {
    readonly key: string
    readonly url: string
    readonly viewed: (path: string, viewed: boolean) => M
  } | null
}

type Cells = {
  readonly id: ThreadId
  readonly path: string
  readonly selection: LineRange | null
}

const isSelected = (selection: LineRange | null, side: DiffSide, line: number) =>
  selection !== null && selection.side === side && line >= selection.from && line <= selection.to

const cellState = (
  selection: LineRange | null,
  side: DiffSide,
  line: DiffLine | undefined,
  changed: boolean,
) => ({
  'data-change': line === undefined ? 'Empty' : changed ? side : undefined,
  'data-selected': line && isSelected(selection, side, line.number) ? '' : undefined,
})

const numberCell = <M>(
  h: Html.H<M>,
  actions: DiffActions<M>,
  { id, path, selection }: Cells,
  side: DiffSide,
  line: DiffLine | undefined,
  changed: boolean,
) =>
  h.td
    .class('diff-number')
    .attrs(cellState(selection, side, line, changed))
    .children(
      line !== undefined &&
        h.button
          .attrs({
            type: 'button',
            'aria-label': `Comment on ${side === 'Before' ? 'old' : 'new'} line ${line.number}`,
          })
          .on('click', ({ shift }) =>
            actions.selected(id, { path, side, line: line.number, extend: shift }),
          )
          .children(String(line.number)),
    )

const codeCell = <M>(
  h: Html.H<M>,
  { selection }: Cells,
  side: DiffSide,
  line: DiffLine | undefined,
  changed: boolean,
) =>
  h.td
    .class('diff-code')
    .attrs(cellState(selection, side, line, changed))
    .children(line?.text ?? '')

const gapRow = <M>(h: Html.H<M>, label: string, columns: number) =>
  h.tr.class('diff-gap').children(h.td.attr('colspan', String(columns)).children(label || '⋯'))

const splitRows = <M>(
  h: Html.H<M>,
  actions: DiffActions<M>,
  cells: Cells,
  { before, after, _tag }: Exclude<DiffBlock, { _tag: 'Gap' }>,
) =>
  Array.from({ length: Math.max(before.length, after.length) }, (_, index) => {
    const left = before[index]
    const right = after[index]
    const changed = _tag === 'Change'

    return h.tr.children(
      numberCell(h, actions, cells, 'Before', left, changed),
      codeCell(h, cells, 'Before', left, changed),
      numberCell(h, actions, cells, 'After', right, changed),
      codeCell(h, cells, 'After', right, changed),
    )
  })

const unifiedRows = <M>(
  h: Html.H<M>,
  actions: DiffActions<M>,
  cells: Cells,
  { before, after, _tag }: Exclude<DiffBlock, { _tag: 'Gap' }>,
) => {
  if (_tag === 'Context') {
    return after.map((line) =>
      h.tr.children(
        numberCell(h, actions, cells, 'After', line, false),
        codeCell(h, cells, 'After', line, false),
      ),
    )
  }

  const rows = (side: DiffSide, lines: ReadonlyArray<DiffLine>) =>
    lines.map((line) =>
      h.tr.children(
        numberCell(h, actions, cells, side, line, true),
        codeCell(h, cells, side, line, true),
      ),
    )

  return [...rows('Before', before), ...rows('After', after)]
}

const rowsOf = <M>(
  h: Html.H<M>,
  actions: DiffActions<M>,
  cells: Cells,
  blocks: ReadonlyArray<DiffBlock>,
  wide: boolean,
) =>
  h.tbody.children(
    blocks.flatMap((block) => {
      if (block._tag === 'Gap') {
        return [gapRow(h, block.label, wide ? 4 : 2)]
      }

      return (wide ? splitRows : unifiedRows)(h, actions, cells, block)
    }),
  )

const diffPart = <M>(
  h: Html.H<M>,
  actions: DiffActions<M>,
  id: ThreadId,
  path: string,
  patch: string,
  limit: number,
  wide: boolean,
  selection: LineRange | null,
  part: 'Above' | 'Below',
) => {
  const { shown } = firstRows(diffBlocks(patch), limit)
  const cells = { id, path, selection }

  if (selection === null) {
    return rowsOf(h, actions, cells, shown, wide)
  }

  const [above, below] = splitAfter(shown, selection.side, selection.to)

  return rowsOf(h, actions, cells, part === 'Above' ? above : below, wide)
}

const postToggle = <M>(h: Html.H<M>, view: DiffView<M>, actions: DiffActions<M>) => {
  const { alsoPost } = view.page

  return h.button
    .key('post')
    .class('diff-post')
    .attrs({ type: 'button', role: 'checkbox', 'aria-checked': `${alsoPost}` })
    .disabled(sendingChange(view.page, view.slot))
    .on('click', actions.toggledPost)
    .children(
      h.span.class('task-box').children(alsoPost && icon(h, 'check')),
      'Also post on GitHub',
    )
}

const commentControls = <M>(
  h: Html.H<M>,
  view: DiffView<M>,
  empty: boolean,
  actions: DiffActions<M>,
) => {
  const { page, slot, live, agent, github, id } = view
  const sending = sendingChange(page, slot)

  return h.div.class('page-controls').children(
    h.button
      .class(buttonClass({}))
      .attrs({ type: 'button', 'aria-busy': `${sending}` })
      .disabled(sending || !live || empty)
      .on('click', () => actions.submitted(id))
      .children(agent ? 'Send to agent' : 'Comment on GitHub'),
    h.button
      .class(buttonClass({ variant: 'ghost' }))
      .attr('type', 'button')
      .disabled(sending)
      .on('click', actions.cleared)
      .children('Cancel'),
    agent && github !== null && postToggle(h, view, actions),
  )
}

const lineComment = <M>(
  h: Html.H<M>,
  view: DiffView<M>,
  { path, from, to }: LineRange,
  actions: DiffActions<M>,
) => {
  const { page, slot } = view
  const text = page.texts[slot] ?? ''
  const change = changeOf(page, slot)

  return h.div.class('diff-comment').children(
    h.span
      .class('page-place')
      .children(`${fileName(path)}:${from === to ? from : `${from}-${to}`}`),
    h.textarea
      .ref(LineField)
      .class(inputClass({}))
      .attrs({
        'aria-label': 'Comment on the selected lines',
        rows: '3',
        maxlength: String(pullRequestTextLimit),
        readonly: change?.status === 'Pending' ? '' : undefined,
      })
      .value(text)
      .on('input', ({ value }) => actions.edited(slot, value)),
    change?.status === 'Failed' &&
      h.p.key('failed').class('environment-alert').attr('role', 'alert').children(change.detail),
    commentControls(h, view, text.trim() === '', actions),
  )
}

const patchTable = <M>(
  h: Html.H<M>,
  view: DiffView<M>,
  path: string,
  patch: string,
  actions: DiffActions<M>,
) => {
  const { page, wide, id } = view
  const selection = page.selection?.path === path ? page.selection : null

  const part = (name: 'Above' | 'Below') =>
    h.lazy(diffPart<M>, actions, id, path, patch, page.rows, wide, selection, name)

  return h.table
    .key('diff')
    .class('diff-table')
    .attrs({ 'aria-label': `Changes in ${path}`, 'data-split': wide ? '' : undefined })
    .children(
      h.colgroup
        .key('columns')
        .children(h.col.class('diff-gutter'), h.col, wide && [h.col.class('diff-gutter'), h.col]),
      part('Above'),
      selection !== null &&
        h.tbody
          .key('comment')
          .children(
            h.tr.children(
              h.td
                .attr('colspan', wide ? '4' : '2')
                .children(lineComment(h, view, selection, actions)),
            ),
          ),
      selection !== null && part('Below'),
    )
}

const diffTable = <M>(
  h: Html.H<M>,
  view: DiffView<M>,
  { path, patch }: DiffFile,
  actions: DiffActions<M>,
) => {
  if (patch === null || patch === '') {
    return h.p
      .class('environment-note diff-note')
      .children(patch === null ? 'This file is too large or binary.' : 'No text changes')
  }

  const { omitted } = firstRows(diffBlocks(patch), view.page.rows)

  return [
    patchTable(h, view, path, patch, actions),
    omitted > 0 &&
      h.button
        .key('more')
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attr('type', 'button')
        .on('click', actions.showedMore)
        .children(`Show ${counted(Math.min(omitted, rowLimit), 'more line')}`),
  ]
}

const viewedToggle = <M>(h: Html.H<M>, { github, page, live }: DiffView<M>, file: DiffFile) => {
  if (github === null) {
    return undefined
  }

  const viewed = isViewed(page, github.key, file)

  return h.button
    .class(`diff-viewed ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
    .attrs({ type: 'button', 'aria-pressed': `${viewed}` })
    .disabled(!live)
    .on('click', github.viewed(file.path, !viewed))
    .children(icon(h, viewed ? 'circleCheck' : 'circle'), 'Viewed')
}

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

const fileButton = <M>(
  h: Html.H<M>,
  { page, github }: DiffView<M>,
  file: DiffFile,
  current: boolean,
  actions: DiffActions<M>,
) => {
  const { path, additions, deletions, state, previousPath } = file

  return h.button
    .class('diff-file')
    .attrs({
      type: 'button',
      'aria-current': current ? 'true' : undefined,
      title: previousPath === undefined ? path : `${previousPath} → ${path}`,
      'data-viewed': github !== null && isViewed(page, github.key, file) ? '' : undefined,
    })
    .on('click', actions.picked(path))
    .children(
      icon(h, 'fileCode'),
      h.span
        .class('diff-file-text')
        .children(
          h.span.class('truncate').children(fileName(path)),
          h.span.class('diff-folder truncate').children(folderOf(path)),
        ),
      state !== 'Modified' && h.span.class('diff-state').children(state),
      additions > 0 && h.span.class('diff-added').children(`+${additions}`),
      deletions > 0 && h.span.class('diff-removed').children(`−${deletions}`),
    )
}

const omittedFiles = <M>(h: Html.H<M>, { files, github }: DiffView<M>) => {
  const omitted = files.total - files.files.length
  const text = `and ${counted(omitted, 'more file')}`

  return (
    omitted > 0 &&
    h.p
      .key('omitted')
      .class('environment-note diff-note')
      .children(
        github === null
          ? text
          : h.a
              .attrs({ target: '_blank', rel: 'noreferrer', href: `${github.url}/files` })
              .children(`${text} on GitHub`),
      )
  )
}

const wideDiff = <M>(h: Html.H<M>, view: DiffView<M>, shown: DiffFile, actions: DiffActions<M>) =>
  h.div.class('diff-page diff-wide').children(
    h.nav
      .class('diff-files')
      .attr('aria-label', 'Changed files')
      .children(
        h.ul.children(
          view.files.files.map((file) =>
            h.li.key(file.path).children(fileButton(h, view, file, file === shown, actions)),
          ),
        ),
        omittedFiles(h, view),
      ),
    h.section
      .key(shown.path)
      .class('diff-content')
      .attr('aria-label', shown.path)
      .children(
        h.header
          .class('diff-heading')
          .children(
            h.span.class('page-place truncate').attr('title', shown.path).children(shown.path),
            viewedToggle(h, view, shown),
          ),
        h.div.class('diff-scroll').children(diffTable(h, view, shown, actions)),
      ),
  )

const narrowDiff = <M>(h: Html.H<M>, view: DiffView<M>, shown: DiffFile, actions: DiffActions<M>) =>
  h.div.class('diff-page').children(
    h.ul
      .class('diff-stack')
      .attr('aria-label', 'Changed files')
      .children(
        view.files.files.map((file) =>
          h.li
            .key(file.path)
            .children(
              h.div
                .class('diff-heading')
                .children(
                  fileButton(h, view, file, file === shown, actions),
                  viewedToggle(h, view, file),
                ),
              file === shown &&
                h.div.class('diff-scroll').children(diffTable(h, view, file, actions)),
            ),
        ),
      ),
    omittedFiles(h, view),
  )

export const diffView = <M>(h: Html.H<M>, view: DiffView<M>, actions: DiffActions<M>) => {
  const shown = shownFile(view.files.files, view.page.file)

  if (shown === undefined) {
    return h.p.class('environment-note page-missing').children('No changes')
  }

  return (view.wide ? wideDiff : narrowDiff)(h, view, shown, actions)
}
