import type { CheckoutChanges, ThreadEnvironment } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { counted } from '../count-label.ts'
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

const checkoutName = (environment: ThreadEnvironment | null) => {
  if (environment === null) {
    return '…'
  }

  return environment.worktree ? 'Worktree' : 'Main checkout'
}

export const locationSection = <M>(h: Html.H<M>, { project, branch, environment }: Location) => {
  const shown = environment === null ? (branch ?? null) : environment.branch

  return h.section
    .class('environment-section')
    .attr('aria-label', 'Location')
    .children(
      h.div
        .class('environment-row')
        .attr('title', environment?.cwd)
        .children(
          icon(h, 'folder'),
          h.span.class('environment-project truncate').children(project),
          h.span.class('environment-aside').children(checkoutName(environment)),
        ),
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
    return h.div
      .class('environment-row environment-clean')
      .children(icon(h, 'check'), h.span.children('No uncommitted changes'))
  }

  const shown = changes.files.slice(0, fileLimit)
  const omitted = changes.total - shown.length

  return h.details
    .class('environment-disclosure')
    .children(
      h.summary.children(
        icon(h, 'chevronRight'),
        h.span.children(counted(changes.total, 'uncommitted file')),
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

const syncNotes = <M>(h: Html.H<M>, { published, ahead, behind }: CheckoutChanges) => {
  const notes = [
    !published && 'Not published',
    ahead > 0 && `${counted(ahead, 'commit')} to push`,
    behind > 0 && `${counted(behind, 'commit')} behind`,
  ].filter((note) => note !== false)

  return (
    notes.length > 0 &&
    h.div
      .key('sync')
      .class('environment-row environment-sync')
      .children(
        icon(h, 'commit'),
        notes.map((note) => h.span.key(note).children(note)),
      )
  )
}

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
      changes === null
        ? h.p.class('environment-note').children('Checking changes…')
        : [changedFiles(h, changes), syncNotes(h, changes)],
    )
}
