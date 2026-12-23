import { serveBrowserFixture } from '../../browser.test-utils.ts'

export const conversationBrowser = () =>
  serveBrowserFixture(import.meta.resolve('./Conversation.window.fixture.ts'), {
    stylesheets: ['tokens', 'styles'],
    extraCss: 'main.sheet { height: 100dvh; }',
  })
