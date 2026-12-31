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
    .then(async (response) => ({ response, session: await response.text() }))
    .then(
      ({ response, session }) => {
        const workspace = response.headers.get(workspaceScopeHeader)

        if (response.ok && workspace) {
          storeAccess(session, workspace)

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
