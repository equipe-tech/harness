import type {
  CleanStorage,
  StorageEntry,
  StorageEvent,
  StorageReport,
} from '@harness/contracts/workspace-repair'
import type { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'

type Cleanup<M> = {
  readonly disabled: boolean
  readonly review: CleanStorage | null
  readonly cleaning: string | null
  readonly error: { readonly path: string | null; readonly message: string } | null
  readonly requested: (target: CleanStorage) => M
  readonly cancelled: M
  readonly confirmed: (target: CleanStorage) => M
}

const eventTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

const diskSize = (bytes: number | null) => {
  if (bytes === null) {
    return 'Size unknown'
  }

  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let size = bytes
  let unit = 0

  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024

    unit += 1
  }

  return `${Number(size.toFixed(1))} ${units[unit]}`
}

const projectSize = (entries: ReadonlyArray<StorageEntry>) => {
  const known = entries.flatMap(({ bytes }) => (bytes === null ? [] : [bytes]))

  if (known.length === 0) {
    return diskSize(null)
  }

  const total = diskSize(known.reduce((sum, bytes) => sum + bytes, 0))

  return known.length === entries.length ? total : `${total} measured`
}

export const canClean = (entry: StorageEntry) => entry.state === 'Archived' && entry.eligible

export const sameTarget = (left: CleanStorage, right: CleanStorage) =>
  left.path === right.path && left.revision === right.revision

const cleanupPreview = <M>(h: Html.H<M>, target: CleanStorage, actions: Cleanup<M>) =>
  h.div
    .class('storage-preview')
    .attr('role', 'group')
    .attr('aria-label', `Review cleanup of ${target.path}`)
    .children(
      h.p.class('settings-row-title settings-strong').children('Remove this archived worktree?'),
      h.p
        .class('settings-row-detail')
        .children('This removes the directory and its ignored files. Thread history is kept.'),
      h.p.class('settings-row-detail settings-mono').children('Revision: ', target.revision),
      h.div.class('settings-row-control').children(
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attr('type', 'button')
          .on('click', actions.cancelled)
          .children('Cancel'),
        h.button
          .class(buttonClass({ variant: 'destructive', size: 'xs' }))
          .attr('type', 'button')
          .disabled(actions.disabled)
          .on('click', actions.confirmed(target))
          .children('Remove worktree'),
      ),
    )

const identity = <M>(h: Html.H<M>, entry: StorageEntry, error: Cleanup<M>['error']) =>
  h.div
    .class('settings-row-text')
    .children(
      h.span.class('settings-row-title settings-strong').children(entry.branch ?? entry.path),
      entry.branch && h.span.class('settings-row-detail settings-mono').children(entry.path),
      entry.snapshot && h.span.class('settings-row-detail').children('Snapshot: ', entry.snapshot),
      entry.state === 'Archived' &&
        !entry.eligible &&
        h.span.class('settings-row-detail').children('Not eligible for cleanup'),
      error?.path === entry.path &&
        h.span.class('settings-row-error').attr('role', 'alert').children(error.message),
    )

const worktree = <M>(h: Html.H<M>, entry: StorageEntry, actions: Cleanup<M>) => {
  const { path, revision, state, bytes } = entry
  const target = { path, revision }
  const reviewing = actions.review !== null && sameTarget(actions.review, target)
  const eligible = canClean(entry)

  return h.li
    .key(path)
    .class('settings-row storage-worktree')
    .children(
      identity(h, entry, actions.error),
      h.div.class('settings-row-control').children(
        h.span.class(badgeClass({ size: 'sm' })).children(state),
        h.span.class('settings-row-title').children(diskSize(bytes)),
        eligible &&
          !reviewing &&
          h.button
            .class(buttonClass({ variant: 'secondary', size: 'xs' }))
            .attrs({ type: 'button', 'aria-label': `Clean up ${path}` })
            .disabled(actions.disabled || actions.review !== null)
            .on('click', actions.requested(target))
            .children(actions.cleaning === path ? 'Cleaning…' : 'Clean up'),
      ),
      eligible && reviewing && cleanupPreview(h, target, actions),
    )
}

const history = <M>(h: Html.H<M>, events: ReadonlyArray<StorageEvent>) =>
  h.section
    .class('settings-section')
    .attr('aria-labelledby', 'storage-history')
    .children(
      h.h2.class('settings-section-title').attr('id', 'storage-history').children('Event history'),
      h.ul.class('settings-rows').children(
        events.length === 0 &&
          h.li.class('settings-row settings-row-empty').children('No storage events yet.'),
        events
          .toSorted((a, b) => b.at - a.at)
          .map(({ action, at, path, detail }) =>
            h.li
              .class('settings-row')
              .children(
                h.div
                  .class('settings-row-text')
                  .children(
                    h.div
                      .class('settings-section-header')
                      .children(
                        h.span
                          .class(
                            action === 'Failed'
                              ? 'settings-row-error'
                              : 'settings-row-title settings-strong',
                          )
                          .children(action),
                        h.span.class('settings-row-detail').children(eventTime.format(at)),
                      ),
                    h.span.class('settings-row-detail settings-mono').children(path),
                    detail && h.span.class('settings-row-detail').children(detail),
                  ),
              ),
          ),
      ),
    )

export const storageUsage = <M>(h: Html.H<M>, report: StorageReport, actions: Cleanup<M>) => [
  h.section
    .class('settings-section')
    .attr('aria-labelledby', 'storage-projects')
    .children(
      h.div.class('settings-section-header').children(
        h.h2
          .class('settings-section-title')
          .attr('id', 'storage-projects')
          .children('Worktrees by project'),
        h.span
          .class('settings-row-detail')
          .attr('title', report.freeBytes === null ? undefined : `${report.freeBytes} bytes free`)
          .children(
            report.freeBytes === null ? 'Free space unknown' : `${diskSize(report.freeBytes)} free`,
          ),
      ),
      report.entries.length === 0 &&
        h.p.class('settings-row-detail').children('No worktrees to report.'),
      Array.from(
        Map.groupBy(report.entries, (entry) => entry.project),
        ([project, entries]) =>
          h.div
            .key(project)
            .class('settings-rows')
            .children(
              h.h3
                .class('settings-row storage-project')
                .children(
                  h.span.class('settings-row-title settings-strong').children(project),
                  h.span.class('settings-row-title storage-total').children(projectSize(entries)),
                ),
              h.ul.children(entries.map((entry) => worktree(h, entry, actions))),
            ),
      ),
    ),
  history(h, report.events),
]
