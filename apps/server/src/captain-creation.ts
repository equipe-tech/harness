import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'

import type { CheckoutAccess } from './checkout-access.ts'
import { placementError } from './thread-startup.ts'

export const saveCaptainPlacement = (
  catalog: ThreadCatalog['Service'],
  checkout: CheckoutAccess,
  request: Parameters<ThreadCatalog['Service']['captain']['appoint']>[0],
) =>
  checkout.use(request.cwd).pipe(
    Effect.andThen(catalog.captain.appoint(request)),
    Effect.mapError((error) => (error instanceof WorkspaceError ? error : placementError(error))),
  )
