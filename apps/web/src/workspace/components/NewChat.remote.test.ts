import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Combobox, ComboboxEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { blankNewChatDraft } from '../new-chat-draft.ts'
import type { NewChatDraft } from '../new-chat-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { FitComposerContext } from './ComposerContext.ts'
import { atlasCheckout, atlasChoices, newChatEditor, newChatProps } from './NewChat.test-utils.ts'
import { CreateThread, NewChatNoDeps } from './NewChat.ts'

const draft: NewChatDraft = {
  ...blankNewChatDraft,
  project: '/atlas',
  message: { text: 'Review changes', mentions: [] },
  base: 'release',
  branchName: 'feature/login',
  settings: { model: 'sol', thinking: 'low', speed: 'standard', account: 'work' },
}

const props = { ...newChatProps, project: '/atlas', draft, remote: true }
const origin = { owner: 'team', name: 'atlas' }
const checkout = { ...atlasCheckout, remoteProject: origin }
const submitted = NewChatMessage.SubmittedDraft({ newInputId: InputId.make('remote') })

const started = (offline: boolean) =>
  Story.start(NewChatNoDeps, { ...props, offline }).loaded('newChat', atlasChoices)

test('a remote chat starts only from origin/next, whatever local checkout and account the draft kept', () => {
  const story = started(false)
    .loaded('checkout', checkout)
    .send(submitted)
    .expectExact(CreateThread)

  const args = story.pending.at(-1)?.command.args

  expect(args).toMatchObject({
    project: '/atlas',
    remoteProject: origin,
    background: true,
    checkout: {
      _tag: 'NewWorktree',
      base: 'next',
      fromRemote: true,
      source: { remote: 'origin', branch: 'next' },
    },
  })

  expect(args).not.toHaveProperty('checkout.name')

  expect(args).not.toHaveProperty('account')
})

test('a remote chat sends nothing while the node is offline or the project has no GitHub origin', () => {
  started(true).loaded('checkout', checkout).send(submitted).expectNone()

  started(false).loaded('checkout', atlasCheckout).send(submitted).expectNone()
})

test('a remote chat offers a repository to prepare and no branch or folder choice', () => {
  HtmlScene.start(NewChatNoDeps, { ...props, offline: false })
    .loaded('newChat', atlasChoices)
    .loaded('checkout', checkout)
    .mounted(FitComposerContext)
    .expectMount(newChatEditor(draft.message, draft))
    .expect(HtmlLocator.role('combobox', { name: /release|main/ }))
    .toBeAbsent()
    .childEmit(Combobox, 'project', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))
    .expect(HtmlLocator.role('option', { name: 'Add project' }))
    .toBeAbsent()
    .expect(HtmlLocator.role('option', { name: 'Prepare repository' }))
    .toExist()
})
