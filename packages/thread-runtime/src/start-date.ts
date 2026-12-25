import { DateTime, Effect } from 'effect'

export const startDate = DateTime.nowInCurrentZone.pipe(
  DateTime.withCurrentZoneLocal,
  Effect.map(DateTime.formatIsoDate),
)
