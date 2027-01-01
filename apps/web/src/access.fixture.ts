import {
  environmentHeader,
  legacyWorkspaceScopeHeader,
} from '@harness/contracts/workspace-environment'
import { workspaceScopeHeader } from '@harness/contracts/workspace-rpc'

export const pairedEnvironment = {
  id: 'fa97dbd0-644e-43f5-8b30-59cf46000852',
  protocol: 1,
  capabilities: { commands: true, uploads: true, live: true },
}

export const pairingResponse = async (request: Request) => {
  const code = await request.text()

  if (code === 'upgrade') {
    return new Response('1893456000000.v1.' + 'b'.repeat(43), {
      headers: {
        [workspaceScopeHeader]: 'bound',
        [environmentHeader]: JSON.stringify(pairedEnvironment),
        [legacyWorkspaceScopeHeader]: 'legacy',
      },
    })
  }

  return new Response('broken', {
    status: code === 'used' ? 401 : 200,
    headers: { 'Content-Encoding': 'gzip', [workspaceScopeHeader]: 'workspace-a' },
  })
}
