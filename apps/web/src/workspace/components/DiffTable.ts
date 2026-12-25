import type { ThreadId } from '@harness/contracts/ids'
import type { DiffFile } from '@harness/contracts/pull-request-detail'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import type { ColoredCode } from '../code-colors.ts'
import { counted } from '../count-label.ts'
import { rowLimit, splitAfter } from '../diff-lines.ts'
import type { DiffBlock, DiffLine, DiffSide } from '../diff-lines.ts'
import { diffRows } from '../diff-rows.ts'
import type { CodePiece, DiffCode } from '../diff-rows.ts'
import { rowsOf } from '../pull-request-page.ts'
import type { LineRange } from '../pull-request-page.ts'
import { lineComment } from './DiffComment.ts'
import type { DiffLineActions, DiffScope } from './DiffComment.ts'
import { HighlightedDiff } from './HighlightedDiff.ts'

type Cells = {
  readonly id: ThreadId
  readonly path: string
  readonly selection: LineRange | null
  readonly code: DiffCode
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
  actions: DiffLineActions<M>,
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

const codePiece =
  <M>(h: Html.H<M>) =>
  ({ text, syntax, changed }: CodePiece) => {
    if (changed) {
      return h.mark.class(['diff-word', syntax].filter(Boolean).join(' ')).children(text)
    }

    return syntax === undefined ? text : h.span.class(syntax).children(text)
  }

const codeCell = <M>(
  h: Html.H<M>,
  { selection, code }: Cells,
  side: DiffSide,
  line: DiffLine | undefined,
  changed: boolean,
) =>
  h.td
    .class('diff-code')
    .attrs(cellState(selection, side, line, changed))
    .children(line !== undefined && (code[side].get(line.number) ?? []).map(codePiece(h)))

const gapRow = <M>(
  h: Html.H<M>,
  { label, skipped }: Extract<DiffBlock, { _tag: 'Gap' }>,
  columns: number,
) =>
  h.tr
    .class('diff-gap')
    .children(
      h.td
        .attr('colspan', String(columns))
        .children(
          h.div.children(
            h.span
              .class('diff-skipped')
              .children(skipped > 0 ? counted(skipped, 'unmodified line') : '⋯'),
            label !== '' &&
              h.span.class('diff-context truncate').attr('title', label).children(label),
          ),
        ),
    )

const splitRows = <M>(
  h: Html.H<M>,
  actions: DiffLineActions<M>,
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

const contextSelection = (
  selection: LineRange | null,
  before: DiffLine | undefined,
  after: DiffLine,
): LineRange | null =>
  selection !== null && before !== undefined && isSelected(selection, 'Before', before.number)
    ? { ...selection, side: 'After', from: after.number, to: after.number }
    : selection

const unifiedRows = <M>(
  h: Html.H<M>,
  actions: DiffLineActions<M>,
  cells: Cells,
  { before, after, _tag }: Exclude<DiffBlock, { _tag: 'Gap' }>,
) => {
  if (_tag === 'Context') {
    return after.map((line, index) => {
      const shown = {
        ...cells,
        selection: contextSelection(cells.selection, before[index], line),
      }

      return h.tr.children(
        numberCell(h, actions, shown, 'After', line, false),
        codeCell(h, shown, 'After', line, false),
      )
    })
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

const tableRows = <M>(
  h: Html.H<M>,
  actions: DiffLineActions<M>,
  cells: Cells,
  blocks: ReadonlyArray<DiffBlock>,
  split: boolean,
) =>
  h.tbody.children(
    blocks.flatMap((block) => {
      if (block._tag === 'Gap') {
        return [gapRow(h, block, split ? 4 : 2)]
      }

      return (split ? splitRows : unifiedRows)(h, actions, cells, block)
    }),
  )

const diffPart = <M>(
  h: Html.H<M>,
  actions: DiffLineActions<M>,
  id: ThreadId,
  file: DiffFile,
  limit: number,
  split: boolean,
  selection: LineRange | null,
  colored: ReadonlyArray<ColoredCode>,
  part: 'Above' | 'Below',
) => {
  const { blocks, code } = diffRows(file, limit, split)
  const cells = { id, path: file.path, selection, code: code(colored) }

  if (selection === null) {
    return tableRows(h, actions, cells, blocks, split)
  }

  const [above, below] = splitAfter(blocks, selection.side, selection.to)

  return tableRows(h, actions, cells, part === 'Above' ? above : below, split)
}

const patchTable = <M>(
  h: Html.H<M>,
  view: DiffScope,
  file: DiffFile,
  limit: number,
  actions: DiffLineActions<M>,
) => {
  const { page, split, id } = view
  const { path } = file
  const selection = page.selection?.path === path ? page.selection : null

  const { language, sources } = diffRows(file, limit, split)

  return HighlightedDiff(h, {
    key: 'diff',
    props: { language, sources },
    view: ({ table, colored }) => {
      const part = (name: 'Above' | 'Below') =>
        h.lazy(diffPart<M>, actions, id, file, limit, split, selection, colored, name)

      return table(h.table.class('diff-table'))
        .attrs({ 'aria-label': `Changes in ${path}`, 'data-split': split ? '' : undefined })
        .children(
          h.colgroup
            .key('columns')
            .children(
              h.col.class('diff-gutter'),
              h.col,
              split && [h.col.class('diff-gutter'), h.col],
            ),
          part('Above'),
          selection !== null &&
            h.tbody
              .key('comment')
              .children(
                h.tr.children(
                  h.td
                    .attr('colspan', split ? '4' : '2')
                    .children(lineComment(h, view, selection, actions)),
                ),
              ),
          selection !== null && part('Below'),
        )
    },
  })
}

export const diffTable = <M>(
  h: Html.H<M>,
  view: DiffScope,
  file: DiffFile,
  actions: DiffLineActions<M>,
) => {
  const { path, patch } = file

  if (patch === null || patch === '') {
    return h.p
      .class('environment-note diff-note')
      .children(patch === null ? 'This file is too large or binary.' : 'No text changes')
  }

  const limit = rowsOf(view.page, path)
  const { omitted } = diffRows(file, limit, view.split)

  return [
    patchTable(h, view, file, limit, actions),
    omitted > 0 &&
      h.button
        .key('more')
        .class(`diff-more ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
        .attr('type', 'button')
        .on('click', actions.showedMore(path))
        .children(`Show ${counted(Math.min(omitted, rowLimit), 'more line')}`),
  ]
}
