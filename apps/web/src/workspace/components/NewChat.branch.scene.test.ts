import { expect, test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Combobox, ComboboxEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { emptyMessage } from '../message-draft.ts'
import { blankNewChatDraft } from '../new-chat-draft.ts'
import { ChipEditor } from './ChipEditor.ts'
import { FitComposerContext } from './ComposerContext.ts'
import { InsetTimeline } from './InsetTimeline.ts'
import {
  fixtureCheckout,
  fixtureChoices,
  newChatEditor,
  newChatProps,
} from './NewChat.test-utils.ts'
import { CreateThread, NewChatNoDeps } from './NewChat.ts'

const opened = ComboboxEvents.RequestedOpen({ reason: 'trigger-press' })

const searched = (inputValue: string) =>
  ComboboxEvents.RequestedInputValue({ inputValue, reason: 'input-change' })

const picked = (value: string) => ComboboxEvents.Picked({ value, reason: 'item-press' })
const draft = HtmlLocator.role('textbox', { name: 'Message draft' })

const restored = newChatEditor({ text: 'Hello', mentions: [] })

const action = HtmlLocator.role('option', { name: /^Name new branch:/ })

const composer = () =>
  HtmlScene.start(NewChatNoDeps, newChatProps)
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', { ...fixtureCheckout, current: 'main', branches: ['main'] })
    .mounted(FitComposerContext)
    .expectMount(newChatEditor(emptyMessage))
    .mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: 'Hello', mentions: [] },
      caret: null,
    })

const acknowledge = (view: ReturnType<typeof composer>, tag: 'Submitted' | 'FailedSubmission') => {
  const [event] = view.current.emitted

  if (event?._tag !== tag) {
    throw new Error(`Expected ${tag} event`)
  }

  return view.emitted(event)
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

  acknowledge(view, 'Submitted')
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .fail(CreateThread, new WorkspaceError({ reason: 'Unavailable' }))

  acknowledge(view, 'FailedSubmission')
    .mounted(FitComposerContext)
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

  acknowledge(view, 'Submitted')
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .fail(CreateThread, new WorkspaceError({ reason: 'BranchNameConflict' }))

  acknowledge(view, 'FailedSubmission')
    .mounted(FitComposerContext)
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

test('a pending send keeps its message and branch when the project list fails to refresh', () => {
  const branch = 'feature/login'

  const view = HtmlScene.start(NewChatNoDeps, {
    ...newChatProps,
    draft: {
      ...blankNewChatDraft,
      project: '/fixture',
      message: { text: 'Hello', mentions: [] },
      newWorktree: false,
    },
  })
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', { ...fixtureCheckout, current: branch, branches: [branch] })
    .mounted(FitComposerContext)
    .mounted(ChipEditor, { _tag: 'Moved', caret: null })
    .keydown(draft, 'Enter')
    .expectExact(CreateThread)

  acknowledge(view, 'Submitted')
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .loadFailed('newChat', new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('status', { name: 'Pending user message' }))
    .toHaveText('Hello')
    .expect(Locator.text(branch))
    .toExist()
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
