import { serveBrowserFixture } from '../../browser.test-utils.ts'

export const pickTurn = (index: number) => `void (() => {
  const rail = document.querySelector('.turn-rail')
  const press = (key) => rail.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  press('Home')
  for (let step = 0; step < ${index}; step += 1) press('ArrowDown')
  rail.click()
})()`

export const currentTurn = `document.querySelector('.turn-prompt')?.textContent`

export const alignedTurn = (turn: string) => `((turn) => turn && Math.abs(
  turn.getBoundingClientRect().top - document.querySelector('.timeline').getBoundingClientRect().top -
  parseFloat(getComputedStyle(turn).scrollMarginBlockStart)
) < 1)(${turn})`

export const conversationBrowser = () =>
  serveBrowserFixture(import.meta.resolve('./Conversation.window.fixture.ts'), {
    stylesheets: ['tokens', 'styles'],
    extraCss: 'main.sheet { height: 100dvh; }',
  })
