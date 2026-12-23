import { InputId, ThreadId } from '@harness/contracts/ids'
import { InputAttachment } from '@harness/contracts/input-attachment'
import { CreateThread, ProjectChoice, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type {
  Checkout,
  NewChat as NewChatData,
  ProjectCheckout,
} from '@harness/contracts/workspace-rpc'
import { Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { UiSchema } from 'effect/ui'

import { ProjectSource } from '../projects/project-sources.ts'
import { preferredNewChat } from '../settings/model-preferences.ts'
import type { ModelPreferences } from '../settings/model-preferences.ts'
import {
  attachmentDraftFields,
  attachmentFailureCopy,
  FileRejections,
  hasSendableContent,
  ImageKey,
  isUploading,
  limitNotice,
  uploadFailureText,
  PickedImages,
} from './attachment-draft.ts'
import { accountGuidance, checkoutCopy } from './checkout-failure.ts'
import { openDrawer } from './components/ComposerDrawer.ts'
import { CommandName, commandRows } from './composer-commands.ts'
import type { ComposerCommand } from './composer-commands.ts'
import { Caret, closedTrigger, Trigger } from './composer-trigger.ts'
import { fileChip, fileDrawer, fileQuery, withoutFileChips } from './file-mentions.ts'
import type { FileSearch } from './file-mentions.ts'
import { inputRetry } from './input-retry.ts'
import { ChipTarget, MessageDraft, withLengthNotice } from './message-draft.ts'
import { accountSettings, draftQuota, pickerAccounts } from './model-accounts.ts'
import { chosenModel, ModelSettings, modelSummary, pickedModel } from './model-settings.ts'
import type { ChosenModel } from './model-settings.ts'
import { NewChatDraft, WorktreeName } from './new-chat-draft.ts'
import { listsSkills, skillDrawer, slashDrawer } from './skill-mentions.ts'
import type { SkillList } from './skill-mentions.ts'

const Menu = Schema.Literals(['Project', 'Branch', 'Machine', 'Model'])

type Menu = typeof Menu.Type

const Reason = WorkspaceError.fields.reason

export const isWorktreeName = Schema.is(WorktreeName)

export const NewChatMessage = UiSchema.TaggedEnum({
  EditedDraft: { message: MessageDraft, caret: Caret, rejected: FileRejections },
  MovedCaret: { caret: Caret },
  HighlightedDrawerRow: { row: Schema.NullOr(Schema.String), trigger: Trigger.cases.Open },
  ClosedDrawer: { trigger: Trigger.cases.Open },
  RanCommand: { name: CommandName, clicked: Schema.optionalKey(Schema.Literal(true)) },
  PickedMention: {
    label: Schema.NonEmptyString,
    target: ChipTarget,
    clicked: Schema.optionalKey(Schema.Literal(true)),
  },
  AddedImages: { images: PickedImages },
  UploadedImage: { key: ImageKey, attachment: InputAttachment },
  FailedImage: { key: ImageKey, reason: Reason },
  RemovedImage: { key: ImageKey },
  DraggedFilesIn: {},
  DraggedFilesOut: {},
  SubmittedDraft: { newInputId: InputId },
  SucceededCreate: { id: ThreadId, inputId: InputId },
  FailedCreate: { inputId: InputId, reason: Reason },
  RequestedOpenMenu: { menu: Menu },
  RequestedCloseMenu: { menu: Menu },
  EditedMenuSearch: { menu: Menu, text: Schema.String },
  PickedProject: { value: Schema.NullOr(Schema.String) },
  AddedProject: { project: ProjectChoice },
  FailedAddProject: { reason: Reason },
  ChangedSourceMenu: { open: Schema.Boolean },
  PickedSource: { source: ProjectSource },
  ClosedSource: {},
  PickedBranchName: { name: Schema.NullOr(WorktreeName) },
  PickedCheckout: { value: Schema.NullOr(Schema.String) },
  PickedModelSettings: { settings: ModelSettings },
})

export type NewChatMessage = typeof NewChatMessage.Type

export const NewChatModel = Schema.Struct({
  ...NewChatDraft.fields,
  trigger: Trigger,
  sending: Schema.Boolean,
  uploadErrors: attachmentDraftFields.uploadErrors,
  error: Schema.NullOr(Reason),
  draggingFiles: Schema.Boolean,
  open: Schema.NullOr(Menu),
  search: Schema.String,
  pickedFor: Schema.NullOr(Schema.String),
  added: Schema.Array(ProjectChoice),
  sourceMenu: Schema.Boolean,
  source: Schema.NullOr(ProjectSource),
})

export type NewChatModel = typeof NewChatModel.Type

export const initialNewChat = (draft: NewChatDraft, project: string | null): NewChatModel => ({
  ...draft,
  trigger: closedTrigger,
  sending: false,
  uploadErrors: [],
  error: null,
  draggingFiles: false,
  ...closedMenu,
  pickedFor: project,
  added: [],
  sourceMenu: false,
  source: null,
})

export const failureCopy = {
  ...attachmentFailureCopy,
  ...checkoutCopy,
  WorkingDirectoryMissing: 'The working folder is missing. Choose an existing project.',
  WorktreeMissing: 'That worktree is missing. Choose another checkout.',
  BranchMissing: 'That branch is missing. Choose an available branch.',
  Unavailable: 'Could not start the chat. Try again to send the same message.',
  NotFound: 'This project or worktree is no longer available.',
  Unauthorized: 'Unlock Harness again to start a chat.',
  Busy: 'This thread is already running.',
  InvalidSettings: 'The model, branch, project folder, or an AGENTS.md file is unavailable.',
  InvalidAccount: accountGuidance,
  InvalidInput: 'This message or folder could not be accepted.',
  ReadOnly: 'This workspace is read-only.',
  BranchNameConflict: 'That branch name conflicts with an existing branch. Choose another name.',
  UncommittedChanges: 'Commit or stash the changes in this checkout before switching branches.',
  WorkerThread: 'A worker takes messages only from its coordinator.',
  Archived: 'This thread is archived.',
  OpenRun: 'Another run or command is using this checkout. Choose a new worktree or stop it first.',
  DeletionChanged: 'Could not start the thread. Try again.',
}

export const composerNotice = (
  model: NewChatModel,
  saveFailed: boolean | undefined,
  checkout: NewChatLoaded['checkout'],
) => {
  const reason = Option.getOrUndefined(AsyncResult.error(checkout))?.reason
  const failure = model.error ?? reason

  const notice = withLengthNotice(
    uploadFailureText(model.uploadErrors) ??
      (model.error === null && reason === 'Unavailable'
        ? 'Could not inspect this project. Check folder access or choose another project.'
        : failure === undefined
          ? undefined
          : failureCopy[failure]) ??
      limitNotice(model),
    model.message,
  )

  return saveFailed
    ? [notice, 'Draft not saved. Reloading may lose your latest changes.'].filter(Boolean).join(' ')
    : notice
}

export const isPath = (text: string) => text.startsWith('~') || text.startsWith('/')

type ProjectPick = Pick<NewChatModel, 'project' | 'pickedFor' | 'added'>

export const projectsOf = (data: NewChatData, model: Pick<NewChatModel, 'added'>) => [
  ...data.projects,
  ...model.added.filter(({ path }) => !data.projects.some((project) => project.path === path)),
]

export const chosenProject = (
  data: NewChatData,
  model: ProjectPick,
  initial: string | null,
): string | undefined => {
  const paths = projectsOf(data, model).map(({ path }) => path)
  const picked = model.pickedFor === initial ? model.project : null

  if (picked !== null) {
    return paths.find((path) => path === picked)
  }

  return paths.find((path) => path === initial) ?? paths[0]
}

export const baseBranch = (checkout: ProjectCheckout, model: Pick<NewChatModel, 'base'>) => {
  if (model.base !== null) {
    return checkout.branches.find((branch) => branch === model.base) ?? null
  }

  return checkout.current !== null && checkout.branches.includes(checkout.current)
    ? checkout.current
    : (checkout.branches[0] ?? null)
}

export const checkoutChoice = (
  checkout: ProjectCheckout | undefined,
  model: Pick<NewChatModel, 'base' | 'newWorktree' | 'worktree'>,
): Checkout | undefined => {
  if (checkout === undefined) {
    return undefined
  }

  if (model.worktree !== null) {
    return checkout.worktrees.some(({ path }) => path === model.worktree)
      ? { _tag: 'Worktree', path: model.worktree }
      : undefined
  }

  const base = baseBranch(checkout, model)

  if (base === null) {
    return model.base === null ? { _tag: 'Current' } : undefined
  }

  if (model.newWorktree) {
    return { _tag: 'NewWorktree', base }
  }

  return base === checkout.current ? { _tag: 'Current' } : { _tag: 'Branch', branch: base }
}

export const requestedCheckout = (checkout: ProjectCheckout | undefined, model: NewChatModel) => {
  const choice = checkoutChoice(checkout, model)

  return choice?._tag === 'NewWorktree' && model.branchName !== null
    ? { ...choice, name: model.branchName }
    : choice
}

type NewChatLoaded = {
  readonly newChat: AsyncResult.AsyncResult<NewChatData, WorkspaceError>
  readonly checkout: AsyncResult.AsyncResult<ProjectCheckout, WorkspaceError>
}

export const currentCheckout = (
  checkout: NewChatLoaded['checkout'],
  project: string | undefined,
) =>
  AsyncResult.isSuccess(checkout) && !checkout.waiting && checkout.value.project === project
    ? checkout.value
    : undefined

const newChatScope = (model: NewChatModel, loaded: NewChatLoaded, initial: string | null) => {
  const project = AsyncResult.isSuccess(loaded.newChat)
    ? chosenProject(loaded.newChat.value, model, initial)
    : undefined

  const checkout = checkoutChoice(currentCheckout(loaded.checkout, project), model)

  return project === undefined || checkout === undefined
    ? undefined
    : { _tag: 'NewChat' as const, project, checkout }
}

export const newChatFileSearch = (
  model: NewChatModel,
  loaded: NewChatLoaded,
  initial: string | null,
) => {
  const query = fileQuery(model)
  const scope = query === undefined ? undefined : newChatScope(model, loaded, initial)

  return query === undefined || scope === undefined ? undefined : { scope, query }
}

export const newChatSkillList = (
  model: NewChatModel,
  loaded: NewChatLoaded,
  {
    project,
    skillsInSlashMenu,
  }: { readonly project: string | null; readonly skillsInSlashMenu: boolean },
) => {
  const scope = listsSkills(model, skillsInSlashMenu)
    ? newChatScope(model, loaded, project)
    : undefined

  return scope === undefined ? undefined : { scope }
}

export const closedMenu = { open: null, search: '' }

const unchipped = (model: NewChatModel, moved: boolean) =>
  moved ? { message: withoutFileChips(model.message) } : {}

export const projectPick = (
  model: NewChatModel,
  shown: string | null | undefined,
  project: string,
  initial: string | null,
) => ({
  ...unchipped(model, project !== shown),
  error: null,
  ...(project !== shown && { branchName: null }),
  project,
  pickedFor: initial,
  base: null,
  worktree: null,
})

export const canNameWorktree = (model: NewChatModel) =>
  model.newWorktree && model.worktree === null && !model.sending

export const checkoutPick = (model: NewChatModel, value: string | null) => {
  if (value === 'current') {
    return {
      ...unchipped(model, true),
      base: null,
      branchName: null,
      newWorktree: false,
      worktree: null,
    }
  }

  if (value === 'worktree:new') {
    return {
      ...unchipped(model, true),
      branchName: null,
      newWorktree: !model.newWorktree || model.worktree !== null,
      worktree: null,
    }
  }

  if (value?.startsWith('existing:')) {
    const worktree = value.slice('existing:'.length)

    return { ...unchipped(model, worktree !== model.worktree), branchName: null, worktree }
  }

  if (value?.startsWith('branch:')) {
    const base = value.slice('branch:'.length)

    return {
      ...unchipped(model, base !== model.base || model.worktree !== null),
      base,
      worktree: null,
    }
  }

  return {}
}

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

export const chatChoices = (
  data: NewChatData,
  preferences: ModelPreferences,
  usage: Parameters<typeof pickerAccounts>[1],
) => ({
  ...preferredNewChat(data, preferences),
  accounts: pickerAccounts(data.accounts, usage),
})

export const newChatModel = (data: NewChatData, { settings }: NewChatModel): ChosenModel => {
  if (settings === null) {
    return chosenModel(data.models, data, null, data.accounts)
  }

  const model = data.models.find(({ id }) => id === settings.model)
  const account = settings.account ?? null

  const choice = model && {
    ...model,
    thinkingLevels: accountSettings(data.accounts, model, account).thinkingLevels,
  }

  return { ...settings, account, choice }
}

export const pickedChatSettings = (
  {
    model,
    props,
    queries,
  }: {
    readonly model: NewChatModel
    readonly props: { readonly models: ModelPreferences }
    readonly queries: {
      readonly newChat: NewChatLoaded['newChat']
      readonly usage: Parameters<typeof pickerAccounts>[1]
    }
  },
  settings: ModelSettings,
) => {
  if (model.sending || !AsyncResult.isSuccess(queries.newChat)) {
    return undefined
  }

  const data = chatChoices(queries.newChat.value, props.models, queries.usage)
  const current = newChatModel(data, model)
  const next = pickedModel(data.models, data, current, settings, data.accounts)

  if (next === undefined) {
    return undefined
  }

  const { choice: _choice, ...picked } = next

  if (
    picked.model === current.model &&
    picked.account === current.account &&
    picked.thinking !== settings.thinking
  ) {
    return settings.thinking === current.thinking
      ? { ...picked, thinking: current.thinking }
      : undefined
  }

  return picked
}

export const modelSettings = (data: NewChatData, chosen: ChosenModel) => {
  const quota = chosen.choice && draftQuota(data, chosen.choice, chosen.account)

  return {
    summary: modelSummary(chosen, 'Codex'),
    imageInput: chosen.choice?.imageInput === true,
    ...(quota && { meters: { quota } }),
  }
}

export const retriedCreate = inputRetry(CreateThread)

export const sendBlocked = (model: NewChatModel, available: boolean) =>
  !available ||
  model.sending ||
  isUploading(model) ||
  !hasSendableContent({ text: model.message.text, images: model.images })

export const orderedBranches = (checkout: ProjectCheckout, base: string | null) =>
  base === null
    ? checkout.branches
    : [base, ...checkout.branches.filter((branch) => branch !== base)]

export const projectHint = (projects: ReadonlyArray<ProjectChoice>, project: ProjectChoice) =>
  projects.filter(({ name }) => name === project.name).length > 1
    ? project.path.split('/').at(-2)
    : undefined

export const newChatCommands: ReadonlyArray<
  ComposerCommand<NewChatModel, Extract<NewChatMessage, { readonly _tag: 'RequestedOpenMenu' }>>
> = [
  {
    name: 'model',
    description: 'Switch the model of this chat',
    run: (model) =>
      model.sending ? undefined : NewChatMessage.RequestedOpenMenu({ menu: 'Model' }),
  },
]

export const newChatDrawer = (
  model: NewChatModel,
  files: FileSearch,
  skills: SkillList,
  skillsInSlashMenu: boolean,
) =>
  openDrawer<NewChatMessage>(
    model.sending ? closedTrigger : model.trigger,
    {
      '/': (query) =>
        slashDrawer<NewChatMessage>(
          commandRows(newChatCommands, model, query, (name) => NewChatMessage.RanCommand({ name })),
          skills,
          skillsInSlashMenu,
          query,
          NewChatMessage.PickedMention,
        ),
      '@': (query) =>
        fileDrawer(query, files, (path) => NewChatMessage.PickedMention(fileChip(path))),
      $: (query) => skillDrawer(skills, query, NewChatMessage.PickedMention),
    },
    (trigger) => ({
      clicked: (choice) => ({ ...choice, clicked: true }),
      highlighted: (row) => NewChatMessage.HighlightedDrawerRow({ row, trigger }),
      closed: NewChatMessage.ClosedDrawer({ trigger }),
    }),
  )
