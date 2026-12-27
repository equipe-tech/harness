import { test } from 'bun:test'

import type { GitHubCli } from '@harness/contracts/github-connection'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Command, Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { ConnectGitHub, GrantGitHubAccess, UpdateGitHubCli } from '../github-connection.ts'
import { GitHubPageNoDeps } from './GitHubPage.ts'

const outdated = {
  state: 'Outdated',
  version: '2.80.0',
  minimum: '2.81.0',
  latest: '2.108.0',
  homebrew: true,
} as const

const usage = {
  graphql: { limit: 5000, remaining: 4000, resetsAt: 0 },
  rest: { limit: 5000, remaining: 5000, resetsAt: 0 },
}

const page = (cli: GitHubCli) =>
  HtmlScene.start(GitHubPageNoDeps, { live: true }).loaded('cli', cli).loaded('usage', usage)

const current = { ...outdated, state: 'Current', version: '2.108.0' } as const

test('withholds Connect after sign-in until GitHub confirms the active login', () => {
  const connect = HtmlLocator.role('button', { name: 'Connect GitHub' })
  const signedOut = { _tag: 'SignedOut' } as const

  page(current)
    .loaded('github', signedOut)
    .click(connect)
    .next(ConnectGitHub, { _tag: 'SignedIn', login: 'ana' })
    .expect(connect)
    .toBeAbsent()
    .end(ConnectGitHub)
    .loaded('github', signedOut, { waiting: true })
    .expect(connect)
    .toBeAbsent()
    .expect(HtmlLocator.role('status'))
    .toExist()
    .loadFailed('github', new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(connect)
    .toBeAbsent()
})

test('offers Update once for an old gh and keeps the command when Homebrew fails', () => {
  const update = HtmlLocator.role('button', { name: 'Update' })

  page(outdated)
    .loaded('github', { _tag: 'Outdated', version: '2.80.0', minimum: '2.81.0' })
    .expect(Locator.text('Version 2.80.0 is too old. Harness needs 2.81.0 or later.'))
    .toExist()
    .click(update)
    .expect(update)
    .toBeDisabled()
    .fail(UpdateGitHubCli, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(Locator.text('brew upgrade gh'))
    .toExist()
    .expect(update)
    .toBeDisabled(false)
})

const signedIn = {
  _tag: 'SignedIn',
  login: 'ana',
  ready: true,
  missingScopes: ['workflow'],
} as const

test('asks for the missing permission only when gh owns the token', () => {
  const grant = HtmlLocator.role('button', { name: 'Grant GitHub access' })

  page(current)
    .loaded('github', { ...signedIn, tokenVariable: 'GH_TOKEN' })
    .expect(grant)
    .toBeAbsent()
    .loaded('github', signedIn)
    .click(grant)
    .next(GrantGitHubAccess, { _tag: 'SignedIn', login: 'ana' })
    .end(GrantGitHubAccess)
})

const granting = GrantGitHubAccess.make({ login: 'ana' }).pipe(
  Command.match({ onSuccess: () => Component.noop, onFailure: () => Component.noop }),
)

test('retries a failed grant for the same login instead of starting a new sign-in', () => {
  const dialog = HtmlLocator.role('dialog', { name: 'Grant GitHub access' })

  page(current)
    .loaded('github', signedIn)
    .click(HtmlLocator.role('button', { name: 'Grant GitHub access' }))
    .expectExact(granting)
    .fail(GrantGitHubAccess, new WorkspaceError({ reason: 'Unavailable' }))
    .loaded('github', signedIn)
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .click(HtmlLocator.role('button', { name: 'Try again' }))
    .expectExact(granting)
    .next(GrantGitHubAccess, {
      _tag: 'Prompted',
      url: 'https://github.com/login/device',
      code: '85F1-5A78',
    })
    .expect(dialog)
    .toExist()
    .expect(Locator.text('85F1-5A78'))
    .toExist()
    .next(GrantGitHubAccess, { _tag: 'SignedIn', login: 'ana' })
    .end(GrantGitHubAccess)
})
