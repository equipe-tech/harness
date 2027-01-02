import type { Renderer } from 'effect/ui'
import { Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { makeRadioGroup, makeToggleGroup } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { FocusField, inputClass } from '#components/Input'
import { styleVariables } from '#components/StyleVariables'

import { MarkupColor, markupColors, MarkupTool } from '../image-markup.ts'
import type { Drawing, Mark, MarkupStroke } from '../image-markup.ts'
import {
  labelDirection,
  labelFamily,
  labelOutline,
  labelOutlineWidth,
  labelWeight,
} from '../markup-label.ts'
import type { MarkupLabel } from '../markup-label.ts'
import type { MarkupSize } from '../markup-stroke.ts'
import { MarkupImage, MarkupKeys, MarkupSurface } from '../markup-surface.ts'
import { textDirection } from '../text-direction.ts'

type Press = {
  readonly x: number
  readonly y: number
  readonly scale: number
  readonly arrow: number | null
}

type MarkupActions<M> = {
  readonly measured: (size: MarkupSize) => M
  readonly tool: (tool: MarkupTool) => M
  readonly color: (color: MarkupColor) => M
  readonly pressed: (press: Press) => M
  readonly started: M
  readonly finished: (finished: { readonly stroke: MarkupStroke | null }) => M
  readonly edited: (text: string) => M
  readonly entered: M
  readonly undo: M
  readonly done: M
  readonly cancelled: M
}

const ToolGroup = makeToggleGroup({ value: MarkupTool })
const ColorGroup = makeRadioGroup({ value: MarkupColor })

const toolLooks = {
  Draw: { hint: 'Draw freehand', letter: 'D', name: 'pen' },
  Arrow: { hint: 'Draw an arrow', letter: 'A', name: 'outgoing' },
  Text: { hint: 'Add a text label', letter: 'T', name: 'text' },
  Erase: { hint: 'Erase a stroke', letter: 'E', name: 'eraser' },
} satisfies Record<
  MarkupTool,
  { readonly hint: string; readonly letter: string; readonly name: IconName }
>

const control = buttonClass({ variant: 'ghost', size: 'xs' })

const toolPicker = <M>(h: Html.H<M>, { tool }: Drawing, picked: (tool: MarkupTool) => M) =>
  ToolGroup(h, {
    key: 'tools',
    props: { value: [tool], items: MarkupTool.literals.map((value) => ({ value })) },
    onEmit: ({ value: [next] }) => (next === undefined ? undefined : picked(next)),
    view: (group) =>
      group.root(h.div.class('markup-tools').attr('aria-label', 'Drawing tool')).children(
        MarkupTool.literals.map((value) => {
          const { hint, letter, name } = toolLooks[value]

          return group
            .item({
              element: h.button
                .key(value)
                .class(control)
                .attrs({ type: 'button', 'aria-keyshortcuts': letter, ...namedHint(hint) }),
              value,
            })
            .children(icon(h, name), h.span.class('markup-tool-name').children(value))
        }),
      ),
  })

const colorPicker = <M>(h: Html.H<M>, { color }: Drawing, picked: (color: MarkupColor) => M) =>
  ColorGroup(h, {
    key: 'colors',
    props: { value: color, items: MarkupColor.literals.map((value) => ({ value })) },
    onEmit: { Picked: ({ value }) => picked(value) },
    view: (group) =>
      group.root(h.div.class('markup-colors').attr('aria-label', 'Stroke color')).children(
        MarkupColor.literals.map((value) =>
          group
            .radio({
              element: h.button
                .key(value)
                .class('markup-color')
                .attrs({ type: 'button', ...namedHint(value) }),
              value,
            })
            .children(
              h.svg
                .attrs({ viewBox: '0 0 16 16', 'aria-hidden': 'true' })
                .children(
                  h.circle.attrs({ cx: '8', cy: '8', r: '7.5', fill: markupColors[value] }),
                ),
            ),
        ),
      ),
  })

const toolbar = <M>(
  h: Html.H<M>,
  drawing: Drawing,
  doneButton: Renderer.Ref<HTMLButtonElement>,
  actions: MarkupActions<M>,
) => {
  const saving = drawing.save !== null

  return h.div.class('markup-toolbar').children(
    toolPicker(h, drawing, actions.tool),
    colorPicker(h, drawing, actions.color),
    h.button
      .class(control)
      .attrs({
        type: 'button',
        'aria-keyshortcuts': 'Meta+Z Control+Z',
        ...namedHint('Undo'),
      })
      .disabled(saving || (drawing.label === null && drawing.history.length === 0))
      .on('click', actions.undo)
      .children(icon(h, 'undo'), h.span.class('markup-tool-name').children('Undo')),
    h.button
      .ref(doneButton)
      .class(buttonClass({ size: 'xs' }))
      .attrs({ type: 'button', 'aria-busy': saving ? 'true' : undefined })
      .disabled(saving)
      .on('click', actions.done)
      .children('Done'),
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }), 'markup-cancel')
      .attrs({ type: 'button', ...namedHint('Cancel drawing') })
      .on('click', actions.cancelled)
      .children(icon(h, 'close')),
  )
}

