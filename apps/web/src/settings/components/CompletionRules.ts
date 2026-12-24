import type { CompletionMatch } from '@harness/contracts/thread-lifecycle'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import { CompletionSectionMessage as Message } from '../completion-policy.ts'
import type { CompletionEditor, CompletionSectionProps } from '../completion-policy.ts'
import { switchRow } from './SwitchRow.ts'

type H = Html.H<typeof Message.Type>

const secondary = buttonClass({ size: 'xs', variant: 'secondary' })
const pageSize = 10

const preview = (h: H, matches: ReadonlyArray<CompletionMatch>, page: number) => {
  const start = page * pageSize
  const complete = matches.filter((match) => match.outcome === 'Complete').length
  const suggest = matches.filter((match) => match.outcome === 'Suggest').length
  const held = matches.length - complete - suggest

  return h.div.class('settings-section').children(
    h.p
      .class('settings-row-detail')
      .attr('role', 'status')
      .children(
        matches.length
          ? `Preview: ${complete} would complete, ${suggest} suggestions, ${held} held. No threads changed.`
          : 'No matching threads.',
      ),
    matches.length > 0 &&
      h.ul
        .class('settings-rows')
        .attr('aria-label', 'Completion preview')
        .children(
          matches.slice(start, start + pageSize).map(({ id, title, outcome, reason }) =>
            h.li
              .key(id)
              .class('settings-row')
              .children(
                h.div
                  .class('settings-row-text')
                  .children(
                    h.span.class('settings-row-title').children(title || id),
                    h.span.class('settings-row-detail').children(reason),
                  ),
                h.span.class('settings-row-title settings-strong').children(outcome),
              ),
          ),
        ),
    matches.length > pageSize &&
      h.div.class('settings-row-control').children(
        h.button
          .class(secondary)
          .attr('type', 'button')
          .disabled(page === 0)
          .on('click', Message.PickedPage({ page: Math.max(0, page - 1) }))
          .children('Previous'),
        h.span
          .class('settings-row-detail')
          .children(`${page + 1} of ${Math.ceil(matches.length / pageSize)}`),
        h.button
          .class(secondary)
          .attr('type', 'button')
          .disabled(start + pageSize >= matches.length)
          .on('click', Message.PickedPage({ page: page + 1 }))
          .children('Next'),
      ),
  )
}

const failureText = (activity: Extract<CompletionEditor['activity'], { _tag: 'Failed' }>) => {
  if (activity.reason === 'ReadOnly') {
    return 'This workspace is read-only.'
  }

  return activity.saving
    ? 'Could not confirm the save. Reload to check the current rules.'
    : 'Could not preview completion. Try again.'
}

const feedback = (h: H, editor: CompletionEditor, live: boolean) => {
  const { activity, dirty, waiting, conflict, saving, loaded } = editor

  const alert = (text: string) =>
    h.p.class('settings-row-error').attr('role', 'alert').children(text)

  const status = (text: string) =>
    h.p.class('settings-row-detail').attr('role', 'status').children(text)

  if (saving) {
    return status('Saving…')
  }

  if (waiting) {
    return status('Loading completion rules…')
  }

  if (!loaded) {
    return alert('Could not load completion rules. Reload to try again.')
  }

  if (conflict) {
    return alert(
      'Completion rules changed. Reload to discard this draft and review the latest rules.',
    )
  }

  if (!live) {
    return status('Read-only')
  }

  switch (activity._tag) {
    case 'Failed':
      return alert(failureText(activity))
    case 'Previewing':
      return status('Checking threads…')
    case 'Saved':
      return status('Saved')
    default:
      return dirty && status('Unsaved changes')
  }
}

