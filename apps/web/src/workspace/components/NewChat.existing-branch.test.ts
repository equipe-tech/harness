import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import type { NewChat, ProjectCheckout } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Combobox, ComboboxEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { noModelPreferences } from '../../settings/model-preferences.ts'
import { branchChatDraft, newChatDraft } from '../new-chat-draft.ts'
import type { NewChatDraft } from '../new-chat-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { loadNewChatDraft, newChatDraftKey } from '../saved-drafts.ts'
import { ChipEditor } from './ChipEditor.ts'
import { CreateThread, NewChatEvents, NewChatNoDeps } from './NewChat.ts'

const choices: NewChat = {
  quotas: {},
  host: 'studio',
  projects: [
    { name: 'app', path: '/app' },
    { name: 'atlas', path: '/atlas' },
  ],
  models: [],
  accounts: [],
  model: 'sol',
  thinking: 'medium',
  speed: 'standard',
}

const checkout: ProjectCheckout = {
  project: '/atlas',
  current: 'main',
  branches: ['main', 'release'],
  worktrees: [],
}

const typed: NewChatDraft = {
  ...branchChatDraft(null, { project: '/app', branch: 'seed' }),
  existingBranch: null,
  base: 'old-base',
  message: {
    text: 'Review @notes.md now',
    mentions: [{ start: 7, end: 16, target: { _tag: 'File', path: 'notes.md' } }],
  },
}

const props = {
  project: '/atlas',
  live: true,
  skillsInSlashMenu: true,
  models: noModelPreferences,
}

test('opens a branch chat with the typed text and submits a branch the list lacks', () => {
  const repository = { owner: 'contributor', name: 'atlas' }
  const draft = branchChatDraft(typed, { project: '/atlas', branch: 'contributor/fix', repository })

  const story = Story.start(NewChatNoDeps, { ...props, draft })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .send(NewChatMessage.SubmittedDraft({ newInputId: InputId.make('branch') }))
    .expectExact(CreateThread)

  const request = story.pending.at(-1)?.command.args

  expect(request).toMatchObject({
    text: 'Review @notes.md now',
    project: '/atlas',
    checkout: { _tag: 'BranchWorktree', branch: 'contributor/fix', repository },
  })

  expect(request).not.toHaveProperty('mentions')
})

test('keeps the branch choice until the existing menu picks another one', () => {
  const draft = branchChatDraft(null, { project: '/atlas', branch: 'contributor/fix' })

  expect(newChatDraft(draft, '/atlas')).toEqual(draft)

  HtmlScene.start(NewChatNoDeps, { ...props, draft })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)
    .expectMount(
      ChipEditor({ value: draft.message, readOnly: false, acceptsImages: false, autofocus: true }),
    )
    .expect(HtmlLocator.role('combobox', { name: 'Choose branch: contributor/fix' }))
    .toExist()
    .childEmit(Combobox, 'branch', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))
    .childEmit(
      Combobox,
      'branch',
      ComboboxEvents.Picked({ value: 'worktree:new', reason: 'item-press' }),
    )
    .emitted(NewChatEvents.ChangedDraft({ draft: null }))
    .expect(HtmlLocator.role('combobox', { name: 'Choose branch: main' }))
    .toExist()
})

test('says that a branch the project folder has runs in the current checkout', () => {
  const draft = branchChatDraft(null, { project: '/atlas', branch: 'release' })
  const control = HtmlLocator.role('combobox', { name: 'Choose branch: release' })

  const chat = (current: string) =>
    HtmlScene.start(NewChatNoDeps, { ...props, draft })
      .loaded('newChat', choices)
      .loaded('checkout', { ...checkout, current })
      .expectMount(
        ChipEditor({
          value: draft.message,
          readOnly: false,
          acceptsImages: false,
          autofocus: true,
        }),
      )
      .expect(control)

  chat('release').toHaveText(/current checkout/)

  chat('main').toHaveText(/worktree/)
})

const stored = {
  project: '/atlas',
  base: null,
  newWorktree: true,
  branchName: null,
  worktree: null,
  message: { text: 'Older draft', mentions: [] },
  version: '1',
}

const loaded = (saved: unknown) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set(newChatDraftKey, JSON.stringify(saved))

    return yield* loadNewChatDraft
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

test('restores a saved branch choice and reads drafts saved without one', async () => {
  const saved = {
    branch: 'contributor/fix',
    repository: { owner: 'contributor', name: 'atlas' },
  }

  expect(await loaded({ ...stored, existingBranch: saved })).toHaveProperty('existingBranch', saved)

  expect(await loaded(stored)).toMatchObject({
    existingBranch: null,
    message: { text: 'Older draft' },
  })
})
