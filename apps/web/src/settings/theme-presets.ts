import type { ColorMode, Palette } from './theme-colors.ts'

export type PresetColors = Pick<
  Palette,
  | 'canvas'
  | 'sidebar'
  | 'surface'
  | 'surfaceRaised'
  | 'sidebarSelection'
  | 'messageSurface'
  | 'codeBackground'
  | 'text'
  | 'textMuted'
  | 'accent'
  | 'keyword'
  | 'string'
  | 'entity'
>

type Preset = {
  readonly name: string
  readonly colors: { readonly [Role in keyof PresetColors]: readonly [light: string, dark: string] }
}

export const themePresets: ReadonlyArray<Preset> = [
  {
    name: 'Horizon',
    colors: {
      canvas: ['#fafafb', '#0c0d0f'],
      sidebar: ['#f3f3f5', '#08090a'],
      surface: ['#f1f1f3', '#121316'],
      surfaceRaised: ['#ffffff', '#1a1b1e'],
      sidebarSelection: ['#e1e1e5', '#222326'],
      messageSurface: ['#eeeef0', '#1d1e21'],
      codeBackground: ['#f4f4f6', '#121316'],
      text: ['#1b1c1f', '#f0f0f1'],
      textMuted: ['#66686d', '#96989c'],
      accent: ['#1d1e21', '#e1e2e4'],
      keyword: ['#743fa0', '#c8b5ef'],
      string: ['#176454', '#9acebd'],
      entity: ['#234fa0', '#aac8f2'],
    },
  },
  {
    name: 'Onyx',
    colors: {
      canvas: ['#ffffff', '#000000'],
      sidebar: ['#f6f6f7', '#050506'],
      surface: ['#f8f8f9', '#0b0b0c'],
      surfaceRaised: ['#ffffff', '#19191b'],
      sidebarSelection: ['#e6e6e9', '#1b1b1e'],
      messageSurface: ['#efeff1', '#141416'],
      codeBackground: ['#f6f6f7', '#09090b'],
      text: ['#171719', '#ededee'],
      textMuted: ['#5e5e65', '#a0a0a8'],
      accent: ['#09090b', '#fafafa'],
      keyword: ['#743fa0', '#c8b5ef'],
      string: ['#176454', '#9acebd'],
      entity: ['#234fa0', '#aac8f2'],
    },
  },
  {
    name: 'T3 Code',
    colors: {
      canvas: ['#fcfcfc', '#0a0a0a'],
      sidebar: ['#f5f5f6', '#000000'],
      surface: ['#f7f7f8', '#111111'],
      surfaceRaised: ['#ffffff', '#1e1e20'],
      sidebarSelection: ['#e9e9ed', '#19191b'],
      messageSurface: ['#f0f0f3', '#171719'],
      codeBackground: ['#f6f6f8', '#101012'],
      text: ['#27272a', '#f5f5f5'],
      textMuted: ['#62626c', '#a3a3a7'],
      accent: ['#1b4ed8', '#3066e8'],
      keyword: ['#b21e65', '#ff90b8'],
      string: ['#075e48', '#89dbbe'],
      entity: ['#4631ad', '#b5a0ff'],
    },
  },
  {
    name: 'T3 Chat',
    colors: {
      canvas: ['#fcf8fc', '#1e1922'],
      sidebar: ['#f3eaf3', '#171219'],
      surface: ['#f8f1f7', '#27212b'],
      surfaceRaised: ['#fffcfe', '#342d39'],
      sidebarSelection: ['#e9d6e6', '#3c2838'],
      messageSurface: ['#f2dfed', '#352736'],
      codeBackground: ['#f8f2f8', '#19151e'],
      text: ['#48233e', '#f3ecf4'],
      textMuted: ['#72546d', '#bcaabb'],
      accent: ['#b51e68', '#bc286d'],
      keyword: ['#a01f66', '#f498c1'],
      string: ['#306352', '#addac1'],
      entity: ['#70419f', '#c8a7ff'],
    },
  },
  {
    name: 'Iris',
    colors: {
      canvas: ['#faf9fd', '#17161e'],
      sidebar: ['#efedf6', '#121119'],
      surface: ['#f4f2f9', '#211f2b'],
      surfaceRaised: ['#ffffff', '#302d3e'],
      sidebarSelection: ['#dfd9f3', '#36304d'],
      messageSurface: ['#ebe6fb', '#30294a'],
      codeBackground: ['#f5f3fa', '#13121a'],
      text: ['#292438', '#eae8f5'],
      textMuted: ['#615a77', '#b0aac7'],
      accent: ['#6942c2', '#b49af9'],
      keyword: ['#893a85', '#da9ee6'],
      string: ['#206551', '#9dd9bd'],
      entity: ['#4f39bd', '#bca8ff'],
    },
  },
  {
    name: 'Blue Hour',
    colors: {
      canvas: ['#f9fbfd', '#10161f'],
      sidebar: ['#edf2f7', '#0b1119'],
      surface: ['#f0f5fa', '#17202b'],
      surfaceRaised: ['#ffffff', '#222f3e'],
      sidebarSelection: ['#d6e6f5', '#21364c'],
      messageSurface: ['#e0edf9', '#1e3247'],
      codeBackground: ['#f0f5fa', '#0c121a'],
      text: ['#1c2d42', '#e2ebf5'],
      textMuted: ['#526780', '#9caec2'],
      accent: ['#12649a', '#83c8fb'],
      keyword: ['#723bac', '#c5a6ff'],
      string: ['#066453', '#90d7c4'],
      entity: ['#205e9d', '#8bc6ff'],
    },
  },
  {
    name: 'Estuary',
    colors: {
      canvas: ['#f8fbfa', '#101916'],
      sidebar: ['#eaf2ef', '#0b1311'],
      surface: ['#f0f6f3', '#18231f'],
      surfaceRaised: ['#ffffff', '#23322d'],
      sidebarSelection: ['#d2e8df', '#223f36'],
      messageSurface: ['#dcefe7', '#1c382f'],
      codeBackground: ['#edf5f2', '#0c1412'],
      text: ['#1c3029', '#e1eee9'],
      textMuted: ['#4d695f', '#9fb8ae'],
      accent: ['#086b50', '#75d9b4'],
      keyword: ['#754798', '#c6a7ec'],
      string: ['#1d6651', '#94d9af'],
      entity: ['#165e89', '#89cbdc'],
    },
  },
  {
    name: 'Orchard',
    colors: {
      canvas: ['#fbfaf5', '#191a15'],
      sidebar: ['#efeee5', '#12130f'],
      surface: ['#f5f4ed', '#22231c'],
      surfaceRaised: ['#fffef9', '#303226'],
      sidebarSelection: ['#e2e6ce', '#353b28'],
      messageSurface: ['#ebeddc', '#303625'],
      codeBackground: ['#f4f3ea', '#141510'],
      text: ['#303221', '#eceee0'],
      textMuted: ['#60654b', '#b2b69f'],
      accent: ['#59682d', '#c4d68a'],
      keyword: ['#8e4833', '#efac8c'],
      string: ['#4c632c', '#bed993'],
      entity: ['#765413', '#e8c582'],
    },
  },
  {
    name: 'Kiln',
    colors: {
      canvas: ['#fcfaf7', '#1b1715'],
      sidebar: ['#f3eee9', '#13100f'],
      surface: ['#f7f3ef', '#251f1c'],
      surfaceRaised: ['#fffefd', '#342c28'],
      sidebarSelection: ['#eaded4', '#413028'],
      messageSurface: ['#f4e5da', '#392921'],
      codeBackground: ['#f5f0eb', '#151210'],
      text: ['#342a26', '#f2eae5'],
      textMuted: ['#715f55', '#bcaea4'],
      accent: ['#a14322', '#ef9a72'],
      keyword: ['#a33d38', '#fb9b86'],
      string: ['#426534', '#bccd93'],
      entity: ['#79488e', '#d8b2e8'],
    },
  },
]