const rules = (h: H, editor: CompletionEditor, live: boolean) => {
  const { form, shown, activity, draft } = editor

  if (!form || !shown) {
    return feedback(h, editor, live)
  }

  const target = { project: form.project, revision: form.revision }
  const disabled = editor.disabled || form.inherit
  const invalid = !draft

  return [
    h.div.class('settings-rows').children(
      form.project !== null &&
        switchRow(h, {
          id: 'completion-inherit',
          title: 'Use global rules',
          detail: 'Follow Settings > Threads. Turn off to set rules just for this project.',
          checked: form.inherit,
          disabled: editor.disabled,
          toggled: (inherit) => Message.EditedRule({ ...target, change: { inherit } }),
        }),
      h.div.class('settings-row').children(
        h.div.class('settings-row-text').children(
          h.label
            .class('settings-row-title')
            .attr('for', 'completion-days')
            .children('Days of inactivity'),
          h.span
            .class(invalid ? 'settings-row-error' : 'settings-row-detail')
            .attr('id', 'completion-days-detail')
            .children(
              invalid
                ? 'Enter 1 to 3650 whole days or leave blank.'
                : 'Complete after this many days. Leave blank to turn off.',
            ),
        ),
        h.input
          .class(`completion-days ${inputClass({ size: 'sm' })}`)
          .attrs({
            id: 'completion-days',
            inputmode: 'numeric',
            placeholder: 'Off',
            autocomplete: 'off',
            'aria-describedby': 'completion-days-detail',
            'aria-invalid': invalid ? 'true' : 'false',
          })
          .value(shown.days)
          .disabled(disabled)
          .on('input', ({ value }) => Message.EditedRule({ ...target, change: { days: value } })),
      ),
      switchRow(h, {
        id: 'completion-merged',
        title: 'Complete on merge',
        detail:
          'Complete when a pull request you linked manually merges after your last message. Automatic branch matches do not count.',
        checked: shown.merged,
        disabled,
        toggled: (merged) => Message.EditedRule({ ...target, change: { merged } }),
      }),
      switchRow(h, {
        id: 'completion-closed',
        title: 'Suggest on close',
        detail:
          'If a manually linked pull request closes without merging, suggest completion in the preview. Closing never completes a thread.',
        checked: shown.suggestClosed,
        disabled,
        toggled: (suggestClosed) => Message.EditedRule({ ...target, change: { suggestClosed } }),
      }),
    ),
    h.p
      .class('settings-row-detail')
      .children(
        'Only active threads with a successful result you’ve read qualify. Pinned or excluded threads, unfinished work, pending input or deliveries, open pull requests and uncommitted or unpushed changes block completion. You can reopen a thread without losing history or its worktree.',
      ),
    h.div.class('completion-actions').children(
      feedback(h, editor, live),
      h.button
        .class(secondary)
        .attr('type', 'button')
        .disabled(!editor.canPreview)
        .on('click', Message.RequestedPreview(target))
        .children('Preview'),
      h.button
        .class(buttonClass({ size: 'xs' }))
        .attr('type', 'button')
        .disabled(!editor.canSave)
        .on('click', Message.RequestedSave(target))
        .children('Save rules'),
    ),
    !editor.disabled &&
      activity._tag === 'Previewed' &&
      preview(h, activity.matches, activity.page),
  ]
}

export const completionRules = (
  h: H,
  { live, project }: typeof CompletionSectionProps.Type,
  editor: CompletionEditor,
) =>
  h.section
    .class('settings-section completion-policy')
    .attr('aria-labelledby', 'completion-policy')
    .children(
      h.div.class('settings-section-header').children(
        h.h2
          .class('settings-section-title')
          .attr('id', 'completion-policy')
          .children('Automatic completion'),
        h.button
          .class(buttonClass({ size: 'xs', variant: 'ghost' }))
          .attr('type', 'button')
          .disabled(editor.saving || editor.waiting)
          .on('click', Message.ClickedReload({ project }))
          .children(editor.dirty || editor.conflict ? 'Discard and reload' : 'Reload'),
      ),
      project === null &&
        h.p
          .class('settings-row-detail')
          .children(
            'Rules are off by default. These apply to all projects unless you override them in Settings > Projects.',
          ),
      rules(h, editor, live),
    )
