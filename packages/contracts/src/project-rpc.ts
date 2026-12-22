import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { ProjectCheckout } from './checkout.ts'
import {
  FolderPath,
  ProjectChoice,
  ProjectDefaults,
  ProjectFolder,
  ProjectName,
  ProjectNamingChange,
  ProjectNamingSettings,
  ProjectSummary,
  ProjectTarget,
} from './project-folders.ts'
import { WorkspaceError } from './workspace-error.ts'

export const projectRpcs = [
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
    payload: { path: FolderPath },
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
  Rpc.make('GetProjectNamingSettings', {
    payload: { project: FolderPath },
    success: ProjectNamingSettings,
    error: WorkspaceError,
  }),
  Rpc.make('UpdateProjectNamingSetting', {
    payload: { project: FolderPath, change: ProjectNamingChange },
    success: ProjectNamingSettings,
    error: WorkspaceError,
  }),
  Rpc.make('SetProjectNamingSettings', {
    payload: { project: FolderPath, ...ProjectNamingSettings.fields },
    success: ProjectNamingSettings,
    error: WorkspaceError,
  }),
  Rpc.make('SetDefaultFolder', {
    payload: { path: FolderPath },
    success: ProjectDefaults,
    error: WorkspaceError,
  }),
  Rpc.make('GetProjectCheckout', {
    payload: { project: Schema.NonEmptyString },
    success: ProjectCheckout,
    error: WorkspaceError,
  }),
] as const
