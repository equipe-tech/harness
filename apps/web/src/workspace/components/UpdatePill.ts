import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { withoutHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import {
  UpdateAction,
  updatePill,
  updateProgress,
  updateStatus,
} from '../../desktop-update-status.ts'
import { DesktopUpdate } from '../../desktop-updates.ts'
import { releaseNotes } from '../../settings/components/ReleaseNotes.ts'
import { updateButton, updateDownload } from '../../settings/components/UpdatesPage.ts'
import { usageRing } from './UsageMeter.ts'

const UpdatePillMessage = UiSchema.TaggedEnum({
  ChangedCard: { open: Schema.Boolean },
  ClickedPill: {},
  PickedAction: { action: UpdateAction },
})

const UpdatePillEvents = UiSchema.TaggedEnum({ Requested: { action: UpdateAction } })

type H = Html.H<typeof UpdatePillMessage.Type>

const hasNotes = ({ status, version, releaseNotes: notes, releaseUrl }: DesktopUpdate['state']) =>
  version !== null &&
  (status === 'Downloading' || status === 'Ready') &&
  (notes !== null || releaseUrl !== null)

const cardTitle = (update: DesktopUpdate) => {
  const { notApplied, status } = update.state

  return update.pending === null && status === 'Current' && notApplied !== null
    ? `Harness ${notApplied} did not install.`
    : updateStatus(update).line
}

const mark = (h: H, action: UpdateAction | null, percent: number | null) => {
  if (percent !== null) {
    return [usageRing(h, percent, 'normal'), icon(h, 'download')]
  }

  if (action?._tag === 'Open') {
    return icon(h, 'download')
  }

  return icon(h, action?._tag === 'Check' ? 'alert' : 'retry')
}

const cardBody = (h: H, update: DesktopUpdate) => {
  const { button } = updateStatus(update)
  const percent = updateProgress(update.state)

  return [
    percent !== null && h.div.class('sidebar-card-download').children(updateDownload(h, percent)),
    hasNotes(update.state) && releaseNotes(h, update.state),
    button !== null &&
      updateButton(h, button, (action) => UpdatePillMessage.PickedAction({ action })),
  ]
}

export const UpdatePill = Html.component({
  name: 'UpdatePill',
  props: Schema.Struct({ update: DesktopUpdate }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: UpdatePillMessage,
  events: UpdatePillEvents,
}).make({
  init: () => ({ open: false }),
  update: {
    ChangedCard: ($, { open }) => $.evolve({ open }),
    ClickedPill: ($) => {
      const action = updatePill($.props.update)?.action ?? null

      return action === null ? $.model : $.emit(UpdatePillEvents.Requested({ action }))
    },
    PickedAction: ($, { action }) => $.emit(UpdatePillEvents.Requested({ action })),
  },
  view: (h, { open }) => {
    const { update } = h.props
    const pill = updatePill(update)

    if (pill === null) {
      return h.div.class('sidebar-update')
    }

    const { description, action, percent } = pill

    return Popover(h, {
      props: {
        open,
        side: 'top',
        align: 'end',
        sideOffset: 6,
        collisionPadding: 8,
        initialFocus: false,
      },
      onEmit: {
        RequestedOpen: ({ reason }) =>
          reason === 'trigger-press'
            ? UpdatePillMessage.ClickedPill()
            : UpdatePillMessage.ChangedCard({ open: true }),
        RequestedClose: ({ reason }) =>
          reason === 'trigger-press'
            ? UpdatePillMessage.ClickedPill()
            : UpdatePillMessage.ChangedCard({ open: false }),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.div.class('sidebar-update').children(
          popover
            .trigger({
              element: h.button
                .class(
                  buttonClass({ variant: 'ghost', size: 'sm', iconOnly: true }),
                  'sidebar-update-trigger',
                )
                .attrs({
                  type: 'button',
                  'aria-label': description,
                  ...withoutHint,
                  'aria-disabled': action === null ? 'true' : undefined,
                  'aria-busy': update.pending === null ? undefined : 'true',
                  'data-alert': action?._tag === 'Check' ? '' : undefined,
                  'data-ready': action?._tag === 'Install' ? '' : undefined,
                })
                .on('keyup', ({ key }) =>
                  key === 'Tab' ? UpdatePillMessage.ChangedCard({ open: true }) : undefined,
                ),
              openOnHover: true,
              delay: 150,
            })
            .children(mark(h, action, percent)),
          h.span
            .class('visually-hidden')
            .attrs({ role: 'status', 'aria-live': 'polite' })
            .children(
              percent === null
                ? description
                : `Downloading Harness ${update.state.version ?? ''}`.trim(),
            ),
          popover
            .portal(h.div.class('usage-portal'))
            ?.children(
              popover
                .positioner(h.div.class('usage-positioner'))
                .children(
                  popover
                    .popup(h.div.class('menu sidebar-card'))
                    .children(popover.title(h.h2).children(cardTitle(update)), cardBody(h, update)),
                ),
            ),
        ),
    })
  },
})
