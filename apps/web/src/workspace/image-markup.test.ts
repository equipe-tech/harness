import { expect, test } from 'bun:test'

import {
  erasedMark,
  finishedStroke,
  MarkupStroke,
  openedLabel,
  startedDrawing,
  undoneMarkup,
} from './image-markup.ts'
import { exportEdges } from './markup-export.ts'
import { arrowPath } from './markup-stroke.ts'
import { shortcutLetter } from './shortcut-letter.ts'
import { textDirection } from './text-direction.ts'

const stroke = MarkupStroke.Draw({
  color: '#ef4444',
  width: 4,
  path: 'M 10 10 L 90 90',
  bounds: { x: 10, y: 10, width: 80, height: 80 },
})

const arrow = MarkupStroke.Arrow({ color: '#ef4444', width: 4, path: 'M 10 10 L 90 90' })

const drawing = finishedStroke(
  finishedStroke(startedDrawing(new File([], 'shot.png')), stroke),
  arrow,
)

const marks = ({ marks: shown }: typeof drawing) => shown.map(({ _tag }) => _tag)

test('the eraser takes a stroke inside its bounds and an arrow only on its line', () => {
  const point = { x: 50, y: 20 }

  expect(marks(erasedMark(drawing, point, null))).toEqual(['Arrow'])

  expect(marks(erasedMark(drawing, point, 1))).toEqual(['Draw'])

  expect(erasedMark(drawing, { x: 200, y: 200 }, null)).toBe(drawing)
})

test('undo restores erased marks and closes an open label before it takes a mark', () => {
  const erased = erasedMark(drawing, { x: 50, y: 20 }, null)

  expect(marks(undoneMarkup(erased))).toEqual(['Draw', 'Arrow'])

  const labelled = undoneMarkup(openedLabel(drawing, { x: 5, y: 5 }, 1))

  expect(labelled.label).toBeNull()

  expect(marks(labelled)).toEqual(['Draw', 'Arrow'])

  expect(marks(undoneMarkup(labelled))).toEqual(['Draw'])
})

test('an arrow stops at the edge of the image and a press without a drag leaves none', () => {
  const image = { width: 100, height: 100 }

  expect(arrowPath({ x: 50, y: 50 }, { x: 250, y: 50 }, 4, image)).toStartWith(
    'M 50 50 L 100 50 M ',
  )

  expect(arrowPath({ x: 50, y: 50 }, { x: 52, y: 50 }, 4, image)).toBeUndefined()
})

test('an export over the limit shrinks from its own size down past 2000 pixels', () => {
  expect(exportEdges(8000)).toEqual([8000, 6000, 4400, 2000, 1500, 1100])

  expect(exportEdges(800)).toEqual([800, 600, 440])
})

test('a shortcut reads a letter without a Latin form by its key and leaves other layouts', () => {
  expect(shortcutLetter({ key: 'о', code: 'KeyJ' })).toBe('j')

  expect(shortcutLetter({ key: 'ξ', code: 'KeyJ' })).toBe('j')

  expect(shortcutLetter({ key: 'h', code: 'KeyJ' })).toBe('h')

  expect(shortcutLetter({ key: 'J', code: 'KeyJ' })).toBe('j')

  expect(
    shortcutLetter({ key: 'ę', code: 'KeyE', getModifierState: (key) => key === 'AltGraph' }),
  ).toBeUndefined()
})

test('a label follows its main language, not its first word', () => {
  expect(textDirection('Button هنا لا يعمل')).toBe('rtl')

  expect(textDirection('The label هنا is wrong')).toBe('ltr')

  expect(textDirection('123')).toBeUndefined()
})
