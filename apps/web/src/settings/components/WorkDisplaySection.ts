import type { Html } from 'effect/ui/html'
import { makeRadioGroup } from 'effect/ui/kit'

import { WorkDisplay } from '../preferences.ts'
import { workDisplayPreview } from './WorkDisplayPreview.ts'

const WorkDisplays = makeRadioGroup({ value: WorkDisplay })

const modes = WorkDisplay.literals.map((value) => ({ value }))

const descriptions: Record<WorkDisplay, string> = {
  Summary: 'Folds earlier work',
  Recent: 'Adds the latest steps',
  Full: 'Keeps every update',
  Zen: 'Prompts and answers',
}

export const workDisplaySection = <M>(
  h: Html.H<M>,
  value: WorkDisplay,
  picked: (value: WorkDisplay) => M,
) =>
  h.section
    .class('settings-section')
    .attr('aria-labelledby', 'settings-work-display')
    .children(
      h.h2
        .class('settings-section-title')
        .attr('id', 'settings-work-display')
        .children('Work display'),
      WorkDisplays(h, {
        key: 'work-display',
        props: { value, items: modes },
        onEmit: { Picked: (event) => picked(event.value) },
        view: (radios) =>
          radios
            .root(h.div.class('work-displays').attr('aria-labelledby', 'settings-work-display'))
            .children(
              modes.map((mode) =>
                radios
                  .radio({
                    element: h.button
                      .key(mode.value)
                      .class('work-display')
                      .attrs({
                        type: 'button',
                        'aria-label': mode.value,
                        'aria-describedby': `work-display-${mode.value}`,
                      }),
                    value: mode.value,
                  })
                  .children(
                    workDisplayPreview(h, mode.value),
                    h.span.class('work-display-name').children(mode.value),
                    h.span
                      .class('settings-row-detail')
                      .attr('id', `work-display-${mode.value}`)
                      .children(descriptions[mode.value]),
                  ),
              ),
            ),
      }),
    )
