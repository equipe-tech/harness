import type { Html } from 'effect/ui/html'
import { makeRadioGroup } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import {
  ScheduleMode,
  toggledWeekday,
  weekdayLabel,
  weekdayOrder,
  zoneNote,
} from '../schedule-draft.ts'
import type { ScheduleDraft } from '../schedule-draft.ts'

const Modes = makeRadioGroup({ value: ScheduleMode })
const modes = ScheduleMode.literals.map((value) => ({ value }))

const modePicker = <M>(h: Html.H<M>, draft: ScheduleDraft, edited: (draft: ScheduleDraft) => M) =>
  Modes(h, {
    key: 'schedule-mode',
    props: { value: draft.mode, items: modes },
    onEmit: { Picked: ({ value }) => edited({ ...draft, mode: value }) },
    view: (radios) =>
      radios.root(h.div.class('segmented').attr('aria-label', 'Repeat')).children(
        modes.map(({ value }) =>
          radios
            .radio({
              element: h.button.key(value).attr('type', 'button').class('segmented-item'),
              value,
            })
            .children(value),
        ),
      ),
  })

const weekdayButtons = <M>(
  h: Html.H<M>,
  draft: ScheduleDraft,
  edited: (draft: ScheduleDraft) => M,
) =>
  h.div
    .class('schedule-days')
    .attrs({ role: 'group', 'aria-label': 'Days' })
    .children(
      weekdayOrder.map((day) => {
        const on = draft.weekdays.includes(day)

        return h.button
          .key(`day-${day}`)
          .class(buttonClass({ variant: on ? 'primary' : 'secondary', size: 'xs' }))
          .attrs({ type: 'button', 'aria-pressed': `${on}` })
          .on('click', () => edited({ ...draft, weekdays: toggledWeekday(draft.weekdays, day) }))
          .children(weekdayLabel(day))
      }),
    )

const modeFields = <M>(
  h: Html.H<M>,
  draft: ScheduleDraft,
  zone: string,
  edited: (draft: ScheduleDraft) => M,
) => {
  const field = (label: string, input: 'at' | 'time' | 'minutes', type: string) =>
    h.label
      .key(input)
      .class('schedule-field')
      .children(
        h.span.children(label),
        h.input
          .class(inputClass({ size: 'sm' }))
          .attrs({ type, ...(type === 'number' && { min: '1', step: '1' }) })
          .value(draft[input])
          .on('input', ({ value }) => edited({ ...draft, [input]: value })),
      )

  switch (draft.mode) {
    case 'Once':
      return [field('Send at', 'at', 'datetime-local')]
    case 'Daily':
      return [field(`Time${zoneNote(zone)}`, 'time', 'time'), weekdayButtons(h, draft, edited)]
    case 'Interval':
      return [field('Minutes between messages', 'minutes', 'number')]
  }
}

export const scheduleFields = <M>(
  h: Html.H<M>,
  draft: ScheduleDraft,
  zone: string,
  edited: (draft: ScheduleDraft) => M,
) =>
  h.div
    .class('schedule-fields')
    .children(modePicker(h, draft, edited), ...modeFields(h, draft, zone, edited))
