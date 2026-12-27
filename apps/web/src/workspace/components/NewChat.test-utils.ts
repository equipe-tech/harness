import type { NewChat, ProjectCheckout } from '@harness/contracts/workspace-rpc'

import { noModelPreferences } from '../../settings/model-preferences.ts'
import type { MessageDraft } from '../message-draft.ts'
import { editScope } from '../new-chat-checkout.ts'
import { blankNewChatDraft } from '../new-chat-draft.ts'
import type { NewChatDraft } from '../new-chat-draft.ts'
import { ChipEditor } from './ChipEditor.ts'

export const newChatProps = {
  project: null,
  skillsInSlashMenu: true,
  models: noModelPreferences,
  checkoutDefaults: { newWorktree: true, fromRemote: false },
}

export const fixtureChoices: NewChat = {
  quotas: {},
  host: 'fixture',
  projects: [{ name: 'fixture', path: '/fixture' }],
  models: [
    {
      id: 'sol',
      name: 'Sol',
      provider: 'Codex',
      thinkingLevels: ['low', 'high'],
      speeds: ['standard', 'fast'],
      contextWindow: 500_000,
    },
  ],
  accounts: [],
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

export const fixtureCheckout: ProjectCheckout = {
  project: '/fixture',
  current: null,
  branches: [],
  worktrees: [],
}

export const atlasChoices: NewChat = {
  ...fixtureChoices,
  projects: [
    { name: 'app', path: '/app' },
    { name: 'atlas', path: '/atlas' },
  ],
  models: [],
  thinking: 'medium',
}

export const atlasCheckout: ProjectCheckout = {
  project: '/atlas',
  current: 'main',
  branches: ['main', 'release'],
  worktrees: [],
}

const fixtureDraft = { ...blankNewChatDraft, project: '/fixture', newWorktree: true }

export const newChatEditor = (
  value: MessageDraft,
  target: NewChatDraft = fixtureDraft,
  acceptsImages = false,
) =>
  ChipEditor({
    value,
    readOnly: false,
    acceptsImages,
    historyScope: editScope(target.project ?? undefined, target),
    autofocus: true,
  })
