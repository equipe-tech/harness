import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Combobox, ComboboxEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { NewChatEvents } from '../new-chat-definition.ts'
import { blankNewChatDraft, newChatDraft, startedDraft } from '../new-chat-draft.ts'
import type { NewChatDraft } from '../new-chat-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { FitComposerContext } from './ComposerContext.ts'
import { atlasCheckout, atlasChoices, newChatEditor, newChatProps } from './NewChat.test-utils.ts'
import { CreateThread, NewChatNoDeps } from './NewChat.ts'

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
    .mounted(FitComposerContext)
    .expectMount(newChatEditor(saved.message, saved))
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
    .emitted(
      NewChatEvents.ChangedDraft({ draft: { ...draft, base: 'main', checkoutPicked: false } }),
    )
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
    .emitted(
      NewChatEvents.ChangedDraft({
        draft: { ...saved, base: 'main', worktree: null, checkoutPicked: false },
      }),
    )
    .expect(send)
    .toBeDisabled(false)
    .keydown(editor, 'Enter')
    .expectExact(CreateThread)

  expect(view.pending.at(-1)?.command.args).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
  })
})

const openedBranches = (saved: NewChatDraft, remoteBases: ReadonlyArray<string>) =>
  HtmlScene.start(NewChatNoDeps, { ...props, draft: saved })
    .loaded('newChat', atlasChoices)
    .loaded('checkout', { ...checkout, remoteBases })
    .mounted(FitComposerContext)
    .expectMount(newChatEditor(saved.message, saved))
    .childEmit(Combobox, 'branch', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))

const remoteOption = HtmlLocator.role('option', { name: /^Start from remote/ })

test('starts from the remote only when picked for a base with a remote', () => {
  openedBranches(draft, ['main']).expect(remoteOption).toBeAbsent()

  const view = openedBranches(draft, ['release'])
    .expect(remoteOption)
    .toHaveAttribute('aria-checked', 'false')
    .childEmit(Combobox, 'branch', checkoutPicked('worktree:remote'))
    .emitted(
      NewChatEvents.ChangedDraft({ draft: { ...draft, fromRemote: true, checkoutPicked: true } }),
    )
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
    .emitted(NewChatEvents.ChangedDraft({ draft: { ...draft, checkoutPicked: false } }))
    .keydown(editor, 'Enter')
    .expectExact(CreateThread)

  expect(cleared.pending.at(-1)?.command.args).toHaveProperty('checkout', local)
})

const remoteDefaults = { newWorktree: true, fromRemote: true }

const opensWith = (checkoutDefaults: typeof remoteDefaults, saved?: NewChatDraft | null) =>
  Story.start(NewChatNoDeps, {
    ...props,
    project: '/atlas',
    checkoutDefaults,
    ...(saved && { draft: saved }),
  })
    .loaded('newChat', atlasChoices)
    .loaded('checkout', { ...checkout, remoteBases: ['main'] })

const typed = NewChatMessage.EditedDraft({ message: draft.message, caret: null })

const sentCheckout = (story: ReturnType<typeof opensWith>) =>
  story
    .send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('defaults') }))
    .expectExact(CreateThread)
    .pending.at(-1)?.command.args

const pick = (value: string) => NewChatMessage.PickedCheckout({ value })

const remoteStory = () => opensWith(remoteDefaults).send(typed)

test('starts from the remote by default only for a base with a remote', () => {
  const local = remoteStory().send(pick('branch:release'))
  const declined = remoteStory().send(pick('worktree:remote'))
  const worktree = { _tag: 'NewWorktree', base: 'main' }

  expect(sentCheckout(remoteStory())).toHaveProperty('checkout', { ...worktree, fromRemote: true })
  expect(sentCheckout(local)).toHaveProperty('checkout', { ...worktree, base: 'release' })
  expect(sentCheckout(declined)).toHaveProperty('checkout', worktree)
})

test('keeps an explicit remote pick that matches the default after the remote is gone', () => {
  const story = opensWith({ newWorktree: false, fromRemote: true })
    .send(typed)
    .send(pick('worktree:remote'))
    .loaded('checkout', { ...checkout, remoteBases: [] })

  expect(sentCheckout(story)).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
    fromRemote: true,
  })
})

test('a draft keeps the checkout it started with after the defaults change', () => {
  const named = opensWith(remoteDefaults)
    .send(typed)
    .send(NewChatMessage.PickedBranchName({ name: 'feature/login' }))

  const saved = newChatDraft(named.model, '/atlas')
  const reopened = opensWith({ newWorktree: false, fromRemote: false }, saved)

  expect(sentCheckout(reopened)).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
    name: 'feature/login',
    fromRemote: true,
  })

  const fresh = opensWith({ newWorktree: false, fromRemote: false }).send(typed)

  expect(sentCheckout(fresh)).toHaveProperty('checkout', { _tag: 'Current' })
})

