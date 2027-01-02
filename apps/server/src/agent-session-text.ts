const leadingBlocksEnd = (text: string, block: RegExp) => {
  let end = 0

  block.lastIndex = 0

  while (block.test(text)) {
    end = block.lastIndex
  }

  return end
}

const uiOutput =
  /<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>\s*/y

const commandBlock = /<command-(name|message|args)>[\s\S]*?<\/command-\1>\s*/y

const scratchReminder =
  /^<system-reminder>\s*The user started this session without choosing a project folder, so your working directory is a scratch workspace the app created for it:[\s\S]*?<\/system-reminder>(?:\r?\n)?/u

type PromptText = { readonly text: string; readonly titleText: string }

const isShellOutput = (text: string) => {
  if (text.startsWith('<bash-stderr>')) {
    return text.endsWith('</bash-stderr>')
  }

  if (!text.startsWith('<bash-stdout>')) {
    return false
  }

  return (
    text.endsWith('</bash-stdout>') ||
    (text.endsWith('</bash-stderr>') && /<\/bash-stdout>\s*<bash-stderr>/u.test(text))
  )
}

const commandPart = (text: string, part: RegExp) => part.exec(text)?.[1]?.trim() ?? ''

const slashCommand = (text: string): PromptText | undefined => {
  if (
    !/^<command-(?:name|message)>/u.test(text) ||
    leadingBlocksEnd(text, commandBlock) !== text.length
  ) {
    return undefined
  }

  const message = commandPart(text, /<command-message>([^<]*)<\/command-message>/u)
  const written = commandPart(text, /<command-name>([^<]*)<\/command-name>/u)
  const args = commandPart(text, /<command-args>([\s\S]*?)<\/command-args>/u)
  const name = written === '' ? `/${message}` : written

  return { text: args === '' ? name : `${name} ${args}`, titleText: args }
}

const isClaudeInterface = (text: string, outputEnd: number) =>
  outputEnd === text.length ||
  text.startsWith('<task-notification>') ||
  isShellOutput(text) ||
  /^\[Request interrupted by user(?: for tool use)?\]$/u.test(text)

export const claudePrompt = (text: string): PromptText => {
  const reminder = scratchReminder.exec(text)

  if (reminder !== null) {
    const request = text.slice(reminder[0].length)

    return { text: request, titleText: request }
  }

  const outputEnd = leadingBlocksEnd(text, uiOutput)

  if (isClaudeInterface(text, outputEnd)) {
    return { text: '', titleText: '' }
  }

  const shellInput = /^<bash-input>([\s\S]*)<\/bash-input>$/u.exec(text)?.[1]

  if (shellInput !== undefined) {
    return { text: `!${shellInput}`, titleText: '' }
  }

  return (
    slashCommand(text) ?? {
      text,
      titleText: text.slice(outputEnd || leadingBlocksEnd(text, commandBlock)),
    }
  )
}

export const claudeTitle = (title: string | undefined) => {
  const trimmed = title?.trim()

  return trimmed && claudePrompt(trimmed).text === trimmed ? trimmed : undefined
}

const claudePreamble =
  /^(?:\s*(?:<(system-reminder|ide_opened_file|ide_selection)>[\s\S]*?<\/\1>|<project id="chan_[^"\s]+" type="project">(?:[\s\S]*?<\/project>|$)))+/u

const codexPreamble =
  /^(?:\s*(?:<(recommended_plugins|environment_context|user_instructions|INSTRUCTIONS|in-app-browser-context|external_codex_apps_open_page|image|user_action)(?:\s[^>]*)?>[\s\S]*?<\/\1>|# AGENTS\.md instructions\b[^\n]*|## My request for Codex:|Codex could not read the local image at `[^`\n]*`:[^\n]*))+/u

const codexShellCommand = /^\s*<user_shell_command>/u

const wakeEnvelope = /^\s*<wake(?:\s[^>]*)?>([\s\S]*?)(?:<\/wake>|$)/u

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const titleGraphemes = 100

const firstLine = (text: string) => {
  const line = text.trim().split('\n', 1)[0] ?? ''

  return Array.from(graphemes.segment(line.slice(0, titleGraphemes * 16)), ({ segment }) => segment)
    .slice(0, titleGraphemes)
    .join('')
    .trim()
}

export const requestTitle = (provider: 'Claude' | 'Codex', text: string) => {
  if (provider === 'Codex' && codexShellCommand.test(text)) {
    return undefined
  }

  const request = text
    .replace(provider === 'Codex' ? codexPreamble : claudePreamble, '')
    .replace(wakeEnvelope, '$1')

  return firstLine(request) || undefined
}
