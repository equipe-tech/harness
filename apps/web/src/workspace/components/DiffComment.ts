import type { ThreadId } from '@harness/contracts/ids'
import { pullRequestTextLimit } from '@harness/contracts/pull-request-detail'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import { fileName } from '../file-mentions.ts'
import { LineField } from '../pull-request-page-fields.ts'
import { changeOf, sendingChange } from '../pull-request-page.ts'
import type { LineRange, PullRequestPage } from '../pull-request-page.ts'

type PickedLine = Pick<LineRange, 'path' | 'side'> & {
  readonly line: number
  readonly extend: boolean
}

export type DiffLineActions<M> = {
  readonly selected: (id: ThreadId, line: PickedLine) => M
  readonly cleared: M
  readonly edited: (slot: string, text: string) => M
  readonly submitted: (id: ThreadId) => M
  readonly toggledPost: M
  readonly showedMore: (path: string) => M
}

export type DiffScope = {
  readonly id: ThreadId
  readonly slot: string
  readonly page: PullRequestPage
  readonly split: boolean
  readonly live: boolean
  readonly refreshing: boolean
  readonly staleSelection: boolean
  readonly agent: boolean
  readonly posts: boolean
}

const postToggle = <M>(h: Html.H<M>, view: DiffScope, actions: DiffLineActions<M>) => {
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
  view: DiffScope,
  empty: boolean,
  actions: DiffLineActions<M>,
) => {
  const { page, slot, live, agent, posts, id } = view
  const sending = sendingChange(page, slot)

  return h.div.class('page-controls').children(
    h.button
      .class(buttonClass({}))
      .attrs({ type: 'button', 'aria-busy': `${sending}` })
      .disabled(sending || !live || empty || view.refreshing || view.staleSelection)
      .on('click', () => actions.submitted(id))
      .children(agent ? 'Send to agent' : 'Comment on GitHub'),
    h.button
      .class(buttonClass({ variant: 'ghost' }))
      .attr('type', 'button')
      .disabled(sending)
      .on('click', actions.cleared)
      .children('Cancel'),
    agent && posts && postToggle(h, view, actions),
  )
}

export const lineComment = <M>(
  h: Html.H<M>,
  view: DiffScope,
  { path, from, to }: LineRange,
  actions: DiffLineActions<M>,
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
    view.staleSelection &&
      h.p
        .key('stale')
        .class('environment-alert')
        .attr('role', 'status')
        .children('Changes updated. Select the lines again.'),
    change?.status === 'Failed' &&
      h.p.key('failed').class('environment-alert').attr('role', 'alert').children(change.detail),
    commentControls(h, view, text.trim() === '', actions),
  )
}
