import { expect, test } from 'bun:test'

import { CreateThread as Request, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Combobox, ComboboxEvents } from 'effect/ui/kit'

import { noModelPreferences } from '../../settings/model-preferences.ts'
import { emptyMessage } from '../message-draft.ts'
import { ChipEditor } from './ChipEditor.ts'
import { CreateThread, NewChatEvents, NewChatNoDeps } from './NewChat.ts'

const opened = ComboboxEvents.RequestedOpen({ reason: 'trigger-press' })

const searched = (inputValue: string) =>
  ComboboxEvents.RequestedInputValue({ inputValue, reason: 'input-change' })

const picked = (value: string) => ComboboxEvents.Picked({ value, reason: 'item-press' })
const draft = HtmlLocator.role('textbox', { name: 'Message draft' })

const restored = ChipEditor({
  value: { text: 'Hello', mentions: [] },
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

const action = HtmlLocator.role('option', { name: /^Name new branch:/ })

const composer = () =>
  HtmlScene.start(NewChatNoDeps, {
    project: null,
    live: true,
    skillsInSlashMenu: true,
    models: noModelPreferences,
  })
    .loaded('newChat', {
      quotas: {},
      host: 'studio',
      projects: [{ path: '/app', name: 'app' }],
      models: [],
      accounts: [],
      model: 'sol',
      thinking: 'medium',
      speed: 'standard',
    })
    .loaded('checkout', {
      project: '/app',
      current: 'main',
      branches: ['main'],
      worktrees: [],
    })
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: 'Hello', mentions: [] },
      caret: null,
    })

const submitted = (view: ReturnType<typeof composer>) => {
  const { inputId } = Schema.decodeUnknownSync(Request)(view.pending.at(-1)?.command.args)

  return inputId
}

test('only an explicit branch chooser pick overrides automatic naming', () => {
  const view = composer()
    .expect(HtmlLocator.role('textbox'))
    .toHaveCount(1)
    .childEmit(Combobox, 'branch', opened)
    .childEmit(Combobox, 'branch', searched(' feature/Login '))
    .expect(action)
    .toBeAbsent()
    .childEmit(Combobox, 'branch', ComboboxEvents.RequestedClose({ reason: 'escape-key' }))
    .keydown(draft, 'Enter')
    .expectExact(CreateThread)
    .expect(HtmlLocator.role('status', { name: 'Pending user message' }))
    .toHaveText('Hello')

  expect(view.pending.at(-1)?.command.args).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
  })

  const automatic = submitted(view)

  view
    .emitted(NewChatEvents.Submitted({ inputId: automatic }))
    .fail(CreateThread, new WorkspaceError({ reason: 'Unavailable' }))
    .emitted(NewChatEvents.FailedSubmission({ inputId: automatic }))
    .expectMount(restored)
    .childEmit(Combobox, 'branch', opened)
    .childEmit(Combobox, 'branch', searched('feature/Login'))
    .expect(action)
    .toHaveText('Name new branch: feature/Login')
    .childEmit(Combobox, 'branch', picked('name:exact'))
    .keydown(draft, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
    name: 'feature/Login',
  })

  const explicit = submitted(view)

  view
    .emitted(NewChatEvents.Submitted({ inputId: explicit }))
    .fail(CreateThread, new WorkspaceError({ reason: 'BranchNameConflict' }))
    .emitted(NewChatEvents.FailedSubmission({ inputId: explicit }))
    .expectMount(restored)
    .expect(HtmlLocator.role('combobox', { name: 'Choose branch: feature/Login' }))
    .toExist()
    .childEmit(Combobox, 'branch', opened)
    .expect(HtmlLocator.role('option', { name: 'Use automatic branch name' }))
    .toExist()
    .childEmit(Combobox, 'branch', picked('name:automatic'))
    .keydown(draft, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
  })
})

test('branch search offers no naming action outside new worktree mode', () => {
  composer()
    .childEmit(Combobox, 'branch', opened)
    .childEmit(Combobox, 'branch', picked('worktree:new'))
    .childEmit(Combobox, 'branch', opened)
    .childEmit(Combobox, 'branch', searched('feature/Login'))
    .expect(action)
    .toBeAbsent()
})
