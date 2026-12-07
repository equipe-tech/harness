import { InputId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId, InputAttachment } from '@harness/contracts/input-attachment'
import { ProjectChoice, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type {
  Checkout,
  ModelChoice,
  NewChat as NewChatData,
  ProjectCheckout,
} from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { attachmentDraftFields, attachmentFailureCopy, SelectedFiles } from './attachment-draft.ts'

export const Menu = Schema.Literals(['Project', 'Branch', 'Machine', 'Model'])

export type Menu = typeof Menu.Type

export const Reason = WorkspaceError.fields.reason

export const ModelSettings = Schema.Struct({
  model: Schema.String,
  thinking: Schema.String,
  speed: Schema.String,
})

export type ModelSettings = typeof ModelSettings.Type

export const NewChatMessage = UiSchema.TaggedEnum({
  EditedDraft: { text: Schema.String },
  PickedAttachments: { files: SelectedFiles },
  UploadedAttachments: { attachments: Schema.Array(InputAttachment) },
  FailedAttachments: { reason: Reason },
  RemovedAttachment: { attachmentId: AttachmentId },
  SubmittedDraft: { newInputId: InputId },
  SucceededCreate: { id: ThreadId, inputId: InputId },
  FailedCreate: { inputId: InputId, reason: Reason },
  RequestedOpenMenu: { menu: Menu },
  RequestedCloseMenu: { menu: Menu },
  EditedMenuSearch: { menu: Menu, text: Schema.String },
  PickedProject: { value: Schema.NullOr(Schema.String) },
  AddedProject: { project: ProjectChoice },
  FailedAddProject: { reason: Reason },
  PickedCheckout: { value: Schema.NullOr(Schema.String) },
  PickedModelSettings: { settings: ModelSettings },
})

export const NewChatModel = Schema.Struct({
  text: Schema.String,
  inputId: Schema.NullOr(InputId),
  sending: Schema.Boolean,
  ...attachmentDraftFields,
  error: Schema.NullOr(Reason),
  open: Schema.NullOr(Menu),
  search: Schema.String,
  project: Schema.NullOr(Schema.String),
  added: Schema.Array(ProjectChoice),
  base: Schema.NullOr(Schema.String),
  newWorktree: Schema.Boolean,
  worktree: Schema.NullOr(Schema.String),
  settings: Schema.NullOr(ModelSettings),
})

export type NewChatModel = typeof NewChatModel.Type

export const failureCopy = {
  ...attachmentFailureCopy,
  Unavailable: 'Could not start the chat. Try again to send the same message.',
  NotFound: 'This project or worktree is no longer available.',
  Unauthorized: 'Unlock Harness again to start a chat.',
  Busy: 'This thread is already running.',
  InvalidSettings: 'The model, branch, or project folder is unavailable.',
  InvalidInput: 'This message or folder could not be accepted.',
  ReadOnly: 'This workspace is read-only.',
  UncommittedChanges: 'Commit or stash the changes in this checkout before switching branches.',
}

export const isPath = (text: string) => text.startsWith('~') || text.startsWith('/')

export const projectsOf = (data: NewChatData, model: NewChatModel) => [
  ...data.projects,
  ...model.added.filter(({ path }) => !data.projects.some((project) => project.path === path)),
]

export const chosenProject = (
  data: NewChatData,
  model: NewChatModel,
  initial: string | null,
): string | undefined => {
  const paths = projectsOf(data, model).map(({ path }) => path)

  return [model.project, initial].find((path) => path !== null && paths.includes(path)) ?? paths[0]
}

export const baseBranch = (checkout: ProjectCheckout, model: NewChatModel) =>
  model.base !== null && checkout.branches.includes(model.base)
    ? model.base
    : (checkout.current ?? checkout.branches[0] ?? null)

export const checkoutChoice = (
  checkout: ProjectCheckout | undefined,
  model: NewChatModel,
): Checkout | undefined => {
  if (checkout === undefined) {
    return undefined
  }

  const base = baseBranch(checkout, model)

  if (model.worktree !== null) {
    return { _tag: 'Worktree', path: model.worktree }
  }

  if (base === null) {
    return { _tag: 'Current' }
  }

  if (model.newWorktree) {
    return { _tag: 'NewWorktree', base }
  }

  return base === checkout.current ? { _tag: 'Current' } : { _tag: 'Branch', branch: base }
}

export const closedMenu = { open: null, search: '' }

type MenuState = { readonly open: boolean; readonly search: string }

export const menuState = (model: NewChatModel, menu: Menu): MenuState => ({
  open: model.open === menu,
  search: model.open === menu ? model.search : '',
})

export const menuEvents = (
  menu: Menu,
  picked: (value: string | null) => typeof NewChatMessage.Type,
) => ({
  RequestedOpen: () => NewChatMessage.RequestedOpenMenu({ menu }),
  RequestedClose: () => NewChatMessage.RequestedCloseMenu({ menu }),
  Picked: ({ value }: { readonly value: unknown }) =>
    picked(typeof value === 'string' ? value : null),
  RequestedInputValue: ({ inputValue }: { readonly inputValue: string }) =>
    NewChatMessage.EditedMenuSearch({ menu, text: inputValue }),
  Highlighted: () => undefined,
  Settled: () => undefined,
})

const supported = (choices: ReadonlyArray<string>, candidates: ReadonlyArray<string>) =>
  candidates.find((candidate) => choices.includes(candidate)) ?? choices[0]

export type ChosenModel = ModelSettings & { readonly choice: ModelChoice | undefined }

export const chosenModel = (
  data: NewChatData,
  { settings }: Pick<NewChatModel, 'settings'>,
): ChosenModel => {
  const wanted = settings ?? data

  const choice =
    data.models.find(({ id }) => id === wanted.model) ??
    data.models.find(({ id }) => id === data.model)

  if (choice === undefined) {
    return { choice, model: data.model, thinking: data.thinking, speed: data.speed }
  }

  const thinking = supported(choice.thinkingLevels, [wanted.thinking, data.thinking])

  const speed = supported(choice.speeds, [
    wanted.speed,
    ...(wanted.speed === 'ultrafast' ? ['fast'] : []),
    data.speed,
  ])

  return {
    choice,
    model: choice.id,
    thinking: thinking ?? data.thinking,
    speed: speed ?? data.speed,
  }
}

export const modelSettings = (data: NewChatData, chosen: ChosenModel) => {
  const provider = chosen.choice?.provider ?? 'Codex'
  const quota = data.quotas[provider]

  return {
    provider,
    model: chosen.model,
    name: chosen.choice?.name ?? chosen.model,
    thinking: chosen.thinking,
    speed: chosen.speed,
    imageInput: chosen.choice?.imageInput === true,
    ...(quota && { meters: { quota } }),
  }
}

export const sendBlocked = (model: NewChatModel, available: boolean) =>
  !available || model.sending || model.uploading || model.text.trim().length === 0

export const orderedBranches = (checkout: ProjectCheckout, base: string | null) =>
  base === null
    ? checkout.branches
    : [base, ...checkout.branches.filter((branch) => branch !== base)]

export const projectHint = (projects: ReadonlyArray<ProjectChoice>, project: ProjectChoice) =>
  projects.filter(({ name }) => name === project.name).length > 1
    ? project.path.split('/').at(-2)
    : undefined
