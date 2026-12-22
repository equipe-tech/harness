import type { CheckoutChanges, ThreadEnvironment } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { CopyButton } from './CopyButton.ts'

type Location = {
  readonly project: string
  readonly branch: string | undefined
  readonly environment: ThreadEnvironment | null
}

const fileLimit = 200

const fileStates: Record<
  CheckoutChanges['files'][number]['state'],
  { readonly letter: string; readonly label: string }
> = {
  Added: { letter: 'A', label: 'Added' },
  Modified: { letter: 'M', label: 'Modified' },
  Deleted: { letter: 'D', label: 'Deleted' },
  Renamed: { letter: 'R', label: 'Renamed' },
  Untracked: { letter: 'U', label: 'Untracked' },
  Conflicted: { letter: '!', label: 'Conflicted' },
}

const counted = (count: number, one: string) => `${count} ${count === 1 ? one : `${one}s`}`

const row = <M>(h: Html.H<M>, name: IconName, text: string, title?: string) =>
  h.div
    .class('environment-row')
    .children(icon(h, name), h.span.class('truncate').attr('title', title).children(text))

const checkoutRow = <M>(h: Html.H<M>, environment: ThreadEnvironment | null) => {
  if (environment === null) {
    return row(h, 'worktree', '…')
  }

  return environment.worktree ? row(h, 'worktree', 'Worktree') : row(h, 'screen', 'Main checkout')
}

export const locationSection = <M>(h: Html.H<M>, { project, branch, environment }: Location) => {
  const shown = environment === null ? (branch ?? null) : environment.branch

  return h.section
    .class('environment-section')
    .attr('aria-label', 'Location')
    .children(
      row(h, 'folder', project, environment?.cwd),
      checkoutRow(h, environment),
      h.div.class('environment-row').children(
        icon(h, 'branch'),
        h.span
          .class('truncate')
          .attr('title', shown ?? undefined)
          .children(shown ?? 'No branch'),
        shown !== null &&
          CopyButton(h, {
            key: `branch-${shown}`,
            props: { text: shown, label: 'Copy branch name' },
          }),
      ),
    )
}

const changedFiles = <M>(h: Html.H<M>, changes: CheckoutChanges) => {
  if (changes.total === 0) {
    return h.p.class('environment-note').children('No uncommitted changes')
  }

  const shown = changes.files.slice(0, fileLimit)
  const omitted = changes.total - shown.length

  return h.details
    .class('environment-disclosure')
    .children(
      h.summary.children(
        icon(h, 'chevronRight'),
        h.span.children(counted(changes.total, 'file')),
        h.span.class('diff-added').children(`+${changes.additions}`),
        h.span.class('diff-removed').children(`-${changes.deletions}`),
      ),
      h.ul
        .class('changed-files')
        .children(
          shown.map(({ path, state }) =>
            h.li
              .key(path)
              .children(
                h.span
                  .class('changed-state')
                  .attrs({ 'data-change': state, 'aria-hidden': 'true' })
                  .children(fileStates[state].letter),
                h.span.class('visually-hidden').children(`${fileStates[state].label}: `),
                h.span.class('truncate').attr('title', path).children(path),
              ),
          ),
        ),
      omitted > 0 && h.p.class('environment-note').children(`and ${omitted} more`),
    )
}

const syncNotes = <M>(h: Html.H<M>, { published, ahead, behind }: CheckoutChanges) =>
  [
    !published && 'Not published',
    ahead > 0 && `${counted(ahead, 'commit')} to push`,
    behind > 0 && `${counted(behind, 'commit')} behind`,
  ].map((note) => note !== false && h.p.key(note).class('environment-note').children(note))

export const changesSection = <M>(h: Html.H<M>, environment: ThreadEnvironment | null) => {
  const changes = environment?.changes ?? null

  const loading =
    environment === null ||
    (changes === null && !environment.checked && environment.branch !== null)

  if (changes === null && !loading) {
    return undefined
  }

  return h.section
    .class('environment-section')
    .attr('aria-label', 'Changes')
    .children(
      h.h2.children('Changes'),
      changes === null
        ? h.p.class('environment-note').children('Checking changes…')
        : [changedFiles(h, changes), ...syncNotes(h, changes)],
    )
}
