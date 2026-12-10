import type { Html } from 'effect/ui/html'
import { Switch } from 'effect/ui/kit'

import type { Preferences } from '../preferences.ts'

type ComposerPreferences = Pick<Preferences, 'skillsInSlashMenu' | 'escapeStopsRun'>

type SwitchRow<M> = {
  readonly id: string
  readonly title: string
  readonly detail: string
  readonly checked: boolean
  readonly toggled: (checked: boolean) => M
}

const switchRow = <M>(h: Html.H<M>, row: SwitchRow<M>) =>
  h.div.class('settings-row').children(
    h.div
      .class('settings-row-text')
      .children(
        h.span.class('settings-row-title').attr('id', row.id).children(row.title),
        h.span.class('settings-row-detail').attr('id', `${row.id}-detail`).children(row.detail),
      ),
    Switch(h, {
      props: { checked: row.checked },
      onToggle: ({ checked }) => row.toggled(checked),
      view: (parts) =>
        parts
          .root(
            h.button.class('switch').attrs({
              type: 'button',
              'aria-labelledby': row.id,
              'aria-describedby': `${row.id}-detail`,
            }),
          )
          .children(parts.thumb(h.span.class('switch-thumb'))),
    }),
  )

export const composerPage = <M>(
  h: Html.H<M>,
  preferences: ComposerPreferences,
  changed: (preferences: ComposerPreferences) => M,
) =>
  h.div.class('settings-page').children(
    h.h1.class('settings-title').children('Composer'),
    h.div.class('settings-rows').children(
      switchRow(h, {
        id: 'skills-in-slash-menu',
        title: 'Show skills in slash menu',
        detail: 'Also list skills in the / menu. Type $ to list only skills.',
        checked: preferences.skillsInSlashMenu,
        toggled: (skillsInSlashMenu) => changed({ ...preferences, skillsInSlashMenu }),
      }),
      switchRow(h, {
        id: 'escape-stops-run',
        title: 'Esc stops the running agent',
        detail:
          'Press Esc in the composer, or outside any field, to stop the run of the open thread.',
        checked: preferences.escapeStopsRun,
        toggled: (escapeStopsRun) => changed({ ...preferences, escapeStopsRun }),
      }),
    ),
  )
