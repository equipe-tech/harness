import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { updateProgress, updateStatus } from '../../desktop-update-status.ts'
import type { UpdateAction } from '../../desktop-update-status.ts'
import type { DesktopUpdate } from '../../desktop-updates.ts'
import { releaseNotes, UpdateProgress } from './ReleaseNotes.ts'

const progressBar = <M>(h: Html.H<M>, percent: number) =>
  h.div
    .class('update-progress')
    .attrs({
      role: 'progressbar',
      'aria-label': 'Download progress',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': `${percent}`,
    })
    .children(
      h.div
        .class('update-progress-fill')
        .onMount(UpdateProgress({ variables: { '--update-progress': `${percent}%` } })),
    )

export const updateDownload = <M>(h: Html.H<M>, percent: number) => [
  progressBar(h, percent),
  h.span.class('settings-row-detail update-percent').children(`${percent}%`),
]

export const updateButton = <M>(
  h: Html.H<M>,
  { label, action }: NonNullable<ReturnType<typeof updateStatus>['button']>,
  requested: (action: UpdateAction) => M,
) => {
  const button = h.button.class(
    buttonClass({ variant: action?._tag === 'Install' ? 'primary' : 'secondary', size: 'xs' }),
  )

  return (
    action === null
      ? button.attrs({ type: 'button', 'aria-busy': 'true' }).disabled(true)
      : button.attr('type', 'button').on('click', requested(action))
  ).children(label)
}

const overview = <M>(
  h: Html.H<M>,
  update: DesktopUpdate,
  requested: (action: UpdateAction) => M,
) => {
  const { line, button } = updateStatus(update)
  const percent = updateProgress(update.state)

  return h.section
    .class('settings-rows')
    .children(
      h.div
        .class('settings-row')
        .children(
          h.div
            .class('settings-row-text')
            .children(
              h.span
                .class('settings-row-title settings-strong')
                .children(`Harness ${update.state.currentVersion}`),
              h.span
                .class('settings-row-detail')
                .attrs({ role: 'status', 'aria-live': 'polite' })
                .children(line),
            ),
          button !== null && updateButton(h, button, requested),
        ),
      percent !== null &&
        h.div.class('settings-row update-download').children(updateDownload(h, percent)),
    )
}

const notApplied = <M>(h: Html.H<M>, update: DesktopUpdate) =>
  update.state.notApplied !== null &&
  h.div
    .class('settings-notice')
    .attr('role', 'alert')
    .children(
      icon(h, 'alert'),
      h.div
        .class('settings-row-text')
        .children(
          h.span
            .class('settings-row-title settings-strong')
            .children(`Harness ${update.state.notApplied} did not install`),
          h.span
            .class('settings-row-detail')
            .children(`Harness is still on ${update.state.currentVersion}.`),
        ),
    )

const offered = <M>(h: Html.H<M>, update: DesktopUpdate) => {
  const { version, status } = update.state

  return (
    version !== null &&
    status !== 'Current' &&
    h.section
      .class('settings-section')
      .children(
        h.h2.class('settings-section-title').children(`What's new in Harness ${version}`),
        releaseNotes(h, update.state),
      )
  )
}

export const updatesPage = <M>(
  h: Html.H<M>,
  update: DesktopUpdate | null,
  requested: (action: UpdateAction) => M,
) =>
  h.div
    .class('settings-page')
    .children(
      h.h1.class('settings-title').children('Updates'),
      update === null
        ? h.p.class('settings-status').children('Updates are managed by the Harness desktop app.')
        : [notApplied(h, update), overview(h, update, requested), offered(h, update)],
    )
