import type { ThreadId } from '@harness/contracts/ids'
import { Cache, Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { readCheckout } from './git-checkout.ts'
import { makeQuotaReader } from './workspace-meters.ts'
import type { MeterSources } from './workspace-meters.ts'

export const makeThreadViewReads = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  sources: MeterSources,
  ids: ReadonlyArray<ThreadId>,
  quotas: boolean,
) {
  const branches =
    ids.length > 1
      ? yield* Cache.make({
          capacity: ids.length,
          lookup: readCheckout,
          requireServicesAt: 'lookup',
        })
      : undefined

  return {
    checkout: branches ? (cwd: string) => Cache.get(branches, cwd) : readCheckout,
    quotaFor: quotas
      ? yield* makeQuotaReader(sql, sources, ids)
      : () => Effect.succeed({ quota: undefined, quotaCheck: undefined }),
  }
})
