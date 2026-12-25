import type {
  Checkout,
  NewChat as NewChatData,
  ProjectCheckout,
  ProjectFolder,
  ThreadSummary,
} from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'
import { Combobox } from 'effect/ui/kit'

import { badgeClass } from '#components/Badge'
import { icon } from '#components/Icon'

import { projectSourceDialog } from '../projects/components/ProjectSourceDialog.ts'
import { folderMeta } from '../projects/folder-meta.ts'
import { sourcesMenu } from '../projects/project-sources.ts'
import type { CheckoutDefaults } from '../settings/checkout-defaults.ts'
import { contextLabel } from './components/Composer.ts'
import { modelMenu } from './model-menu.ts'
import type { ChosenModel } from './model-settings.ts'
import {
  baseBranch,
  canNameWorktree,
  hasRemoteBase,
  isWorktreeName,
  orderedBranches,
  startsNewWorktree,
} from './new-chat-checkout.ts'
import {
  NewChatMessage,
  isPath,
  menuEvents,
  menuState,
  modelSettings,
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
  group?: ThreadSummary['group'],
) => {
  const state = menuState(model, 'Project')
  const pathMode = isPath(state.search)
  const browsed = pathMode ? folders : []
  const projects = projectsOf(data, model)
  const current = projects.find(({ path }) => path === project)

  if (group !== undefined) {
    const label = `Group: ${group.name} · ${current?.name ?? model.project}`

    return h.span
      .class('selector')
      .attr('title', `${label} (${model.project}) · ${group.id}`)
      .children(...contextLabel(h, group.icon ?? 'folder', label))
  }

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

const missingLabel = (model: NewChatModel) => ({
  label:
    model.worktree === null
      ? `Missing branch: ${model.base}`
      : `Missing worktree: ${model.worktree}`,
  detail: undefined,
})

const existingBranchPlace = (checkout: ProjectCheckout, branch: string) =>
  checkout.current === branch ? 'current checkout' : 'worktree'

const newWorktreeLabel = (
  { branchName }: NewChatModel,
  { base, fromRemote }: Extract<Checkout, { readonly _tag: 'NewWorktree' }>,
) => {
  if (branchName !== null) {
    return { label: branchName, detail: 'new branch' }
  }

  return { label: base, detail: fromRemote === true ? 'remote worktree base' : 'worktree base' }
}

const branchLabel = (
  checkout: ProjectCheckout,
  model: NewChatModel,
  choice: Checkout | undefined,
) => {
  if (choice === undefined) {
    return missingLabel(model)
  }

  if (choice._tag === 'Worktree') {
    const worktree = checkout.worktrees.find(({ path }) => path === choice.path)

    const label = worktree ? (worktree.branch ?? worktree.name) : choice.path

    return { label, detail: 'worktree' }
  }

  if (choice._tag === 'BranchWorktree') {
    return { label: choice.branch, detail: existingBranchPlace(checkout, choice.branch) }
  }

  if (choice._tag === 'NewWorktree') {
    return newWorktreeLabel(model, choice)
  }

  const label = choice._tag === 'Branch' ? choice.branch : (checkout.current ?? 'Current checkout')

  return { label, detail: undefined }
}

export const offersBranches = (checkout: ProjectCheckout, choice: Checkout | undefined) =>
  checkout.branches.length > 0 ||
  choice === undefined ||
  choice._tag === 'BranchWorktree' ||
  choice._tag === 'Worktree'

const isRemoteStart = (choice: Checkout | undefined) =>
  choice?._tag === 'NewWorktree' && choice.fromRemote === true

const checkoutModes = (
  checkout: ProjectCheckout,
  choice: Checkout | undefined,
  base: string | null,
) => {
  const hasRemote = hasRemoteBase(checkout, base)

  if (checkout.branches.length === 0) {
    return [{ value: 'current', label: 'Current checkout', hint: undefined }]
  }

  return [
    { value: 'worktree:new', label: 'New worktree', hint: 'Keeps your checkout untouched' },
    ...(hasRemote || isRemoteStart(choice)
      ? [
          {
            value: 'worktree:remote',
            label: 'Start from remote',
            hint: hasRemote
              ? 'Fetches the latest commits of the base branch'
              : 'No Git remote for this base branch',
          },
        ]
      : []),
  ]
}

const isChecked = (
  value: string,
  model: NewChatModel,
  defaults: CheckoutDefaults,
  choice: Checkout | undefined,
  base: string | null,
) => {
  if (model.existingBranch !== null || model.worktree !== null) {
    return false
  }

  switch (value) {
    case 'current':
      return choice?._tag === 'Current'
    case 'worktree:new':
      return startsNewWorktree(model, defaults)
    case 'worktree:remote':
      return isRemoteStart(choice)
    default:
      return base !== null && value === `branch:${base}`
  }
}

export const branchMenu = (
  h: H,
  checkout: ProjectCheckout,
  model: NewChatModel,
  choice: Checkout | undefined,
  defaults: CheckoutDefaults,
) => {
  const hasBranches = checkout.branches.length > 0
  const state = menuState(model, 'Branch')
  const base = baseBranch(checkout, model)
  const naming = hasBranches && canNameWorktree(model, defaults)
  const placeholder = naming ? 'Search branches or name a new branch' : 'Search branches'
  const { label, detail } = branchLabel(checkout, model, choice)
  const modes = checkoutModes(checkout, choice, base)

  const exactName =
    naming && isWorktreeName(state.search) && !checkout.branches.includes(state.search)
      ? state.search
      : null

  const items = [
    ...orderedBranches(checkout, base).map((branch) => ({
      value: `branch:${branch}`,
      label: branch,
      group: 'branches',
    })),
    ...modes.map(({ value, label }) => ({ value, label, group: 'mode' })),
    ...(exactName !== null
      ? [
          {
            value: 'name:exact',
            label: `Name new branch: ${exactName}`,
            group: 'mode',
          },
        ]
      : []),
    ...(naming && model.branchName !== null
      ? [{ value: 'name:automatic', label: 'Use automatic branch name', group: 'mode' }]
      : []),
  ]

  const hintOf = (value: string) => modes.find((mode) => mode.value === value)?.hint
  const checked = (value: string) => isChecked(value, model, defaults, choice, base)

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
      placeholder,
    },
    onEmit: menuEvents('Branch', (value) => {
      if (value === 'name:exact' && exactName !== null) {
        return NewChatMessage.PickedBranchName({ name: exactName })
      }

      if (value === 'name:automatic') {
        return NewChatMessage.PickedBranchName({ name: null })
      }

      return NewChatMessage.PickedCheckout({ value })
    }),
    view: (combobox) =>
      h.div.class('selector-menu').children(
        combobox
          .trigger(
            h.button.class('selector').attrs({
              type: 'button',
              title: choice === undefined ? label : undefined,
              'aria-label': `Choose branch: ${label}`,
              'aria-invalid': choice === undefined ? 'true' : undefined,
            }),
          )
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
                  h.input.attrs({ spellcheck: 'false', placeholder, 'aria-label': placeholder }),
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
                    ...group.items.map(({ value, label: text }) =>
                      combobox
                        .item({ element: h.div.class('menu-item'), value })
                        .attr('aria-checked', checked(value) ? 'true' : 'false')
                        .children(
                          icon(h, value.startsWith('branch:') ? 'branch' : 'worktree'),
                          hintOf(value) !== undefined
                            ? h.span
                                .class('menu-text')
                                .children(
                                  h.span(text),
                                  h.span.class('menu-hint').children(hintOf(value)),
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
