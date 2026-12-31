import { workspaceScopeHeader } from '@harness/contracts/workspace-rpc'

import { storeAccess } from './Access.ts'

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

      return response.ok && workspace ? { session: await response.text(), workspace } : undefined
    })
    .then(
      (access) => {
        if (access) {
          storeAccess(access.session, access.workspace)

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
