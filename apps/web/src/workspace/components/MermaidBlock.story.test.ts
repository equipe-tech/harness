import { expect, test } from 'bun:test'

import { Story } from 'effect/ui/testing'

import { ExportDiagram, MermaidBlock, MermaidBlockMessage } from './MermaidBlock.ts'

const props = { block: '0:0', code: 'graph LR\n A --> B' }
const image = { file: new Blob(['dark']), alt: 'Flowchart', ratio: 2 }

const exportingPng = () =>
  Story.start(MermaidBlock, props)
    .send(MermaidBlockMessage.RenderedDiagram({ ...props, image }))
    .send(MermaidBlockMessage.ClickedExport({ format: 'PNG' }))
    .keepPending(ExportDiagram)

test('keeps a single PNG export pending through a theme redraw and reports its failure', () => {
  const story = exportingPng()
  const light = { ...image, file: new Blob(['light']) }

  story
    .send(MermaidBlockMessage.RenderedDiagram({ ...props, image: light }))
    .send(MermaidBlockMessage.ClickedExport({ format: 'SVG' }))

  expect(story.model.drawing?.image?.file).toBe(light.file)

  expect(story.model.download).toBe('PNG')

  story.expectExact(ExportDiagram).resolve(ExportDiagram, false)

  expect(story.model.download).toBe('Failed')
})

test('ignores the previous source export settling during a new export', () => {
  const next = { ...props, code: 'graph LR\n B --> C' }

  const story = exportingPng()
    .props(next)
    .send(MermaidBlockMessage.RenderedDiagram({ ...next, image }))
    .send(MermaidBlockMessage.ClickedExport({ format: 'SVG' }))
    .keepPending(ExportDiagram.make({ file: image.file, format: 'SVG' }))

  story.resolve(ExportDiagram.make({ file: image.file, format: 'PNG' }), false)

  expect(story.model.download).toBe('SVG')

  story.resolve(ExportDiagram, true)

  expect(story.model.download).toBe('Idle')
})
