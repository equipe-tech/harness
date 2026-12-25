import type { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { WorkDisplay } from '../preferences.ts'
import { settingsSelectRow } from './SettingsSelect.ts'

const WorkDisplaySelect = makeSelect({ value: WorkDisplay })

const modes = WorkDisplay.literals.map((value) => ({ value, label: value }))

const descriptions: Record<WorkDisplay, string> = {
  Summary: 'Keep work collapsed, and fold it into one row after a successful run.',
  Recent: 'Show the latest six live steps, and fold the work after a successful run.',
  Full: 'Show every live step, and start finished run folds expanded.',
  Zen: 'Show live activity, final answers, questions, and errors without intermediate updates.',
}

export const workDisplaySection = <M>(
  h: Html.H<M>,
  value: WorkDisplay,
  open: boolean,
  actions: {
    readonly picked: (value: WorkDisplay) => M
    readonly changedOpen: (open: boolean) => M
  },
) =>
  h.section
    .class('settings-section')
    .attr('aria-labelledby', 'settings-timeline')
    .children(
      h.h2.class('settings-section-title').attr('id', 'settings-timeline').children('Timeline'),
      h.div.class('settings-rows').children(
        settingsSelectRow(h, 'Work display', WorkDisplaySelect, {
          key: 'work-display',
          detail: descriptions[value],
          open,
          value,
          items: modes,
          ...actions,
        }),
      ),
    )
