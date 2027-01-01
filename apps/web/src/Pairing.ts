import {
  environmentHeader,
  legacyWorkspaceScopeHeader,
  WorkspaceEnvironment,
} from '@harness/contracts/workspace-environment'
import { workspaceScopeHeader } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { storeAccess } from './Access.ts'
import { newChatDraftKey } from './workspace/saved-drafts.ts'

const explain = (status: HTMLElement, ...content: ReadonlyArray<Node | string>) => {
  status.replaceChildren(...content)

  status.hidden = false
}

const command = () => {
  const code = document.createElement('code')

  code.textContent = 'harness open'

  return code
}

export const pairBrowser = (status: HTMLElement) => {
  const token = new URLSearchParams(location.hash.slice(1)).get('token') ?? ''

  history.replaceState(null, '', location.pathname)

  fetch('/session', { method: 'POST', body: token, redirect: 'error' })
    .then(async (response) => {
      const workspace = response.headers.get(workspaceScopeHeader)

      if (!response.ok || !workspace) {
        return
      }

      const session = await response.text()

      const descriptor = response.headers.get(environmentHeader)

      const environment =
        descriptor === null
          ? undefined
          : Schema.decodeSync(Schema.fromJsonString(WorkspaceEnvironment))(descriptor)

      const legacy = response.headers.get(legacyWorkspaceScopeHeader)
      const save = () => storeAccess(session, workspace, environment, legacy)

      if (navigator.locks) {
        await navigator.locks.request(newChatDraftKey, save)
      } else {
        save()
      }

      return true
    })
    .then(
      (paired) => {
        if (paired) {
          location.replace('/')
        } else {
          explain(
            status,
            'This link expired or was already used. Run ',
            command(),
            ' in a terminal for a new link.',
          )
        }
      },
      () => explain(status, 'Could not reach Harness.'),
    )
}
