import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import type { NewChat, ProjectCheckout } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { DraftImage, ImageKey } from '../attachment-draft.ts'
import { blankNewChatDraft } from '../new-chat-draft.ts'
import type { NewChatDraft } from '../new-chat-draft.ts'
import { NewChatMessage } from '../new-chat-state.ts'
import { FitComposerContext } from './ComposerContext.ts'
import { atlasCheckout, atlasChoices, newChatEditor, newChatProps } from './NewChat.test-utils.ts'
import { CreateThread, NewChatNoDeps } from './NewChat.ts'

const offered = { thinkingLevels: ['low', 'high'], speeds: ['standard', 'fast'] }

const choices: NewChat = {
  ...atlasChoices,
  models: [
    { id: 'sol', name: 'Sol', provider: 'Codex', imageInput: true, ...offered },
    { id: 'luna', name: 'Luna', provider: 'Codex', ...offered },
    { id: 'opus', name: 'Opus', provider: 'Claude', imageInput: true, ...offered },
  ],
  accounts: [{ id: 'work', provider: 'Codex', label: 'Work' }],
  thinking: 'low',
}

const mention = {
  start: 7,
  end: 13,
  target: { _tag: 'Skill', name: 'audit', source: 'Project' },
} as const

const draft: NewChatDraft = {
  ...blankNewChatDraft,
  project: '/atlas',
  message: { text: 'Review the import', mentions: [] },
}

type Setup = {
  readonly draft?: Partial<NewChatDraft>
  readonly checkout?: ProjectCheckout
  readonly usage?: ProviderUsage
}

const opened = ({
  draft: changes,
  checkout = atlasCheckout,
  usage = { accounts: [] },
}: Setup = {}) => {
  const chat = Story.start(NewChatNoDeps, {
    ...newChatProps,
    project: '/atlas',
    draft: { ...draft, ...changes },
  })
    .loaded('newChat', choices)
    .loaded('checkout', checkout)

  return (
    changes?.fanout ? chat : chat.send(NewChatMessage.RequestedOpenMenu({ menu: 'Model' }))
  ).loaded('usage', usage)
}

const add = (model: string) => NewChatMessage.PickedModel({ model, adds: true })
const pick = (model: string) => NewChatMessage.PickedModel({ model })
const submit = (id: string) => NewChatMessage.SubmittedDraft({ newInputId: InputId.make(id) })

type Chat = ReturnType<typeof opened>

const after = (chat: Chat, ...messages: ReadonlyArray<typeof NewChatMessage.Type>): Chat =>
  messages.reduce((story, message) => {
    const [first, ...rest] = story.current.emitted

    return (first === undefined ? story : story.emitted(first, ...rest)).send(message)
  }, chat)

const fanoutOf = (chat: Chat) =>
  chat.current.emitted.flatMap((event) => (event._tag === 'SubmittedFanout' ? [event] : [])).at(-1)

const requestsOf = (chat: Chat) => fanoutOf(chat)?.starts.map(({ request }) => request)

test('starts one request per added model, each with its own settings and new worktree', () => {
  const chat = after(
    opened(),
    add('opus'),
    NewChatMessage.PickedModelSettings({
      settings: { model: 'opus', thinking: 'high', speed: 'fast', account: null },
    }),
    submit('first'),
  ).expectNone()

  const shared = {
    text: 'Review the import',
    project: '/atlas',
    checkout: { _tag: 'NewWorktree', base: 'main' },
  } as const

  expect(requestsOf(chat)).toEqual([
    {
      ...shared,
      inputId: InputId.make('first-0'),
      model: 'sol',
      thinking: 'low',
      speed: 'standard',
    },
    { ...shared, inputId: InputId.make('first-1'), model: 'opus', thinking: 'high', speed: 'fast' },
  ])

  expect(chat.model).toMatchObject({
    message: { text: '' },
    sending: false,
    fanout: { models: [{ model: 'sol' }, { model: 'opus' }], submitted: [] },
  })
})

test('a plain pick and the removal of the second model return to one thread', () => {
  const replaced = after(opened(), add('opus'), pick('luna'), submit('one'))
  const removed = after(opened(), add('opus'), add('opus'), submit('one'))
  const kept = after(opened(), add('sol'), submit('one'))

  const sent = [replaced, removed, kept].map(
    (chat) => chat.expectExact(CreateThread).pending.at(-1)?.command.args,
  )

  expect(sent).toMatchObject([
    { inputId: 'one', model: 'luna' },
    { inputId: 'one', model: 'sol' },
    { inputId: 'one', model: 'sol' },
  ])
})

test('every thread carries the same mentions and images', () => {
  const attachment = {
    id: AttachmentId.make('a'.repeat(64)),
    name: 'flow.png',
    mediaType: 'image/png',
    sha256: 'a'.repeat(64),
    size: 3,
  } as const

  const chat = after(
    opened({
      draft: {
        message: { text: 'Review /audit now', mentions: [mention] },
        images: [
          DraftImage.Uploaded({
            key: ImageKey.make('flow'),
            file: new File(['png'], 'flow.png', { type: 'image/png' }),
            attachment,
          }),
        ],
      },
    }),
    add('opus'),
    submit('rich'),
  )

  const content = {
    text: 'Review /audit now',
    attachmentIds: [attachment.id],
    mentions: [{ start: 7, end: 13, target: { _tag: 'Skill', name: 'audit', source: 'Project' } }],
  }

  expect(requestsOf(chat)).toMatchObject([content, content])

  const refused = after(
    opened({ draft: fanoutOf(chat)?.draft ?? {} }),
    add('luna'),
    submit('refused'),
  )

  expect(fanoutOf(refused)).toBeUndefined()

  expect(refused.model.message.text).toBe('Review /audit now')
})

