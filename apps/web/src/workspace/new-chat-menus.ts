import type {
  Checkout,
  NewChat as NewChatData,
  ProjectCheckout,
  ProjectFolder,
} from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'
import { Combobox } from 'effect/ui/kit'

import { badgeClass } from '#components/Badge'
import { icon } from '#components/Icon'

import { projectSourceDialog } from '../projects/components/ProjectSourceDialog.ts'
import { folderMeta } from '../projects/folder-meta.ts'
import { sourcesMenu } from '../projects/project-sources.ts'
import { contextLabel } from './components/Composer.ts'
import { modelMenu } from './model-menu.ts'
import type { ChosenModel } from './model-settings.ts'
import {
  NewChatMessage,
  baseBranch,
  isPath,
  menuEvents,
  menuState,
  modelSettings,
  orderedBranches,
  projectHint,
  projectsOf,
} from './new-chat-state.ts'
import type { NewChatModel } from './new-chat-state.ts'

type H = Html.H<typeof NewChatMessage.Type>

const placement = { side: 'top', align: 'start', sideOffset: 8 } as const

const projectSelectorId = 'new-chat-project'

export const projectSources = (h: H, model: NewChatModel) => [
  sourcesMenu(h, {
    key: 'new-chat-project-sources',
    open: model.sourceMenu,
    anchor: projectSelectorId,
    changedOpen: (open) => NewChatMessage.ChangedSourceMenu({ open }),
    picked: (source) => NewChatMessage.PickedSource({ source }),
  }),
  model.source !== null &&
    projectSourceDialog(h, model.source, {
      added: (project) => NewChatMessage.AddedProject({ project }),
      closed: NewChatMessage.ClosedSource(),
    }),
]

export const projectMenu = (
  h: H,
  data: NewChatData,
  model: NewChatModel,
  project: string | undefined,
  folders: ReadonlyArray<ProjectFolder>,
) => {
  const state = menuState(model, 'Project')
  const pathMode = isPath(state.search)
  const browsed = pathMode ? folders : []
  const projects = projectsOf(data, model)
  const current = projects.find(({ path }) => path === project)

  const items = pathMode
    ? browsed.map((folder) => ({ value: `folder:${folder.path}`, label: folder.name }))
    : [
        ...projects.map(({ path, name }) => ({ value: `project:${path}`, label: name })),
        { value: 'add', label: 'Add project' },
      ]

  return Combobox(h, {
    key: 'project',
    props: {
      ...placement,
      open: state.open,
      inputValue: state.search,
      value: project === undefined ? null : `project:${project}`,
      items,
      inputInPopup: true,
      filter: pathMode ? 'none' : undefined,
      autoHighlight: true,
      placeholder: 'Search projects',
    },
    onEmit: menuEvents('Project', (value) => NewChatMessage.PickedProject({ value })),
    view: (combobox) =>
      h.div
        .class('selector-menu selector-anchor')
        .attr('id', projectSelectorId)
        .children(
          combobox
            .trigger(h.button.class('selector').attr('type', 'button'))
            .children(
              ...contextLabel(h, 'folder', current?.name ?? 'Choose project'),
              combobox.icon(h.span.class('selector-chevron')).children(icon(h, 'chevronDown')),
            ),
          combobox.positioner(h.div.class('menu-positioner')).children(
            combobox.popup(h.div.class('menu menu-project')).children(
              h.div
                .class('menu-search')
                .children(
                  icon(h, pathMode ? 'folder' : 'search'),
                  combobox.input(
                    h.input
                      .class(pathMode ? 'path-input' : undefined)
                      .attrs({ spellcheck: 'false', placeholder: 'Search projects' }),
                  ),
                  pathMode && h.span.class('menu-host').children(icon(h, 'screen'), data.host),
                ),
              h.div.class('menu-divider'),
              combobox
                .empty(h.div.class('menu-empty'))
                .children(
                  pathMode ? 'No folders match this path.' : 'Type ~/ or / to add a folder.',
                ),
              combobox.list(h.div.class('menu-list')).children(
                ...combobox.items.flatMap(({ value, label }) => {
                  if (value === 'add') {
                    return [
                      h.div.class('menu-divider'),
                      combobox
                        .item({ element: h.div.class('menu-item'), value })
                        .children(icon(h, 'plus'), h.span.class('truncate').children(label)),
                    ]
                  }

                  const folder = browsed.find((entry) => `folder:${entry.path}` === value)
                  const choice = projects.find(({ path }) => `project:${path}` === value)
                  const hint = choice && projectHint(projects, choice)

                  return combobox
                    .item({ element: h.div.class('menu-item'), value })
                    .children(
                      icon(h, 'folder'),
                      h.span.class('truncate').children(label),
                      ...(folder
                        ? [
                            folderMeta(h, folder),
                            h.kbd
                              .class(
                                badgeClass({ variant: 'outline', size: 'sm', glyph: true }),
                                'menu-enter',
                              )
                              .children(icon(h, 'enter')),
                          ]
                        : [
                            hint && h.span.class('menu-meta').children(hint),
                            combobox
                              .itemIndicator({ element: h.span.class('menu-check'), value })
                              ?.children(icon(h, 'check')),
                          ]),
                    )
                }),
              ),
            ),
          ),
        ),
  })
}

