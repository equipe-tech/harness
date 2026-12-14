import type { SortableListAnnouncement } from 'effect/ui/kit'

export const reorderStatus = (
  announcement: SortableListAnnouncement | undefined,
  items: ReadonlyArray<{ readonly id: string; readonly name: string }>,
) => {
  if (announcement === undefined) {
    return ''
  }

  const name = items.find(({ id }) => id === announcement.id)?.name ?? announcement.id
  const place = `position ${announcement.position} of ${announcement.count}`

  switch (announcement._tag) {
    case 'PickedUp':
      return `${name} picked up at ${place}. Use the arrow keys to move it, then press Enter.`
    case 'Moved':
      return `${name} moved to ${place}.`
    case 'Dropped':
      return `${name} dropped at ${place}.`
    case 'Cancelled':
      return `${name} returned to ${place}.`
  }
}
