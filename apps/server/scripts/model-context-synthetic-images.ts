import type { InputId } from '@harness/contracts/ids'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import type { Mention } from '@harness/contracts/mention'

import type { SyntheticScenario } from './model-context-synthetic.ts'

const megabyte = 1024 * 1024

const imageRequest = (s: SyntheticScenario, images: ReadonlyArray<InputAttachment>) => {
  const [shown] = images
  const path = s.text.source()
  const text = s.text.prose(s.text.between(120, 500))

  if (shown === undefined) {
    return { text, attachments: images }
  }

  const prefix = `See ${shown.name} and @${path}. `
  const at = prefix.indexOf('@')

  const mentions: ReadonlyArray<Mention> = [
    { start: 4, end: 4 + shown.name.length, target: { _tag: 'Image', attachmentId: shown.id } },
    { start: at, end: at + path.length + 1, target: { _tag: 'File', path } },
  ]

  return { text: `${prefix}${text}`, attachments: images, mentions }
}

const firstRun = (s: SyntheticScenario) => {
  const run = s.run()
  const png = (name: string, size: number) => s.text.attachment(name, 'image/png', size)

  const request = s.queue({
    ...imageRequest(s, [
      png('checkout-layout.png', 3 * megabyte),
      s.text.attachment('receipt.jpeg', 'image/jpeg', 4 * megabyte),
    ]),
    delivery: 'Interrupt',
  })

  const opening = s.open(run, { accept: [request] })

  s.work(opening)

  s.end(opening)

  const yielding = s.open(run)

  const shown = s.exec(yielding, {
    calls: s.workCalls(1),
    ending: 'Yielded',
    images: [png('cell-image-1.png', 600 * 1024)],
  })

  s.end(yielding)

  s.steps(run, 12)

  const collecting = s.open(run)

  s.wait(collecting, shown.cellId, {
    calls: s.workCalls(1),
    ending: 'Completed',
    images: [
      png('cell-image-2.png', 500 * 1024),
      s.text.attachment('cell-image-3.webp', 'image/webp', 700 * 1024),
    ],
  })

  s.end(collecting)

  s.mark()

  const later = s.queue(imageRequest(s, [png('mobile-layout.png', 2 * megabyte)]))

  s.steps(run, 12)

  const large = s.queue({
    ...imageRequest(s, [
      png('dashboard-1.png', 4 * megabyte),
      png('dashboard-2.png', 4 * megabyte),
      s.text.attachment('dashboard-3.gif', 'image/gif', 4 * megabyte),
    ]),
    delivery: 'Interrupt',
  })

  s.mark()

  s.open(run, { accept: [large] })

  s.withhold(run)

  s.mark()

  const resumed = s.open(run)

  s.work(resumed)

  s.end(resumed)

  s.steps(run, 18)

  const showing = s.open(run)

  s.exec(showing, {
    calls: s.workCalls(1),
    ending: 'Completed',
    images: [png('cell-image-4.png', megabyte)],
  })

  s.end(showing)

  s.mark()

  s.steps(run, 9)

  s.open(run)

  s.withhold(run)

  s.mark()

  return { run, later }
}

const secondHalf = (s: SyntheticScenario, run: ReturnType<typeof s.run>, later: InputId) => {
  const resumed = s.open(run)

  s.work(resumed)

  s.end(resumed)

  s.steps(run, 36)

  s.useModel('claude-opus-5-5')

  s.steps(run, 12)

  s.mark()

  s.useModel('gpt-6.3-astra')

  s.steps(run, 24)

  s.finish(run)

  const next = s.run()
  const opening = s.open(next, { accept: [later] })

  s.work(opening)

  s.end(opening)

  for (let index = 0; index < 8; index += 1) {
    const response = s.open(next)

    s.exec(response, {
      calls: s.workCalls(1),
      ending: 'Completed',
      images: [s.text.attachment(`chart-${index}.png`, 'image/png', (300 + index * 100) * 1024)],
    })

    s.end(response)

    s.steps(next, 6)
  }

  s.mark()

  s.finish(next)
}

export const writeImageAttachments = (s: SyntheticScenario) => {
  const { run, later } = firstRun(s)

  secondHalf(s, run, later)
}
