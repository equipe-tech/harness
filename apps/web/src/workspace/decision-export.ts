import type { ProjectDecision } from '@harness/contracts/project-decisions'

const literalField = (label: string, value: string) => {
  let length = 3

  for (const run of value.matchAll(/`+/gu)) {
    length = Math.max(length, run[0].length + 1)
  }

  const fence = '`'.repeat(length)

  return `**${label}**\n\n${fence}\n${value}\n${fence}`
}

const decisionMarkdown = ({ number, choice, appliesWhen, instead, why }: ProjectDecision) =>
  [
    `## D${number}`,
    literalField('Choice', choice),
    appliesWhen !== null && appliesWhen !== undefined && literalField('Applies when', appliesWhen),
    instead !== null && literalField('Instead', instead),
    why !== null && literalField('Why', why),
  ]
    .filter(Boolean)
    .join('\n\n')

export const decisionExportFile = (decisions: ReadonlyArray<ProjectDecision>) =>
  new File(
    [['# Project decisions', ...decisions.map(decisionMarkdown), ''].join('\n\n')],
    'project-decisions.md',
    { type: 'text/markdown;charset=utf-8' },
  )
