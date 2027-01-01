import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread as CreateThreadRequest } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Combobox, ComboboxEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { NewChatEvents } from '../new-chat-definition.ts'
import { blankNewChatDraft } from '../new-chat-draft.ts'
import type { NewChatDraft } from '../new-chat-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { FitComposerContext } from './ComposerContext.ts'
import {
  atlasCheckout,
  atlasChoices,
  fixtureCheckout,
  fixtureChoices,
  newChatEditor,
  newChatProps,
} from './NewChat.test-utils.ts'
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

const send = HtmlLocator.role('button', { name: 'Send message' })
const field = HtmlLocator.role('textbox', { name: 'Message draft' })

const waiting = (offline: boolean) => HtmlScene.start(NewChatNoDeps, { ...props, offline })

test('a node without a project list keeps its draft editable and sends nothing', () => {
  const unloaded = [
    (scene: ReturnType<typeof waiting>) => scene.keepPending('newChat'),
    (scene: ReturnType<typeof waiting>) =>
      scene.loadFailed('newChat', new WorkspaceError({ reason: 'Unavailable' })),
  ]

  for (const offline of [true, false]) {
    for (const settle of unloaded) {
      settle(waiting(offline))
        .mounted(FitComposerContext)
        .expectMount(newChatEditor(draft.message, draft))
        .expect(send)
        .toBeDisabled()
        .expect(HtmlLocator.role('combobox'))
        .toBeAbsent()
        .keydown(field, 'Enter')
        .expectIgnored()
        .expectNone()
    }
  }
})

test('an explicit project or model choice is reported even when no draft exists', () => {
  const settings = { model: 'sol', thinking: 'high', speed: 'standard' } as const

  const story = Story.start(NewChatNoDeps, { ...newChatProps, draft: null, remote: true })
    .loaded('newChat', fixtureChoices)
    .loaded('checkout', { ...fixtureCheckout, remoteProject: origin })

  story
    .send(NewChatMessage.PickedProject({ value: null }))
    .send(NewChatMessage.RequestedOpenMenu({ menu: 'Project' }))
    .expectNone()

  story
    .send(NewChatMessage.PickedProject({ value: 'project:/fixture' }))
    .emitted(NewChatEvents.ChangedDestination())
    .send(NewChatMessage.PickedModelSettings({ settings }))
    .emitted(NewChatEvents.ChangedDestination())
})

test('a grouped remote chat asks to recover only when it repeats the unconfirmed start', () => {
  const grouped = { ...draft, group: 'release' }

  const member = {
    id: ThreadId.make('member'),
    project: '/atlas',
    projectName: 'atlas',
    title: 'Release',
    provider: 'Codex',
    status: 'Idle',
    lastActivityAt: null,
    group: { id: 'release', name: 'Release' },
  } as const

  const submit = (submitted: CreateThreadRequest | null, text: string, recover: boolean) => {
    const inputId = InputId.make(`input-${text}`)

    const story = Story.start(NewChatNoDeps, {
      ...props,
      draft: { ...grouped, submitted, message: { text, mentions: [] } },
    })
      .loaded('newChat', atlasChoices)
      .loaded('workspace', { preview: false, threads: [member] })
      .loaded('checkout', checkout)
      .send(NewChatMessage.SubmittedDraft({ newInputId: inputId }))

    const { submitted: request, starting } = story.model

    if (request === null || starting === null) {
      throw new Error('The chat was not submitted')
    }

    story.emitted(
      NewChatEvents.Submitted({
        inputId: request.inputId,
        request,
        starting,
        ...(recover && { recover }),
      }),
    )

    return request
  }

  const first = submit(null, 'Review changes', false)

  expect(submit(first, 'Review changes', true).inputId).toBe(first.inputId)

  submit(first, 'Another message', false)
})

const unconfirmed: CreateThreadRequest = {
  inputId: InputId.make('unconfirmed'),
  text: 'Review changes',
  project: '/atlas',
  remoteProject: origin,
  background: true,
  checkout: {
    _tag: 'NewWorktree',
    base: 'next',
    fromRemote: true,
    source: { remote: 'origin', branch: 'next' },
  },
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

const attachmentIds = [AttachmentId.make('a'.repeat(64)), AttachmentId.make('b'.repeat(64))]

const reopened = (
  changes: Partial<CreateThreadRequest>,
  { restored = true, error }: { restored?: boolean; error?: WorkspaceError['reason'] } = {},
) => {
  const request = { ...unconfirmed, ...changes }

  return HtmlScene.start(NewChatNoDeps, {
    ...props,
    offline: false,
    draft: {
      ...draft,
      message: { text: request.text, mentions: [] },
      submitted: request,
      ...(restored && { restored }),
    },
    ...(error && { error }),
  })
    .loaded('newChat', atlasChoices)
    .loaded('checkout', checkout)
    .expect(HtmlLocator.role('alert'))
}

test('a reopened start says that it may exist and names the images that it cannot show', () => {
  const mayExist =
    'This chat may have already started. Send checks first and repeats it only if it did not.'

  const images =
    'This message includes 2 images not shown here. If you change it, Send starts a new chat without those images.'

  reopened({}).toHaveText(`${mayExist} If you change it, Send starts a new chat.`)

  reopened({ attachmentIds }).toHaveText(`${mayExist} ${images}`)

  reopened({ text: '', attachmentIds }).toHaveText(`${mayExist} ${images}`)

  reopened({ text: '', attachmentIds: attachmentIds.slice(1) }).toHaveText(
    `${mayExist} This message includes 1 image not shown here. If you change it, Send starts a new chat without that image.`,
  )

  reopened({ attachmentIds }, { error: 'RemoteBranchMissing' }).toHaveText(
    `The origin has no next branch. Push it, then try again. ${images}`,
  )

  reopened({ attachmentIds }, { restored: false }).toBeAbsent()
})
