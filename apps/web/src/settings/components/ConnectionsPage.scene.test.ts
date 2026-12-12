import { test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { ConnectGitHub } from '../github-connection.ts'
import { ConnectionsPageNoDeps } from './ConnectionsPage.ts'

test('withholds Connect after sign-in until GitHub confirms the active login', () => {
  const connect = HtmlLocator.role('button', { name: 'Connect GitHub' })
  const signedOut = { _tag: 'SignedOut' } as const

  HtmlScene.start(ConnectionsPageNoDeps, { live: true })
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
