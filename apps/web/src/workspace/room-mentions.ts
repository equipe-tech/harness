import { namedMentionLabel } from '@harness/contracts/mention'
import { roomLimits } from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { threadStatusLabel } from '#components/ThreadStatus'

import { AppMessage } from '../app-state.ts'
import { openDrawer } from './components/ComposerDrawer.ts'
import type { Drawer, DrawerContent } from './components/ComposerDrawer.ts'
import { nameRank } from './mention-catalog.ts'
import { ChipTarget } from './message-draft.ts'
import { foldText } from './palette-ranking.ts'
import { roomRecipients } from './room-draft.ts'
import type { RoomDraft } from './room-panel.ts'

type Message = typeof AppMessage.Type

const rows = (
  key: string,
  members: ReadonlyArray<ThreadSummary>,
  query: string,
): DrawerContent<Message> => {
  const folded = foldText(query)

  const ranked = members
    .flatMap((member) => {
      const rank = nameRank(foldText(member.title), folded)

      return member.starting || rank === undefined ? [] : [{ member, rank }]
    })
    .sort((a, b) => a.rank - b.rank)

  return {
    empty: 'No matching member',
    groups: [
      {
        label: 'Members',
        rows: ranked.map(({ member: { id, title, status } }) => ({
          key: id,
          icon: 'thought',
          label: title,
          description: threadStatusLabel[status],
          picked: AppMessage.PickedRoomMention({
            key,
            label: namedMentionLabel(title),
            target: ChipTarget.Thread({ thread: id }),
          }),
        })),
      },
    ],
  }
}

export const roomDrawer = (
  key: string,
  draft: RoomDraft,
  members: ReadonlyArray<ThreadSummary>,
): Drawer<Message> | undefined => {
  if (draft.trigger._tag !== 'Open' || draft.trigger.character !== '@') {
    return undefined
  }

  const content = (query: string) =>
    roomRecipients(draft.message).size >= roomLimits.mentions
      ? { empty: '8 members is the limit', groups: [] }
      : rows(key, members, query)

  return openDrawer<Message>(
    draft.trigger,
    { '@': content, '/': content, $: content, '#': content },
    (trigger) => ({
      clicked: (choice) =>
        choice._tag === 'PickedRoomMention' ? { ...choice, clicked: true } : choice,
      closed: AppMessage.ClosedRoomDrawer({ key, trigger }),
      highlighted: (row) => AppMessage.HighlightedRoomRow({ key, row, trigger }),
    }),
  )
}
