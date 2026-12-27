import type { ITheme } from '@xterm/xterm'

import type { TerminalPresetName } from '../settings/terminal-preferences.ts'

type Colors = readonly [screen: string, normal: string, bright: string]

type Preset = { readonly dark: Colors; readonly light?: Colors }

const presets = {
  Catppuccin: {
    light: [
      '#eff1f5 #4c4f69 #dc8a78 #eff1f5 #dc8a78 #eff1f5',
      '#bcc0cc #d20f39 #40a02b #df8e1d #1e66f5 #ea76cb #179299 #5c5f77',
      '#acb0be #e7103f #46b02f #e49931 #3878f6 #ef95d7 #19a1a8 #6c6f85',
    ],
    dark: [
      '#1e1e2e #cdd6f4 #f5e0dc #1e1e2e #f5e0dc #1e1e2e',
      '#45475a #f38ba8 #a6e3a1 #f9e2af #89b4fa #f5c2e7 #94e2d5 #bac2de',
      '#585b70 #f7aec2 #c2ecbf #fcd682 #aeccfc #f398da #b1eae1 #a6adc8',
    ],
  },
  'Tokyo Night': {
    light: [
      '#e1e2e7 #3760bf #3760bf #e1e2e7 #99a7df #3760bf',
      '#e9e9ed #f52a65 #587539 #8c6c3e #2e7de9 #9854f1 #007197 #6172b0',
      '#a1a6c5 #ff4774 #5c8524 #a27629 #358aff #a463ff #007ea8 #3760bf',
    ],
    dark: [
      '#1a1b26 #c0caf5 #c0caf5 #1a1b26 #283457 #c0caf5',
      '#15161e #f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff #a9b1d6',
      '#414868 #ff899d #9fe044 #faba4a #8db0ff #c7a9ff #a4daff #c0caf5',
    ],
  },
  Gruvbox: {
    light: [
      '#fbf1c7 #3c3836 #3c3836 #fbf1c7 #3c3836 #fbf1c7',
      '#fbf1c7 #cc241d #98971a #d79921 #458588 #b16286 #689d6a #7c6f64',
      '#928374 #9d0006 #79740e #b57614 #076678 #8f3f71 #427b58 #3c3836',
    ],
    dark: [
      '#282828 #ebdbb2 #ebdbb2 #282828 #665c54 #ebdbb2',
      '#282828 #cc241d #98971a #d79921 #458588 #b16286 #689d6a #a89984',
      '#928374 #fb4934 #b8bb26 #fabd2f #83a598 #d3869b #8ec07c #ebdbb2',
    ],
  },
  'Rose Pine': {
    light: [
      '#faf4ed #575279 #575279 #faf4ed #dfdad9 #575279',
      '#f2e9e1 #b4637a #286983 #ea9d34 #56949f #907aa9 #d7827e #575279',
      '#9893a5 #b4637a #286983 #ea9d34 #56949f #907aa9 #d7827e #575279',
    ],
    dark: [
      '#191724 #e0def4 #e0def4 #191724 #403d52 #e0def4',
      '#26233a #eb6f92 #31748f #f6c177 #9ccfd8 #c4a7e7 #ebbcba #e0def4',
      '#6e6a86 #eb6f92 #31748f #f6c177 #9ccfd8 #c4a7e7 #ebbcba #e0def4',
    ],
  },
  Solarized: {
    light: [
      '#fdf6e3 #657b83 #657b83 #eee8d5 #eee8d5 #586e75',
      '#073642 #dc322f #859900 #b58900 #268bd2 #d33682 #2aa198 #bbb5a2',
      '#002b36 #cb4b16 #586e75 #657b83 #839496 #6c71c4 #93a1a1 #fdf6e3',
    ],
    dark: [
      '#002b36 #839496 #839496 #073642 #073642 #93a1a1',
      '#073642 #dc322f #859900 #b58900 #268bd2 #d33682 #2aa198 #eee8d5',
      '#335e69 #cb4b16 #586e75 #657b83 #839496 #6c71c4 #93a1a1 #fdf6e3',
    ],
  },
  GitHub: {
    light: [
      '#ffffff #1f2328 #0969da #3c9cff #1f2328 #ffffff',
      '#1f2328 #cf222e #116329 #4d2d00 #0969da #8250df #1b7c83 #59636e',
      '#393f46 #a40e26 #1a7f37 #633c01 #218bff #a475f9 #3192aa #818b98',
    ],
    dark: [
      '#0d1117 #f0f6fc #2f81f7 #6fc1ff #f0f6fc #0d1117',
      '#2f3742 #ff7b72 #3fb950 #d29922 #58a6ff #be8fff #39c5cf #f0f6fc',
      '#656c76 #ffa198 #56d364 #e3b341 #79c0ff #d2a8ff #56d4dd #ffffff',
    ],
  },
  Dracula: {
    dark: [
      '#282a36 #f8f8f2 #f8f8f2 #282a36 #44475a #ffffff',
      '#21222c #ff5555 #50fa7b #f1fa8c #bd93f9 #ff79c6 #8be9fd #f8f8f2',
      '#6272a4 #ff6e6e #69ff94 #ffffa5 #d6acff #ff92df #a4ffff #ffffff',
    ],
  },
  Nord: {
    dark: [
      '#2e3440 #d8dee9 #eceff4 #282828 #eceff4 #4c566a',
      '#3b4252 #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #88c0d0 #e5e9f0',
      '#596377 #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #8fbcbb #eceff4',
    ],
  },
} satisfies Record<TerminalPresetName, Preset>

const screenKeys = [
  'background',
  'foreground',
  'cursor',
  'cursorAccent',
  'selectionBackground',
  'selectionForeground',
] as const

const normalKeys = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const

const brightKeys = [
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const

const named = <K extends string>(keys: ReadonlyArray<K>, colors: string) => {
  const values = colors.split(' ')

  return keys.map((key, index) => [key, values[index] ?? '#808080'] as const)
}

export const presetPalette = (name: TerminalPresetName, mode: 'light' | 'dark'): ITheme => {
  const preset: Preset = presets[name]
  const [screen, normal, bright] = preset[mode] ?? preset.dark

  return Object.fromEntries([
    ...named(screenKeys, screen),
    ...named(normalKeys, normal),
    ...named(brightKeys, bright),
  ])
}
