import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { UpdateAction, updatePill } from '../../desktop-update-status.ts'
import { DesktopUpdate } from '../../desktop-updates.ts'
import {
  releaseNotes,
  UpdateProgress,
  updateProgressVariables,
} from '../../settings/components/ReleaseNotes.ts'

const UpdatePillMessage = UiSchema.TaggedEnum({
  ChangedNotes: { open: Schema.Boolean },
  ClickedPill: {},
})

const UpdatePillEvents = UiSchema.TaggedEnum({ Requested: { action: UpdateAction } })

type H = Html.H<typeof UpdatePillMessage.Type>

const hasNotes = ({ status, version, releaseNotes: notes, releaseUrl }: DesktopUpdate['state']) =>
  version !== null &&
  (status === 'Downloading' || status === 'Ready') &&
  (notes !== null || releaseUrl !== null)

const notesPopover = (h: H, state: DesktopUpdate['state'], open: boolean) =>
  Popover(h, {
    props: { open, side: 'top', align: 'end', sideOffset: 6, collisionPadding: 8 },
    onEmit: {
      RequestedOpen: () => UpdatePillMessage.ChangedNotes({ open: true }),
      RequestedClose: () => UpdatePillMessage.ChangedNotes({ open: false }),
      Settled: () => undefined,
    },
    view: (popover) =>
      h.div.class('update-notes-anchor').children(
        popover
          .trigger({
            element: h.button
              .class(buttonClass({ variant: 'ghost', size: 'sm', iconOnly: true }))
              .attrs({
                type: 'button',
                'aria-label': `What's new in Harness ${state.version}`,
                title: "What's new",
              }),
            openOnHover: true,
            delay: 150,
          })
          .children(icon(h, 'file')),
        popover
          .portal(h.div.class('usage-portal'))
          ?.children(
            popover
              .positioner(h.div.class('usage-positioner'))
              .children(
                popover
                  .popup(h.div.class('menu update-notes'))
                  .children(
                    popover
                      .title(h.h2.class('update-notes-title'))
                      .children(`What's new in Harness ${state.version}`),
                    releaseNotes(h, state),
                  ),
              ),
          ),
      ),
  })

const mark = (h: H, action: UpdateAction | null, percent: number | null) => {
  if (percent !== null) {
    return h.span
      .class('update-ring')
      .attr('aria-hidden', 'true')
      .onMount(UpdateProgress(updateProgressVariables(percent)))
  }

  return icon(h, action?._tag === 'Install' ? 'importFile' : action === null ? 'retry' : 'alert')
}

export const UpdatePill = Html.component({
  name: 'UpdatePill',
  props: Schema.Struct({ update: DesktopUpdate }),
  model: Schema.Struct({ notes: Schema.Boolean }),
  message: UpdatePillMessage,
  events: UpdatePillEvents,
}).make({
  init: () => ({ notes: false }),
  update: {
    ChangedNotes: ($, { open }) => $.evolve({ notes: open }),
    ClickedPill: ($) => {
      const action = updatePill($.props.update)?.action ?? null

      return action === null ? $.model : $.emit(UpdatePillEvents.Requested({ action }))
    },
  },
  view: (h, { notes }) => {
    const { state } = h.props.update
    const pill = updatePill(h.props.update)

    if (pill === null) {
      return h.div.class('sidebar-update')
    }

    const { label, description, action, percent } = pill

    return h.div
      .class('sidebar-update')
      .attr('data-status', state.status)
      .children(
        h.button
          .class('shortcut', 'sidebar-update-pill')
          .attrs({
            type: 'button',
            'aria-label': description,
            'aria-disabled': action === null ? 'true' : undefined,
            'aria-busy': h.props.update.pending === null ? undefined : 'true',
          })
          .on('click', UpdatePillMessage.ClickedPill())
          .children(
            mark(h, action, percent),
            h.span.class('shortcut-label truncate').children(label),
          ),
        h.span
          .class('visually-hidden')
          .attrs({ role: 'status', 'aria-live': 'polite' })
          .children(
            percent === null ? description : `Downloading Harness ${state.version ?? ''}`.trim(),
          ),
        hasNotes(state) && notesPopover(h, state, notes),
      )
  },
})