const labelText = <M>(h: Html.H<M>, key: string, label: MarkupLabel) => {
  const direction = labelDirection(label.text)

  return h.svgText
    .key(key)
    .attrs({
      x: String(label.x),
      y: String(label.y),
      fill: label.color,
      stroke: labelOutline(label.color),
      'stroke-width': String(labelOutlineWidth(label.size)),
      'font-family': labelFamily,
      'font-weight': String(labelWeight),
      'font-size': String(label.size),
      direction,
      'text-anchor': direction === 'rtl' ? 'end' : 'start',
    })
    .children(label.text)
}

const markView = <M>(h: Html.H<M>, mark: Mark) => {
  const key = String(mark.id)

  return mark._tag === 'Text'
    ? labelText(h, key, mark)
    : h.path.key(key).attrs({
        d: mark.path,
        stroke: mark.color,
        'stroke-width': String(mark.width),
        'data-arrow': mark._tag === 'Arrow' ? key : undefined,
      })
}

const surface = <M>(
  h: Html.H<M>,
  drawing: Drawing,
  { width, height }: MarkupSize,
  actions: MarkupActions<M>,
) =>
  h.svg
    .key('surface')
    .class('markup-surface')
    .attrs({
      viewBox: `0 0 ${width} ${height}`,
      preserveAspectRatio: 'none',
      fill: 'none',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      role: 'img',
      'aria-label': `Draw on ${drawing.file.name}`,
      'data-tool': drawing.tool,
    })
    .onMount(
      MarkupSurface({
        tool: drawing.tool,
        color: drawing.color,
        saving: drawing.save !== null,
        revision: drawing.next,
      }).pipe(
        Mount.map((event) => {
          switch (event._tag) {
            case 'Pressed':
              return actions.pressed(event)
            case 'Started':
              return actions.started
            default:
              return actions.finished(event)
          }
        }),
      ),
    )
    .children(
      drawing.marks.map((mark) => markView(h, mark)),
      drawing.label?.placed && labelText(h, 'label', drawing.label.placed),
      h.g.key('live').attr('data-live-stroke', ''),
    )

const LabelPosition = styleVariables('LabelPosition')
const ImageFit = styleVariables('ImageFit')

const labelField = <M>(
  h: Html.H<M>,
  { label, labels, save }: Drawing,
  { width, height }: MarkupSize,
  actions: MarkupActions<M>,
) =>
  label !== null &&
  h.div
    .key(`label-${labels}`)
    .class('markup-label')
    .attr('data-above', label.anchor.y > height / 2 ? '' : undefined)
    .onMount(
      LabelPosition({
        variables: {
          '--label-x': `${(label.anchor.x / width) * 100}%`,
          '--label-y': `${(label.anchor.y / height) * 100}%`,
        },
      }),
    )
    .children(
      h.input
        .class(inputClass({ size: 'sm' }))
        .attrs({
          'aria-label': 'Text label',
          placeholder: 'Text label',
          autocomplete: 'off',
          dir: textDirection(label.text),
        })
        .value(label.text)
        .disabled(save !== null)
        .onMount(FocusField())
        .on('input', ({ value }) => actions.edited(value))
        .on(
          'keydown',
          ({ key, composing }) => (key === 'Enter' && !composing ? actions.entered : undefined),
          { preventDefault: true },
        ),
    )

export const markupView = <M>(
  h: Html.H<M>,
  drawing: Drawing,
  doneButton: Renderer.Ref<HTMLButtonElement>,
  actions: MarkupActions<M>,
) => {
  const { file, size } = drawing

  return h.div
    .key('markup')
    .class('markup')
    .attr('data-measured', size === null ? undefined : '')
    .onMount(
      MarkupKeys().pipe(
        Mount.map((key) => {
          switch (key._tag) {
            case 'Undo':
              return actions.undo
            case 'Done':
              return actions.done
            default:
              return actions.tool(key.tool)
          }
        }),
      ),
    )
    .children(
      toolbar(h, drawing, doneButton, actions),
      drawing.failed &&
        h.p
          .key('failure')
          .class('markup-failure')
          .attr('role', 'alert')
          .children('The drawing could not be saved. Try again or cancel.'),
      h.div
        .key('stage')
        .class('markup-stage')
        .children(
          h.div
            .class('markup-frame')
            .onMount(
              ImageFit({
                variables:
                  size === null
                    ? {}
                    : {
                        '--natural': `${size.width}px`,
                        '--ratio': String(size.width / size.height),
                      },
              }),
            )
            .children(
              h.img
                .key('image')
                .attrs({ alt: '' })
                .onMount(MarkupImage({ file }).pipe(Mount.map(actions.measured))),
              size !== null && surface(h, drawing, size, actions),
              size !== null && labelField(h, drawing, size, actions),
            ),
        ),
    )
}
