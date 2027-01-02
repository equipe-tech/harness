import type { DocumentBlock } from './cli-protocol.ts'

export const documentBlocks = (data: string): ReadonlyArray<DocumentBlock> =>
  data === ''
    ? []
    : [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }]

export const isDocumentRejection = (reason: string, details: ReadonlyArray<unknown>) =>
  reason === 'InvalidRequest' ||
  (reason === 'StreamFailed' &&
    details.some((detail) => typeof detail === 'string' && /\bpdf\b/iu.test(detail)))