const branchLabel = (checkout: ProjectCheckout, model: NewChatModel) => {
  const worktree = checkout.worktrees.find(({ path }) => path === model.worktree)

  if (worktree) {
    return { label: worktree.branch ?? worktree.name, detail: 'worktree' }
  }

  const base = baseBranch(checkout, model) ?? 'detached'

  return { label: base, detail: model.newWorktree ? 'worktree base' : undefined }
}

export const worktreeNameField = (
  h: H,
  model: NewChatModel,
  checkout: Checkout | undefined,
  invalid: boolean,
) =>
  checkout?._tag === 'NewWorktree' &&
  h.div.children(
    h.label.class('path-field').children(
      h.span.class('path-host').children('New branch name'),
      h.input
        .class('path-input')
        .attrs({
          placeholder: 'Automatic if blank',
          spellcheck: 'false',
          autocomplete: 'off',
          'aria-invalid': invalid ? 'true' : undefined,
          'aria-describedby': invalid ? 'new-chat-branch-error' : undefined,
        })
        .disabled(model.sending)
        .value(model.branchName)
        .on('input', ({ value }) => NewChatMessage.EditedBranchName({ name: value })),
    ),
    invalid &&
      h.p
        .class('project-form-error')
        .attr('id', 'new-chat-branch-error')
        .children('Enter a valid Git branch name, such as feature/login, or leave it blank.'),
  )

export const branchMenu = (h: H, checkout: ProjectCheckout, model: NewChatModel) => {
  const state = menuState(model, 'Branch')
  const base = baseBranch(checkout, model)
  const { label, detail } = branchLabel(checkout, model)

  const items = [
    ...orderedBranches(checkout, base).map((branch) => ({
      value: `branch:${branch}`,
      label: branch,
      group: 'branches',
    })),
    { value: 'worktree:new', label: 'New worktree', group: 'mode' },
    ...checkout.worktrees.map(({ path, name }) => ({
      value: `existing:${path}`,
      label: name,
      group: 'worktrees',
    })),
  ]

  const checked = (value: string) =>
    value === `branch:${base}`
      ? model.worktree === null
      : value === 'worktree:new'
        ? model.worktree === null && model.newWorktree
        : value === `existing:${model.worktree}`

  return Combobox(h, {
    key: 'branch',
    props: {
      ...placement,
      open: state.open,
      inputValue: state.search,
      value: null,
      items,
      inputInPopup: true,
      autoHighlight: true,
      placeholder: 'Search branches',
    },
    onEmit: menuEvents('Branch', (value) => NewChatMessage.PickedCheckout({ value })),
    view: (combobox) =>
      h.div.class('selector-menu').children(
        combobox
          .trigger(h.button.class('selector').attr('type', 'button'))
          .children(
            ...contextLabel(h, 'branch', label, detail),
            combobox.icon(h.span.class('selector-chevron')).children(icon(h, 'chevronDown')),
          ),
        combobox.positioner(h.div.class('menu-positioner')).children(
          combobox.popup(h.div.class('menu menu-branch')).children(
            h.div
              .class('menu-search')
              .children(
                icon(h, 'search'),
                combobox.input(
                  h.input.attrs({ spellcheck: 'false', placeholder: 'Search branches' }),
                ),
              ),
            h.div.class('menu-divider'),
            combobox.empty(h.div.class('menu-empty')).children('No branches match.'),
            combobox.list(h.div.class('menu-list')).children(
              ...combobox.groups.map((group, index) =>
                combobox
                  .group({
                    element: h.div.class('menu-group', `menu-group-${group.key ?? 'branches'}`),
                    group: group.key ?? 'branches',
                  })
                  .children(
                    index > 0 && combobox.separator(h.div.class('menu-divider')),
                    group.key === 'worktrees' &&
                      combobox
                        .groupLabel({
                          element: h.div.class('menu-group-label'),
                          group: 'worktrees',
                        })
                        .children('Previous worktrees'),
                    ...group.items.map(({ value, label: text }) =>
                      combobox
                        .item({ element: h.div.class('menu-item'), value })
                        .attr('aria-checked', checked(value) ? 'true' : 'false')
                        .children(
                          icon(h, value.startsWith('branch:') ? 'branch' : 'worktree'),
                          value === 'worktree:new'
                            ? h.span
                                .class('menu-text')
                                .children(
                                  h.span(text),
                                  h.span
                                    .class('menu-hint')
                                    .children('Keeps your checkout untouched'),
                                )
                            : h.span.class('truncate').children(text),
                          checked(value) && h.span.class('menu-check').children(icon(h, 'check')),
                        ),
                    ),
                  ),
              ),
            ),
          ),
        ),
      ),
  })
}

