import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Combobox, ComboboxEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { blankNewChatDraft } from '../new-chat-draft.ts'
import type { NewChatDraft } from '../new-chat-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { ChipEditor } from './ChipEditor.ts'
import { atlasCheckout, atlasChoices, newChatProps } from './NewChat.test-utils.ts'
import { CreateThread, NewChatEvents, NewChatNoDeps } from './NewChat.ts'

const checkout = {
  ...atlasCheckout,
  worktrees: [{ path: '/trees/review', name: 'review', branch: 'audit' }],
}

const props = { ...newChatProps, project: '/app' }

const draft: NewChatDraft = {
  ...blankNewChatDraft,
  project: '/atlas',
  message: { text: 'Review changes', mentions: [] },
  base: 'release',
  branchName: 'feature/login',
}

test('submits a restored draft to its saved project and named worktree', () => {
  const story = Story.start(NewChatNoDeps, { ...props, draft })
    .loaded('newChat', atlasChoices)
    .loaded('checkout', checkout)
    .send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('restored') }))
    .expectExact(CreateThread)

  expect(story.pending.at(-1)?.command.args).toMatchObject({
    text: 'Review changes',
    project: '/atlas',
    checkout: { _tag: 'NewWorktree', base: 'release', name: 'feature/login' },
  })
})

const send = HtmlLocator.role('button', { name: 'Send message' })
const editor = HtmlLocator.role('textbox', { name: 'Message draft' })
const checkoutPicked = (value: string) => ComboboxEvents.Picked({ value, reason: 'item-press' })

const missingCheckout = (saved: NewChatDraft, missing: RegExp, loaded = checkout) =>
  HtmlScene.start(NewChatNoDeps, { ...props, draft: saved })
    .loaded('newChat', atlasChoices)
    .loaded('checkout', loaded)
    .expectMount(
      ChipEditor({ value: saved.message, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .expect(HtmlLocator.role('combobox', { name: missing }))
    .toHaveAttribute('aria-invalid', 'true')
    .expect(send)
    .toBeDisabled()
    .keydown(editor, 'Enter')
    .expectNone()
    .childEmit(Combobox, 'branch', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))

test('blocks a missing base until a listed branch replaces it without losing the new name', () => {
  const view = missingCheckout({ ...draft, base: 'removed' }, /removed/)
    .expect(HtmlLocator.role('option', { name: 'removed' }))
    .toBeAbsent()
    .childEmit(Combobox, 'branch', checkoutPicked('branch:main'))
    .emitted(NewChatEvents.ChangedDraft({ draft: { ...draft, base: 'main' } }))
    .expect(send)
    .toBeDisabled(false)
    .keydown(editor, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
    name: 'feature/login',
  })
})

test('blocks a missing worktree until a listed branch replaces it', () => {
  const saved = { ...draft, branchName: null, worktree: '/trees/removed' }

  const view = missingCheckout(saved, /\/trees\/removed/)
    .expect(HtmlLocator.role('option', { name: 'review' }))
    .toBeAbsent()
    .childEmit(Combobox, 'branch', checkoutPicked('branch:main'))
    .emitted(NewChatEvents.ChangedDraft({ draft: { ...saved, base: 'main', worktree: null } }))
    .expect(send)
    .toBeDisabled(false)
    .keydown(editor, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
  })
})

const openedBranches = (
  saved: NewChatDraft,
  remoteBases: ReadonlyArray<string>,
  checkoutDefaults = props.checkoutDefaults,
) =>
  HtmlScene.start(NewChatNoDeps, { ...props, checkoutDefaults, draft: saved })
    .loaded('newChat', atlasChoices)
    .loaded('checkout', { ...checkout, remoteBases })
    .expectMount(
      ChipEditor({
        value: saved.message,
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
      }),
    )
    .childEmit(Combobox, 'branch', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))

const remoteOption = HtmlLocator.role('option', { name: /^Start from remote/ })

test('starts from the remote only when picked for a base with a remote', () => {
  openedBranches(draft, ['main']).expect(remoteOption).toBeAbsent()

  const view = openedBranches(draft, ['release'])
    .expect(remoteOption)
    .toHaveAttribute('aria-checked', 'false')
    .childEmit(Combobox, 'branch', checkoutPicked('worktree:remote'))
    .emitted(NewChatEvents.ChangedDraft({ draft: { ...draft, fromRemote: true } }))
    .keydown(editor, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'release',
    name: 'feature/login',
    fromRemote: true,
  })
})

test('keeps a saved remote start after its remote is gone until the user turns it off', () => {
  const saved = { ...draft, fromRemote: true }
  const local = { _tag: 'NewWorktree', base: 'release', name: 'feature/login' }

  const kept = openedBranches(saved, []).keydown(editor, 'Enter').expectExact(CreateThread)

  expect(kept.pending.at(-1)?.command.args).toHaveProperty('checkout', {
    ...local,
    fromRemote: true,
  })

  const cleared = openedBranches(saved, [])
    .expect(remoteOption)
    .toHaveAttribute('aria-checked', 'true')
    .childEmit(Combobox, 'branch', checkoutPicked('worktree:remote'))
    .emitted(NewChatEvents.ChangedDraft({ draft }))
    .keydown(editor, 'Enter')
    .expectExact(CreateThread)

  expect(cleared.pending.at(-1)?.command.args).toHaveProperty('checkout', local)
})

