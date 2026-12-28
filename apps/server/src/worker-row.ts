type RelatedRow = {
  readonly coordinator: string | null
  readonly sideAccess?: string | null
}

export const isWorkerRow = ({ coordinator, sideAccess }: RelatedRow) =>
  coordinator !== null && typeof sideAccess !== 'string'