const onFeature = (checkoutDefaults: typeof remoteDefaults, branches = ['feature', 'main']) =>
  opensWith(checkoutDefaults)
    .loaded('checkout', {
      ...checkout,
      current: 'feature',
      branches,
      defaultBranch: 'main',
      remoteBases: ['main'],
    })
    .send(typed)

test('bases a new worktree on the default branch of the remote, not on the current branch', () => {
  const picked = onFeature(remoteDefaults).send(pick('branch:feature'))
  const withoutLocal = onFeature(remoteDefaults, ['feature'])
  const inCheckout = onFeature({ newWorktree: false, fromRemote: false })
  const fromFeature = { _tag: 'NewWorktree', base: 'feature' }

  expect(sentCheckout(onFeature(remoteDefaults))).toHaveProperty('checkout', {
    _tag: 'NewWorktree',
    base: 'main',
    fromRemote: true,
  })

  expect(sentCheckout(picked)).toHaveProperty('checkout', fromFeature)
  expect(sentCheckout(withoutLocal)).toHaveProperty('checkout', fromFeature)
  expect(sentCheckout(inCheckout)).toHaveProperty('checkout', { _tag: 'Current' })
})

test('does not offer the current branch before its first commit', () => {
  const saved = { ...draft, base: null, branchName: null, newWorktree: false }

  HtmlScene.start(NewChatNoDeps, { ...props, draft: saved })
    .loaded('newChat', atlasChoices)
    .loaded('checkout', { ...checkout, current: 'unborn' })
    .mounted(FitComposerContext)
    .expectMount(newChatEditor(saved.message, saved))
    .childEmit(Combobox, 'branch', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))
    .expect(HtmlLocator.role('option', { name: 'main' }))
    .toExist()
    .expect(HtmlLocator.role('option', { name: 'unborn' }))
    .toBeAbsent()
})

const detachedStory = () =>
  opensWith({ newWorktree: false, fromRemote: false })
    .loaded('checkout', { ...checkout, current: null })
    .send(typed)

test('stays on a detached HEAD until a branch is picked', () => {
  expect(
    [detachedStory(), detachedStory().send(pick('branch:main'))].map(sentCheckout),
  ).toMatchObject([
    { checkout: { _tag: 'Current' } },
    { checkout: { _tag: 'Branch', branch: 'main' } },
  ])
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
        draft: { ...draft, branchName: null, base: null, newWorktree: false, checkoutPicked: true },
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

  const request = {
    inputId,
    project: '/atlas',
    group: 'reviews',
    text: 'Review changes',
    checkout: { _tag: 'NewWorktree', base: 'release', name: 'feature/login' },
    model: 'sol',
    thinking: 'medium',
    speed: 'standard',
  } as const

  Story.start(NewChatNoDeps, grouped)
    .loaded('newChat', atlasChoices)
    .loaded('workspace', { preview: false, threads: [member] })
    .loaded('checkout', checkout)
    .send(NewChatMessage.PickedProject({ value: 'project:/app' }))
    .send(NewChatMessage.SubmittedDraft({ newInputId: inputId }))
    .emitted(
      NewChatEvents.Submitted({
        inputId,
        request,
        starting: {
          request,
          projectName: 'atlas',
          provider: 'Codex',
          host: 'fixture',
          branch: 'feature/login',
        },
      }),
    )
})

test('shows the live target and blocks Enter when only a different project has that group', () => {
  HtmlScene.start(NewChatNoDeps, grouped)
    .loaded('newChat', atlasChoices)
    .loaded('checkout', checkout)
    .loaded('workspace', { preview: false, threads: [member] })
    .mounted(FitComposerContext)
    .expectMount(newChatEditor(draft.message, draft))
    .expect(Locator.text('Release reviews', { exact: false }))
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
    .emitted(NewChatEvents.ChangedDraft({ draft: { ...remoteStart, checkoutPicked: true } }))
    .send(NewChatMessage.PickedCheckout({ value: 'worktree:remote' }))
    .emitted(NewChatEvents.ChangedDraft({ draft: null }))
})

test('a group without text keeps a local start picked against a remote default', () => {
  const blank = { ...startedDraft(remoteDefaults), project: '/atlas', group: 'reviews' }

  Story.start(NewChatNoDeps, { ...grouped, checkoutDefaults: remoteDefaults, draft: blank })
    .loaded('newChat', atlasChoices)
    .loaded('workspace', { preview: false, threads: [member] })
    .loaded('checkout', { ...checkout, remoteBases: ['main'] })
    .send(pick('worktree:remote'))
    .emitted(
      NewChatEvents.ChangedDraft({
        draft: { ...blank, prefersRemote: false, checkoutPicked: true },
      }),
    )
})
