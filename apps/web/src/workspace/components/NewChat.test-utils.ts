import type { NewChat, ProjectCheckout } from '@harness/contracts/workspace-rpc'

import { initialCheckoutDefaults } from '../../settings/checkout-defaults.ts'
import { noModelPreferences } from '../../settings/model-preferences.ts'

export const newChatProps = {
  project: null,
  skillsInSlashMenu: true,
  models: noModelPreferences,
  checkoutDefaults: initialCheckoutDefaults,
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
