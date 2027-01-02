import type { ThreadId } from '@harness/contracts/ids'

import type { H } from '../../app-sheet.ts'
import type { BoardPeople } from '../board-rows.ts'
import type { OpenedBoard } from '../services/BoardWatch.ts'
import { boardPerson } from './BoardPerson.ts'

type Guarantee = NonNullable<OpenedBoard['guarantee']>

const statuses: Record<Guarantee['status'], string> = {
  Working: 'Not ready for review',
  Ready: 'Ready for review',
  Sealed: 'Reviewed',
}

export const boardGuarantee = (
  h: H,
  { criteria, reviewer, status }: Guarantee,
  people: BoardPeople,
  selected: ThreadId | null,
) =>
  h.section
    .key('guarantee')
    .class('board-guarantee')
    .attr('aria-label', 'Guaranteed result')
    .children(
      h.h3.class('board-label').children(`Guaranteed result · ${statuses[status]}`),
      h.p.children(criteria),
      h.p
        .class('board-note board-reviewer')
        .children(
          reviewer === null
            ? 'No reviewer'
            : ['Reviewer: ', boardPerson(h, 'reviewer', reviewer, people, selected)],
        ),
    )
