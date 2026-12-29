import { threadTitleLimit } from '@harness/contracts/workspace-rpc'
import { RadioGroup } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { dialogFrame } from '#components/DialogFrame'
import type { DialogParts } from '#components/DialogFrame'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import {
  categoryGlyphs,
  foundGlyphs,
  GlyphCategory,
  GroupColor,
  lookLabel,
  shownLook,
} from '../group-looks.ts'
import { describedGroup, groupErrorText, validGroupName } from '../sidebar-groups.ts'
import type { DescribedGroup } from '../sidebar-groups.ts'
import { groupMark } from './GroupMark.ts'

const nameField = (h: H, dialog: DialogParts, { name }: DescribedGroup, pending: boolean) =>
  dialog
    .initialFocus(h.input.class(inputClass({ size: 'sm' })))
    .attrs({
      'aria-label': 'Group name',
      placeholder: 'Group name',
      maxlength: String(threadTitleLimit),
      autocomplete: 'off',
    })
    .value(name)
    .disabled(pending)
    .on('input', ({ value }) => AppMessage.EditedGroupTitle({ name: value }))
    .on(
      'keydown',
      ({ key, composing }) =>
        key === 'Enter' && !composing ? AppMessage.SubmittedGroup() : undefined,
      { preventDefault: true },
    )

const plain = 'none'

const colorChoices = (h: H, { look }: DescribedGroup, pending: boolean) => {
  const choices = [plain, ...GroupColor.literals]

  return RadioGroup(h, {
    key: 'group-color',
    props: {
      value: shownLook(look).color ?? plain,
      items: choices.map((value) => ({ value })),
      disabled: pending,
    },
    onEmit: {
      Picked: ({ value }) =>
        AppMessage.PickedGroupColor({
          color: GroupColor.literals.find((color) => color === value) ?? null,
        }),
    },
    view: (radios) =>
      radios.root(h.div.class('group-colors').attr('aria-label', 'Icon color')).children(
        choices.map((value) => {
          const label = value === plain ? 'No color' : lookLabel(value)

          return radios
            .radio({ element: h.button.key(value).attr('type', 'button'), value })
            .class('group-color')
            .attrs({
              'aria-label': label,
              title: label,
              'data-group-color': value === plain ? undefined : value,
            })
        }),
      ),
  })
}

const categoryChoices = (h: H, { category, query }: DescribedGroup) =>
  h.div
    .class('group-categories')
    .attrs({ role: 'group', 'aria-label': 'Icon categories' })
    .children(
      GlyphCategory.literals.map((value) =>
        h.button
          .key(value)
          .class('group-category')
          .attrs({
            type: 'button',
            'aria-pressed': query.trim() === '' && value === category ? 'true' : 'false',
          })
          .on('click', AppMessage.PickedGlyphCategory({ category: value }))
          .children(icon(h, categoryGlyphs[value]), h.span.children(value)),
      ),
    )

const glyphChoices = (h: H, { look, category, query }: DescribedGroup, pending: boolean) => {
  const found = foundGlyphs(category, query)

  if (found.length === 0) {
    return h.p.class('group-glyphs-empty').attr('role', 'status').children('No matching icon')
  }

  return RadioGroup(h, {
    key: 'group-glyph',
    props: {
      value: look && shownLook(look).glyph,
      items: found.map((value) => ({ value })),
      disabled: pending,
    },
    onEmit: {
      Picked: ({ value }) => {
        const glyph = found.find((name) => name === value)

        return glyph && AppMessage.PickedGroupGlyph({ glyph })
      },
    },
    view: (radios) =>
      radios.root(h.div.class('group-glyphs').attr('aria-label', 'Group icon')).children(
        found.map((value) =>
          radios
            .radio({ element: h.button.key(value).attr('type', 'button'), value })
            .class('group-glyph')
            .attrs({ 'aria-label': lookLabel(value), title: lookLabel(value) })
            .children(icon(h, value)),
        ),
      ),
  })
}

const footer = (h: H, dialog: DialogParts, editor: DescribedGroup, model: AppModel) => {
  const { groupPending: pending, groupError: error } = model

  return h.div.class('dialog-footer').children(
    h.div.class('group-dialog-status').children(
      error && h.p.class('dialog-status').attr('role', 'alert').children(groupErrorText(error)),
      editor.look &&
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attr('type', 'button')
          .disabled(pending)
          .on('click', AppMessage.PickedGroupGlyph({ glyph: null }))
          .children('Remove icon'),
    ),
    h.div.class('dialog-actions').children(
      dialog
        .close(h.button.class(buttonClass({ variant: 'ghost', size: 'xs' })))
        .disabled(pending)
        .children('Cancel'),
      h.button
        .class(buttonClass({ size: 'xs' }))
        .attrs({ type: 'button', 'aria-busy': `${pending}` })
        .disabled(pending || !validGroupName(editor.name.trim()))
        .on('click', AppMessage.SubmittedGroup())
        .children(editor.mode === 'Create' ? 'Create group' : 'Save group'),
    ),
  )
}

const content = (h: H, dialog: DialogParts, editor: DescribedGroup, model: AppModel) => {
  const pending = model.groupPending

  return [
    h.div
      .class('group-dialog-header')
      .children(
        dialog
          .title(h.h2.class('group-dialog-title'))
          .children(editor.mode === 'Create' ? 'New group' : 'Edit group'),
        h.div
          .class('group-dialog-name')
          .children(
            h.span.class('group-tile').children(groupMark(h, editor.look)),
            nameField(h, dialog, editor, pending),
          ),
        colorChoices(h, editor, pending),
      ),
    h.div.class('group-browser').children(
      h.input
        .class(inputClass({ size: 'sm' }))
        .attrs({
          type: 'search',
          'aria-label': 'Search icons',
          placeholder: 'Search icons',
          autocomplete: 'off',
        })
        .value(editor.query)
        .on('input', ({ value }) => AppMessage.SearchedGlyphs({ query: value })),
      categoryChoices(h, editor),
      h.div.class('group-glyph-list').children(glyphChoices(h, editor, pending)),
    ),
    footer(h, dialog, editor, model),
  ]
}

export const groupDialog = (h: H, model: AppModel) => {
  const editor = describedGroup(model.groupEditor)

  return dialogFrame(h, {
    key: 'group-dialog',
    open: editor !== null,
    closed: model.groupPending ? undefined : AppMessage.ClosedGroupEditor(),
    pinned: model.groupPending,
    viewportClass: 'group-viewport',
    popup: (dialog) =>
      dialog
        .popup(h.div.class('dialog group-dialog'))
        .children(editor && content(h, dialog, editor, model)),
  })
}
