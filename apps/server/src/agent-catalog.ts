import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { requiredOverrides } from '@harness/agent-loop/worker-delegation'
import type { NamedAgentDefinition } from '@harness/agent-loop/worker-role'
import type { ThreadSettings } from '@harness/contracts/thread-settings'
import { Effect } from 'effect'
import type { FileSystem } from 'effect'

import { listAgentDefinitions } from './agent-definitions.ts'
import { escapeXml, fittingEntries, shortDescription } from './prompt-listing.ts'

const agentEntry = (
  { name, definition: { description, readOnly } }: NamedAgentDefinition,
  overrides: ReadonlyArray<keyof ThreadSettings>,
) =>
  [
    '  <agent>',
    `    <name>${escapeXml(name)}</name>`,
    ...(description
      ? [`    <description>${escapeXml(shortDescription(description))}</description>`]
      : []),
    ...(readOnly ? ['    <read_only>true</read_only>'] : []),
    ...(overrides.length > 0
      ? [`    <requires_override>${overrides.join(', ')}</requires_override>`]
      : []),
    '  </agent>',
  ].join('\n')

const overrideNotice =
  ' An agent with requires_override does not work with the settings this thread started with. Also set each delegate argument that it names.'

export const agentCatalog = (
  fs: FileSystem.FileSystem,
  directory: string,
  home: string,
  models: ReadonlyArray<ModelCapability>,
  coordinator: ThreadSettings,
) =>
  listAgentDefinitions(fs, directory, home).pipe(
    Effect.flatMap(({ agents, unread }) =>
      Effect.forEach(agents, (agent) =>
        Effect.map(requiredOverrides(models, coordinator, agent.definition), (overrides) => ({
          overrides,
          entry: agentEntry(agent, overrides),
        })),
      ).pipe(Effect.map((assessed) => ({ assessed, unread }))),
    ),
    Effect.map(({ assessed, unread }) => {
      const entries = fittingEntries(assessed.map(({ entry }) => entry))

      if (entries.length === 0) {
        return ''
      }

      const omitted = assessed.length - entries.length + unread
      const marked = assessed.slice(0, entries.length).some(({ overrides }) => overrides.length > 0)

      return [
        `The following agent definitions give a worker its own instructions. If you have the delegate tool, pass one of these names as its name argument when the description matches the task.${marked ? overrideNotice : ''}`,
        '',
        '<available_agents>',
        ...entries,
        '</available_agents>',
        ...(omitted > 0 ? [`${omitted} more agent definitions are not listed.`] : []),
      ].join('\n')
    }),
    Effect.orElseSucceed(() => ''),
  )