test('starts from the remote by default only for a base with a remote', () => {
  const defaults = { newWorktree: true, fromRemote: true }
  const local = { _tag: 'NewWorktree', base: 'release', name: 'feature/login' }

  const sent = (view: ReturnType<typeof openedBranches>) =>
    view.keydown(editor, 'Enter').expectExact(CreateThread).pending.at(-1)?.command.args

  expect(sent(openedBranches(draft, ['release'], defaults))).toHaveProperty('checkout', {
    ...local,
    fromRemote: true,
  })

  expect(sent(openedBranches(draft, [], defaults))).toHaveProperty('checkout', local)

  const declined = openedBranches(draft, ['release'], defaults)
    .expect(remoteOption)
    .toHaveAttribute('aria-checked', 'true')
    .childEmit(Combobox, 'branch', checkoutPicked('worktree:remote'))
    .emitted(NewChatEvents.ChangedDraft({ draft: { ...draft, fromRemote: false } }))

  expect(sent(declined)).toHaveProperty('checkout', local)
})

test('starts in the current checkout by default until New worktree is picked', () => {
  const defaults = { newWorktree: false, fromRemote: true }
  const saved = { ...draft, base: null, branchName: null }
  const opened = () => openedBranches(saved, ['main'], defaults)
  const kept = opened().keydown(editor, 'Enter').expectExact(CreateThread)

  expect(kept.pending.at(-1)?.command.args).toHaveProperty('checkout', { _tag: 'Current' })

  const picked = opened()
    .childEmit(Combobox, 'branch', checkoutPicked('worktree:new'))
    .emitted(NewChatEvents.ChangedDraft({ draft: { ...saved, newWorktree: true } }))
    .keydown(editor, 'Enter')
    .expectExact(CreateThread)

  expect(picked.pending.at(-1)?.command.args).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
    fromRemote: true,
  })
})

test('requires an explicit current checkout pick when no branches remain', () => {
  const view = missingCheckout(draft, /release/, {
    project: '/atlas',
    current: null,
    branches: [],
    worktrees: [],
  })
    .expect(HtmlLocator.role('option', { name: 'Current checkout' }))
    .toExist()
    .childEmit(Combobox, 'branch', checkoutPicked('current'))
    .emitted(
      NewChatEvents.ChangedDraft({
        draft: { ...draft, branchName: null, base: null, newWorktree: false },
      }),
    )
    .keydown(editor, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toHaveProperty('checkout', { _tag: 'Current' })
})

const groupDraft = { ...draft, group: 'reviews' }

const member = {
  id: ThreadId.make('member'),
  title: 'Check release',
  project: '/atlas',
  projectName: 'atlas',
  group: { id: 'reviews', name: 'Release reviews' },
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
} as const

const grouped = { ...props, project: '/atlas', draft: groupDraft }

test('a group draft stays bound to its project and submits the group ID, not the name', () => {
  const inputId = InputId.make('group-input')

  Story.start(NewChatNoDeps, grouped)
    .loaded('newChat', atlasChoices)
    .loaded('workspace', { preview: false, threads: [member] })
    .loaded('checkout', checkout)
    .send(NewChatMessage.PickedProject({ value: 'project:/app' }))
    .send(NewChatMessage.SubmittedDraft({ newInputId: inputId }))
    .emitted(
      NewChatEvents.Submitted({
        inputId,
        request: {
          inputId,
          project: '/atlas',
          group: 'reviews',
          text: 'Review changes',
          checkout: { _tag: 'NewWorktree', base: 'release', name: 'feature/login' },
          model: 'sol',
          thinking: 'medium',
          speed: 'standard',
        },
      }),
    )
})

test('shows the live target and blocks Enter when only a different project has that group', () => {
  HtmlScene.start(NewChatNoDeps, grouped)
    .loaded('newChat', atlasChoices)
    .loaded('checkout', checkout)
    .loaded('workspace', { preview: false, threads: [member] })
    .expectMount(
      ChipEditor({ value: draft.message, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .expect(Locator.text('Release reviews'))
    .toExist()
    .expect(send)
    .toBeDisabled(false)
    .loaded('workspace', { preview: false, threads: [{ ...member, project: '/app' }] })
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(send)
    .toBeDisabled()
    .keydown(editor, 'Enter')
    .expectNone()
    .expect(editor)
    .toExist()
})

test('keeps Start from remote for a group when it is the only choice', () => {
  const blank = { ...blankNewChatDraft, project: '/atlas', group: 'reviews' }
  const remoteStart = { ...blank, fromRemote: true }

  Story.start(NewChatNoDeps, { ...grouped, draft: blank })
    .loaded('newChat', atlasChoices)
    .loaded('workspace', { preview: false, threads: [member] })
    .loaded('checkout', { ...checkout, remoteBases: ['main'] })
    .send(NewChatMessage.PickedCheckout({ value: 'worktree:remote' }))
    .emitted(NewChatEvents.ChangedDraft({ draft: remoteStart }))
    .send(NewChatMessage.PickedCheckout({ value: 'worktree:remote' }))
    .emitted(NewChatEvents.ChangedDraft({ draft: null }))
})