export const machineMenu = (h: H, data: NewChatData, model: NewChatModel) => {
  const state = menuState(model, 'Machine')
  const value = `machine:${data.host}`

  return Combobox(h, {
    key: 'machine',
    props: {
      side: 'top',
      align: 'end',
      sideOffset: 8,
      open: state.open,
      inputValue: state.search,
      value,
      items: [{ value, label: data.host }],
      inputInPopup: true,
      autoHighlight: true,
      placeholder: 'Search machines',
    },
    onEmit: menuEvents('Machine', () => NewChatMessage.RequestedCloseMenu({ menu: 'Machine' })),
    view: (combobox) =>
      h.div.class('selector-menu').children(
        combobox
          .trigger(h.button.class('selector host-context').attr('type', 'button'))
          .children(
            ...contextLabel(h, 'screen', data.host),
            combobox.icon(h.span.class('selector-chevron')).children(icon(h, 'chevronDown')),
          ),
        combobox.positioner(h.div.class('menu-positioner')).children(
          combobox.popup(h.div.class('menu menu-machine')).children(
            h.div
              .class('menu-search')
              .children(
                icon(h, 'search'),
                combobox.input(
                  h.input.attrs({ spellcheck: 'false', placeholder: 'Search machines' }),
                ),
              ),
            h.div.class('menu-divider'),
            combobox.list(h.div.class('menu-list')).children(
              ...combobox.items.map((item) =>
                combobox.item({ element: h.div.class('menu-item'), value: item.value }).children(
                  icon(h, 'screen'),
                  h.span.class('truncate').children(item.label),
                  combobox
                    .itemIndicator({
                      element: h.span.class('menu-check'),
                      value: item.value,
                    })
                    ?.children(icon(h, 'check')),
                ),
              ),
            ),
          ),
        ),
      ),
  })
}

export const modelChoiceMenu = (
  h: H,
  data: NewChatData,
  model: NewChatModel,
  chosen: ChosenModel,
) => {
  const state = menuState(model, 'Model')

  return modelMenu(h, {
    key: 'model',
    models: data.models,
    accounts: data.accounts,
    chosen,
    summary: modelSettings(data, chosen).summary,
    open: state.open && !model.sending,
    search: state.search,
    disabled: model.sending,
    picked: (settings) => NewChatMessage.PickedModelSettings({ settings }),
    requestedOpen: () => NewChatMessage.RequestedOpenMenu({ menu: 'Model' }),
    requestedClose: () => NewChatMessage.RequestedCloseMenu({ menu: 'Model' }),
    editedSearch: (text) => NewChatMessage.EditedMenuSearch({ menu: 'Model', text }),
  })
}
