import type { Html } from 'effect/ui/html'
import { makeRadioGroup } from 'effect/ui/kit'

import { Theme } from '../preferences.ts'

const ThemeGroup = makeRadioGroup({ value: Theme })

const themeWindow = <M>(h: Html.H<M>) =>
  h.span
    .class('theme-window')
    .children(
      h.span
        .class('theme-window-bar')
        .children(h.span.class('theme-window-title'), h.span.class('theme-window-dot')),
      h.span.class('theme-window-line'),
    )

const themePreview = <M>(h: Html.H<M>, theme: Theme) =>
  theme === 'System'
    ? h.span
        .class('theme-preview theme-preview-system')
        .children(
          h.span.class('theme-half theme-light').children(themeWindow(h)),
          h.span.class('theme-half theme-dark').children(themeWindow(h)),
        )
    : h.span.class(`theme-preview theme-${theme.toLowerCase()}`).children(themeWindow(h))

export const appearancePage = <M>(h: Html.H<M>, theme: Theme, picked: (theme: Theme) => M) =>
  h.div.class('settings-page').children(
    h.h1.class('settings-title').children('Appearance'),
    h.section
      .class('settings-section')
      .attr('aria-labelledby', 'settings-theme')
      .children(
        h.h2.class('settings-section-title').attr('id', 'settings-theme').children('Theme'),
        h.div.class('settings-rows').children(
          ThemeGroup(h, {
            props: { value: theme, items: Theme.literals.map((value) => ({ value })) },
            onEmit: { Picked: ({ value }) => picked(value) },
            view: (group) =>
              group
                .root(h.div.class('settings-row theme-options').attr('aria-label', 'Theme'))
                .children(
                  ...Theme.literals.map((value) =>
                    group
                      .radio({
                        element: h.button.key(value).class('theme-option').attr('type', 'button'),
                        value,
                      })
                      .children(
                        h.span.class('theme-frame').children(themePreview(h, value)),
                        h.span.class('theme-label').children(value),
                      ),
                  ),
                ),
          }),
        ),
      ),
  )
