import { Schema } from 'effect'
import type { Html } from 'effect/ui/html'

export const WorkMarkName = Schema.Literals([
  'Command',
  'CommandSession',
  'Read',
  'Edit',
  'Search',
  'Files',
  'Recall',
  'BranchRename',
  'Script',
  'Question',
  'Task',
  'WorkerMessage',
  'Other',
  'Thinking',
  'Writing',
  'Retry',
  'Compaction',
  'Instructions',
  'Waiting',
])

export type WorkMarkName = typeof WorkMarkName.Type

type Phases = ReadonlyArray<number>

const motions = {
  Sweep: [0, 2, 4, 0, 2, 4, 0, 2, 4],
  Rise: [4, 4, 4, 2, 2, 2, 0, 0, 0],
  Orbit: [0, 1, 2, 7, 8, 3, 6, 5, 4],
  Spread: [4, 2, 4, 2, 0, 2, 4, 2, 4],
  Type: [0, 1, 2, 3, 4, 5, 6, 7, 8],
} satisfies Record<string, Phases>

type Look = { readonly shape: string; readonly motion: keyof typeof motions }

const looks: Record<WorkMarkName, Look> = {
  Command: { shape: '#.. .#. #.#', motion: 'Type' },
  CommandSession: { shape: '#.. .#. ###', motion: 'Type' },
  Read: { shape: '### ... ##.', motion: 'Sweep' },
  Edit: { shape: '..# .#. #..', motion: 'Rise' },
  Search: { shape: '##. ##. ..#', motion: 'Sweep' },
  Files: { shape: '#.. ### ###', motion: 'Rise' },
  Recall: { shape: '.## #.# ##.', motion: 'Orbit' },
  BranchRename: { shape: '#.# ##. #..', motion: 'Rise' },
  Script: { shape: '#.# ... #.#', motion: 'Spread' },
  Question: { shape: '### .## .#.', motion: 'Spread' },
  Task: { shape: '.#. ... #.#', motion: 'Spread' },
  WorkerMessage: { shape: '### ### #..', motion: 'Spread' },
  Other: { shape: '.#. ### .#.', motion: 'Spread' },
  Thinking: { shape: '### #.# ###', motion: 'Orbit' },
  Writing: { shape: '### ##. #..', motion: 'Type' },
  Retry: { shape: '### #.. ###', motion: 'Orbit' },
  Compaction: { shape: '... ### ...', motion: 'Rise' },
  Instructions: { shape: '### ##. ###', motion: 'Sweep' },
  Waiting: { shape: '... .#. ...', motion: 'Spread' },
}

const pitch = 4

export const workMark = <M>(h: Html.H<M>, name: WorkMarkName, live = false) => {
  const { shape, motion } = looks[name]
  const lit = shape.replaceAll(' ', '')

  return h.span
    .class('work-mark')
    .attrs({ 'data-mark': name, 'data-live': live ? '' : undefined, 'aria-hidden': 'true' })
    .children(
      h.svg.attr('viewBox', '0 0 11 11').children(
        motions[motion].map((phase, index) =>
          h.rect
            .key(String(index))
            .class(lit[index] === '#' && 'lit')
            .attrs({
              x: String((index % 3) * pitch),
              y: String(Math.floor(index / 3) * pitch),
              width: '3',
              height: '3',
              'data-phase': live ? String(phase) : undefined,
            }),
        ),
      ),
    )
}
