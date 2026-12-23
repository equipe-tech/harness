import type { DiffFile, DiffFiles } from '@harness/contracts/pull-request-detail'
import { Effect, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { counted } from '../count-label.ts'
import { eagerFiles, fittingFiles, lineCount, openFiles } from '../diff-files.ts'
import { fileName } from '../file-mentions.ts'
import { DiffReveal, isViewed, rowsOf } from '../pull-request-page.ts'
import { DiffBodyWindow } from './DiffBodyWindow.ts'
import type { DiffLineActions, DiffScope } from './DiffComment.ts'
import { diffFileTree, fileState, openConversations } from './DiffFileTree.ts'
import type { DiffTreeActions } from './DiffFileTree.ts'
import { diffTable } from './DiffTable.ts'

export type DiffActions<M> = DiffLineActions<M> &
  DiffTreeActions<M> & {
    readonly folded: (paths: ReadonlyArray<string>, open: boolean) => M
    readonly toggledTree: (open: boolean) => M
    readonly pickedLayout: (split: boolean) => M
  }

type DiffView<M> = Omit<DiffScope, 'posts'> & {
  readonly files: DiffFiles
  readonly wide: boolean
  readonly conversations: ReadonlyMap<string, number>
  readonly github: {
    readonly key: string
    readonly url: string
    readonly viewed: (path: string, viewed: boolean) => M
  } | null
}

const revealed = (node: HTMLElement, { block }: typeof DiffReveal.Type) =>
  Effect.sync(() => {
    node.scrollIntoView({ block })
  })

const RevealDiffFile = Mount.make(
  'RevealDiffFile',
  { args: DiffReveal.fields },
  (node: HTMLElement, reveal, changes) =>
    Effect.andThen(
      revealed(node, reveal),
      Stream.runForEach(changes, (next) => revealed(node, next)),
    ).pipe(Effect.as(Component.noop)),
)

const viewedFile = <M>({ github, page }: DiffView<M>, file: DiffFile) =>
  github !== null && isViewed(page, github.key, file)

const viewedToggle = <M>(h: Html.H<M>, view: DiffView<M>, file: DiffFile) => {
  const { github, live } = view

  if (github === null) {
    return undefined
  }

  const viewed = viewedFile(view, file)

  return h.button
    .class(`diff-viewed ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
    .attrs({
      type: 'button',
      'aria-pressed': `${viewed}`,
      'aria-label': `Viewed ${fileName(file.path)}`,
    })
    .disabled(!live)
    .on('click', github.viewed(file.path, !viewed))
    .children(
      h.span.class('task-box').children(viewed && icon(h, 'check')),
      h.span.class('diff-viewed-label').children('Viewed'),
    )
}

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

const fileHeading = <M>(
  h: Html.H<M>,
  view: DiffView<M>,
  file: DiffFile,
  open: boolean,
  actions: DiffActions<M>,
) => {
  const { path, additions, deletions, state, previousPath } = file

  return h.header.class('diff-heading').children(
    h.button
      .class('diff-fold')
      .attrs({
        type: 'button',
        'aria-expanded': `${open}`,
        title: previousPath === undefined ? path : `${previousPath} → ${path}`,
      })
      .on('click', actions.folded([path], !open))
      .children(
        icon(h, 'chevronRight'),
        h.span
          .class('diff-path')
          .children(
            previousPath !== undefined &&
              fileName(previousPath) !== fileName(path) && [
                h.span.class('diff-previous').children(fileName(previousPath)),
                h.span.class('diff-previous').children('→'),
              ],
            h.span.class('diff-name').children(fileName(path)),
            h.span.class('diff-folder truncate').children(folderOf(path)),
          ),
        openConversations(h, view.conversations.get(path)),
        state !== 'Modified' && fileState(h, state),
        additions > 0 && h.span.class('diff-added').children(`+${additions}`),
        deletions > 0 && h.span.class('diff-removed').children(`−${deletions}`),
      ),
    viewedToggle(h, view, file),
  )
}

const rowSize = 20

const fileBody = <M>(
  h: Html.H<M>,
  view: DiffView<M>,
  file: DiffFile,
  eager: boolean,
  actions: DiffActions<M>,
) => {
  const { page, github } = view
  const { path } = file

  return DiffBodyWindow(h, {
    key: `diff-body:${path}`,
    props: {
      size: rowSize * Math.min(lineCount(file), rowsOf(page, path)),
      eager: eager || page.file === path,
      retained: page.selection?.path === path,
    },
    view: ({ body, resting }) =>
      body(h.div.class('diff-body')).children(
        !resting && diffTable(h, { ...view, posts: github !== null }, file, actions),
      ),
  })
}

const fileSection = <M>(
  h: Html.H<M>,
  view: DiffView<M>,
  file: DiffFile,
  open: boolean,
  eager: boolean,
  actions: DiffActions<M>,
) => {
  const { path } = file
  const { file: current, reveal } = view.page

  const section = h.li
    .key(path)
    .class('diff-section')
    .attr('data-viewed', viewedFile(view, file) ? '' : undefined)

  return (current === path ? section.onMount(RevealDiffFile(reveal)) : section).children(
    fileHeading(h, view, file, open, actions),
    open && fileBody(h, view, file, eager, actions),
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

const tool = <M>(
  h: Html.H<M>,
  name: IconName,
  label: string,
  pressed: boolean | undefined,
  message: M,
) =>
  h.button
    .key(name)
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({
      type: 'button',
      'aria-label': label,
      title: label,
      'aria-pressed': pressed === undefined ? undefined : `${pressed}`,
    })
    .on('click', message)
    .children(icon(h, name))

const progress = <M>(h: Html.H<M>, view: DiffView<M>) => {
  const { files, total } = view.files
  const viewed = files.filter((file) => viewedFile(view, file)).length
  const scope = files.length < total ? `${files.length} loaded files` : `${total}`

  return h.p
    .class('diff-progress')
    .children(
      h.span.children(counted(total, 'file')),
      view.github !== null &&
        h.span.class('diff-progress-viewed').children(`${viewed} of ${scope} viewed`),
    )
}

const toolbar = <M>(
  h: Html.H<M>,
  view: DiffView<M>,
  open: ReadonlySet<string>,
  tree: boolean,
  actions: DiffActions<M>,
) => {
  const { files } = view.files

  return h.div
    .key('tools')
    .class('diff-tools')
    .attrs({ role: 'group', 'aria-label': 'Changes view' })
    .children(
      tool(h, 'fileTree', 'File tree', tree, actions.toggledTree(!tree)),
      progress(h, view),
      view.wide &&
        tool(h, 'columns', 'Side by side', view.split, actions.pickedLayout(!view.split)),
      tool(
        h,
        open.size > 0 ? 'foldAll' : 'unfoldAll',
        open.size > 0 ? 'Collapse files' : 'Expand files',
        undefined,
        open.size > 0
          ? actions.folded([...open], false)
          : actions.folded(fittingFiles(files), true),
      ),
    )
}

export const diffView = <M>(h: Html.H<M>, view: DiffView<M>, actions: DiffActions<M>) => {
  const { page, wide, github, conversations } = view
  const { files } = view.files

  if (files.length === 0) {
    return h.p.class('environment-note page-missing').children('No changes')
  }

  const open = openFiles(files, page, github?.key)
  const eager = eagerFiles(files, open)
  const tree = page.tree ?? wide

  return h.div
    .class('diff-page')
    .attr('data-wide', wide ? '' : undefined)
    .children(
      toolbar(h, view, open, tree, actions),
      h.div.class('diff-panes').children(
        tree &&
          diffFileTree(
            h,
            files,
            {
              folders: page.folders,
              current: page.file,
              viewed: (file) => viewedFile(view, file),
              conversations,
            },
            actions,
          ),
        h.div
          .key('files')
          .class('diff-scroll')
          .children(
            h.ul
              .class('diff-stack')
              .attr('aria-label', 'Diffs')
              .children(
                files.map((file) =>
                  fileSection(h, view, file, open.has(file.path), eager.has(file.path), actions),
                ),
              ),
            omittedFiles(h, view),
          ),
      ),
    )
}
