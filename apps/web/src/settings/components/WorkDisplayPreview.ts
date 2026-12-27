import type { Html } from 'effect/ui/html'

import type { WorkDisplay } from '../preferences.ts'

type Mark = readonly [
  shape: 'Prompt' | 'Text' | 'Folded' | 'Opened' | 'Step' | 'Activity',
  y: number,
  width: number,
]

const drawings: Record<WorkDisplay, ReadonlyArray<Mark>> = {
  Summary: [
    ['Prompt', 7, 44],
    ['Folded', 26, 58],
    ['Text', 37, 84],
    ['Folded', 48, 36],
    ['Activity', 60, 26],
  ],
  Recent: [
    ['Prompt', 7, 44],
    ['Folded', 22, 58],
    ['Text', 30, 84],
    ['Opened', 38, 36],
    ['Step', 44, 52],
    ['Step', 49, 40],
    ['Step', 54, 60],
    ['Activity', 63, 26],
  ],
  Full: [
    ['Text', 6, 70],
    ['Folded', 14, 40],
    ['Text', 22, 84],
    ['Opened', 30, 36],
    ['Step', 36, 52],
    ['Step', 41, 40],
    ['Step', 46, 60],
    ['Step', 51, 48],
    ['Step', 56, 56],
    ['Activity', 63, 26],
  ],
  Zen: [
    ['Prompt', 7, 44],
    ['Text', 26, 92],
    ['Text', 32, 70],
    ['Activity', 60, 26],
  ],
}

const chevrons = { Folded: 'm1.5 -1 2 2-2 2', Opened: 'm.5 0 2 2 2-2' }

const starts = { Text: 12, Folded: 20, Opened: 20, Step: 26, Activity: 20 }

const mark = <M>(h: Html.H<M>, [shape, y, width]: Mark) => {
  if (shape === 'Prompt') {
    return h.rect
      .class('work-preview-prompt')
      .attrs({ x: String(108 - width), y: String(y), width: String(width), height: '10', rx: '4' })
  }

  return h.g.class(shape === 'Text' ? 'work-preview-text' : 'work-preview-work').children(
    (shape === 'Folded' || shape === 'Opened') && h.path.attr('d', `M12 ${y}${chevrons[shape]}`),
    shape === 'Activity' &&
      h.rect.attrs({ x: '12', y: String(y - 1), width: '4', height: '4', rx: '1' }),
    h.rect.attrs({
      x: String(starts[shape]),
      y: String(y),
      width: String(width),
      height: '2',
      rx: '1',
    }),
  )
}

export const workDisplayPreview = <M>(h: Html.H<M>, display: WorkDisplay) =>
  h.svg
    .class('work-preview')
    .attrs({ viewBox: '0 0 120 72', 'aria-hidden': 'true' })
    .children(drawings[display].map((drawn) => mark(h, drawn)))