type SinglePreset = Pick<
  Palette,
  'canvas' | 'accent' | 'text' | 'keyword' | 'string' | 'entity'
> & {
  readonly name: string
  readonly appearance: ColorMode
}

export const singlePresets: ReadonlyArray<SinglePreset> = [
  {
    name: 'Graphite Light',
    appearance: 'light',
    canvas: '#fafafa',
    text: '#202024',
    accent: '#202024',
    keyword: '#792bb0',
    string: '#166346',
    entity: '#2562a0',
  },
  {
    name: 'GitHub Light',
    appearance: 'light',
    canvas: '#ffffff',
    text: '#1f2328',
    accent: '#0969da',
    keyword: '#cf222e',
    string: '#0a3069',
    entity: '#6639ba',
  },
  {
    name: 'Solarized Light',
    appearance: 'light',
    canvas: '#fdf6e3',
    text: '#475e64',
    accent: '#2176b5',
    keyword: '#859900',
    string: '#2aa198',
    entity: '#268bd2',
  },
  {
    name: 'Graphite Dark',
    appearance: 'dark',
    canvas: '#121212',
    text: '#ebebeb',
    accent: '#ebebeb',
    keyword: '#d2a4ff',
    string: '#8cd5ad',
    entity: '#92bdf1',
  },
  {
    name: 'One Dark',
    appearance: 'dark',
    canvas: '#282c34',
    text: '#c8ced9',
    accent: '#61afef',
    keyword: '#c678dd',
    string: '#98c379',
    entity: '#61afef',
  },
  {
    name: 'Rosé Pine',
    appearance: 'dark',
    canvas: '#191724',
    text: '#e0def4',
    accent: '#ebbcba',
    keyword: '#c4a7e7',
    string: '#f6c177',
    entity: '#9ccfd8',
  },
  {
    name: 'Tokyo Night',
    appearance: 'dark',
    canvas: '#1a1b26',
    text: '#c0caf5',
    accent: '#7aa2f7',
    keyword: '#bb9af7',
    string: '#9ece6a',
    entity: '#7dcfff',
  },
  {
    name: 'Dracula',
    appearance: 'dark',
    canvas: '#282a36',
    text: '#f8f8f2',
    accent: '#bd93f9',
    keyword: '#ff79c6',
    string: '#f1fa8c',
    entity: '#50fa7b',
  },
]