const signedOut: ProviderUsage = {
  accounts: [
    {
      id: 'work',
      provider: 'Codex',
      label: 'Work',
      windows: [],
      health: { status: 'SignedOut', checkedAt: 0 },
    },
  ],
}

const noClaude: ProviderUsage = {
  accounts: [],
  issues: [{ provider: 'Claude', status: 'SignedOut' }],
}

const plainFolder = { ...atlasCheckout, current: null, branches: [] }
const unborn = { ...atlasCheckout, current: 'main', branches: [] }

test.each<[string, Setup, RegExp]>([
  ['a project that is not a Git repository', { checkout: plainFolder }, /Git project/],
  ['a repository without commits', { checkout: unborn }, /Git project/],
  ['an account that is signed out', { usage: signedOut }, /^Sol needs a Codex account/],
  ['a provider without an account', { usage: noClaude }, /^Opus needs a Claude account/],
])('starts nothing for several models with %s', (_, setup, notice) => {
  const fanout = {
    models: [
      { model: 'sol', thinking: 'low', speed: 'standard' },
      { model: 'opus', thinking: 'low', speed: 'standard' },
    ],
    submitted: [],
  }

  const saved = { ...draft, fanout }

  const view = HtmlScene.start(NewChatNoDeps, { ...newChatProps, project: '/atlas', draft: saved })
    .loaded('newChat', choices)
    .loaded('checkout', setup.checkout ?? atlasCheckout)
    .loaded('usage', setup.usage ?? { accounts: [] })
    .mounted(FitComposerContext)
    .expectMount(newChatEditor(saved.message, saved, true))
    .expect(HtmlLocator.role('alert'))
    .toHaveText(notice)
    .expect(HtmlLocator.role('button', { name: 'Send to 2 models' }))
    .toBeDisabled()
    .keydown(HtmlLocator.role('textbox', { name: 'Message draft' }), 'Enter')
    .expectNone()

  expect(view.current.emitted).toEqual([])
})

test('a used up quota does not stop the other models', () => {
  const resetsAt = Date.UTC(2100, 0, 1)
  const window = { usedPercent: 100, window: '5h', resetsAt, observedAt: 0 } as const

  const chat = after(
    opened({
      usage: {
        accounts: [{ id: 'work', provider: 'Codex', label: 'Work', windows: [window] }],
      },
    }),
    add('opus'),
    submit('limited'),
  )

  expect(requestsOf(chat)?.map(({ model }) => model)).toEqual(['sol', 'opus'])
})

const linked = {
  ...atlasCheckout,
  current: 'release',
  worktrees: [{ path: '/trees/review', name: 'review', branch: 'audit' }],
  branches: ['main', 'release', 'audit'],
  remoteBases: ['main', 'audit'],
}

test.each<[string, Partial<NewChatDraft>, { base: string; fromRemote?: true }]>([
  ['an existing worktree', { worktree: '/trees/review', prefersRemote: true }, { base: 'audit' }],
  ['an existing branch', { existingBranch: { branch: 'audit' } }, { base: 'audit' }],
  ['the current checkout', { newWorktree: false }, { base: 'release' }],
  ['a named worktree', { base: 'main', branchName: 'feature/login' }, { base: 'main' }],
  ['a remote base', { base: 'main', fromRemote: true }, { base: 'main', fromRemote: true }],
])('starts each thread in a new worktree from the branch of %s', (_, target, base) => {
  const chat = after(opened({ draft: target, checkout: linked }), add('opus'), submit('place'))
  const checkout = { _tag: 'NewWorktree', ...base } as const

  expect(requestsOf(chat)?.map((request) => request.checkout)).toEqual([checkout, checkout])
})

test('a missing branch of the chosen worktree blocks the send', () => {
  const chat = after(
    opened({ draft: { worktree: '/trees/gone' }, checkout: linked }),
    add('opus'),
    submit('gone'),
  )

  expect(fanoutOf(chat)).toBeUndefined()
})

test('a retry reuses the input ID of an unchanged request and only of that one', () => {
  const sent = fanoutOf(after(opened(), add('opus'), submit('first')))?.draft ?? {}

  const again = after(opened({ draft: sent }), add('luna'), submit('second'))

  expect(requestsOf(again)?.map(({ inputId }) => inputId)).toEqual([
    InputId.make('first-0'),
    InputId.make('first-1'),
    InputId.make('second-2'),
  ])

  const edited = after(
    opened({ draft: sent }),
    NewChatMessage.EditedDraft({ message: { text: 'Review twice', mentions: [] }, caret: null }),
    submit('third'),
  )

  expect(requestsOf(edited)?.map(({ inputId }) => inputId)).toEqual([
    InputId.make('third-0'),
    InputId.make('third-1'),
  ])
})
