export const pinch = (page: Bun.WebView, x: number, y: number, deltaY: number) =>
  page.cdp('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX: 0,
    deltaY,
    modifiers: 2,
  })
