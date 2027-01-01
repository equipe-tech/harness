import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { GitHubRemote } from './github-links.ts'
import { ThreadId } from './ids.ts'
import {
  FolderPath,
  NamingChange,
  NamingSettings,
  ProjectChoice,
  ProjectDefaults,
  ProjectFolder,
  ProjectName,
  ProjectSummary,
  ProjectTarget,
} from './project-folders.ts'
import { CreateThread } from './thread-input.ts'
import { WorkspaceError } from './workspace-error.ts'

export const projectRpcs = [
  Rpc.make('GetRemoteThreadStart', {
    payload: CreateThread,
    success: ThreadId,
    error: WorkspaceError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: 'error' }),
  Rpc.make('InspectProjectTarget', {
    payload: { path: FolderPath },
    success: ProjectTarget,
    error: WorkspaceError,
  }),
  Rpc.make('BrowseFolders', {
    payload: { path: Schema.String.check(Schema.isMaxLength(1024)) },
    success: Schema.Array(ProjectFolder),
    error: WorkspaceError,
  }),
  Rpc.make('AddProject', {
    payload: { path: FolderPath, expectedOrigin: Schema.optionalKey(GitHubRemote) },
    success: ProjectChoice,
    error: WorkspaceError,
  }),
  Rpc.make('ListProjects', { success: Schema.Array(ProjectSummary), error: WorkspaceError }),
  Rpc.make('RenameProject', {
    payload: { path: Schema.NonEmptyString, name: ProjectName },
    success: ProjectChoice,
    error: WorkspaceError,
  }),
  Rpc.make('RemoveProject', {
    payload: { path: Schema.NonEmptyString },
    error: WorkspaceError,
  }),
  Rpc.make('GetProjectDefaults', { success: ProjectDefaults, error: WorkspaceError }),
  Rpc.make('GetNamingSettings', { success: NamingSettings, error: WorkspaceError }),
  Rpc.make('UpdateNamingSetting', {
    payload: { change: NamingChange },
    success: NamingSettings,
    error: WorkspaceError,
  }),
  Rpc.make('SetDefaultFolder', {
    payload: { path: FolderPath },
    success: ProjectDefaults,
    error: WorkspaceError,
  }),
] as const
