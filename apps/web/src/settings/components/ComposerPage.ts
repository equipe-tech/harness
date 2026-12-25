import type { Html } from 'effect/ui/html'

import type { Preferences } from '../preferences.ts'
import { switchRow } from './SwitchRow.ts'

type ComposerPreferences = Pick<
  Preferences,
  'skillsInSlashMenu' | 'escapeStopsRun' | 'checkoutDefaults'
>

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
    h.section
      .class('settings-section')
      .attr('aria-labelledby', 'settings-new-chats')
      .children(
        h.h2.class('settings-section-title').attr('id', 'settings-new-chats').children('New chats'),
        h.div.class('settings-rows').children(
          switchRow(h, {
            id: 'default-new-worktree',
            title: 'New worktree',
            detail: 'Start new chats in their own worktree and keep your checkout untouched.',
            checked: preferences.checkoutDefaults.newWorktree,
            toggled: (newWorktree) =>
              changed({
                ...preferences,
                checkoutDefaults: { ...preferences.checkoutDefaults, newWorktree },
              }),
          }),
          switchRow(h, {
            id: 'default-from-remote',
            title: 'Start from remote',
            detail:
              'Create worktrees from the latest remote commits when the base branch has a remote.',
            checked: preferences.checkoutDefaults.fromRemote,
            toggled: (fromRemote) =>
              changed({
                ...preferences,
                checkoutDefaults: { ...preferences.checkoutDefaults, fromRemote },
              }),
          }),
        ),
      ),
  )
