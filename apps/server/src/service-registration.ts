import { Effect } from 'effect'

import { inspectUserFile } from './private-file.ts'
import { ServiceError } from './service-manager.ts'

export const prepareRegistration = (file: string, install: boolean) =>
  inspectUserFile(file, install).pipe(
    Effect.catchTag('UntrustedServerFile', ({ path }) =>
      Effect.fail(
        new ServiceError({
          message: `Unsafe Harness service registration path: ${JSON.stringify(path)}.`,
        }),
      ),
    ),
    Effect.asVoid,
  )
