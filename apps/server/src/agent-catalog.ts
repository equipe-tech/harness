import type { NamedAgentDefinition } from '@harness/agent-loop/worker-role'
import { Effect } from 'effect'
import type { FileSystem } from 'effect'

import { listAgentDefinitions } from './agent-definitions.ts'
import { escapeXml, fittingEntries, shortDescription } from './prompt-listing.ts'

const agentEntry = ({ name, definition: { description, readOnly } }: NamedAgentDefinition) =>
  [
    '  <agent>',
    `    <name>${escapeXml(name)}</name>`,
    ...(description
      ? [`    <description>${escapeXml(shortDescription(description))}</description>`]
      : []),
    ...(readOnly ? ['    <read_only>true</read_only>'] : []),
    '  </agent>',
  ].join('\n')

export const agentCatalog = (fs: FileSystem.FileSystem, directory: string, home: string) =>
  listAgentDefinitions(fs, directory, home).pipe(
    Effect.map(({ agents, unread }) => {
      const entries = fittingEntries(agents.map(agentEntry))

      if (entries.length === 0) {
        return ''
      }

      const omitted = agents.length - entries.length + unread

      return [
        'The following agent definitions give a worker its own instructions. If you have the delegate tool, pass one of these names as its name argument when the description matches the task.',
        '',
        '<available_agents>',
        ...entries,
        '</available_agents>',
        ...(omitted > 0 ? [`${omitted} more agent definitions are not listed.`] : []),
      ].join('\n')
    }),
    Effect.orElseSucceed(() => ''),
  )
