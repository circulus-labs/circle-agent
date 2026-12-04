// The user driving the agent's browser from the live view (the 浏览器 panel): their clicks, keys
// and typing arrive on the admin socket and are replayed on the page with Playwright's input API.
// While the user has control the agent's page actions wait their turn (see daemon.js).
//
// Coordinates come as fractions of the frame the user sees (0..1), so they do not depend on how
// big the panel is; they are mapped onto the page's viewport here.

const BUTTONS = new Set(['left', 'right', 'middle'])
/** Keys a device may press: Playwright key names (single characters go through `text`). */
const NAMED_KEYS = new Set([
  'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'Space',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
  'Shift', 'Control', 'Alt', 'Meta',
])
const SHORTCUT_KEYS = /^[a-z0-9]$/i
const MAX_TEXT = 2000

export class InputError extends Error {}

const fraction = value => {
  const n = Number(value)
  if (!Number.isFinite(n)) throw new InputError('x and y must be numbers between 0 and 1')
  return Math.min(1, Math.max(0, n))
}

/**
 * Checks one input message from a device and returns it normalized, or throws InputError.
 * Shapes: { type: 'mouse', action: 'move' | 'down' | 'up' | 'wheel', x, y, button?, clickCount?, dx?, dy? }
 *         { type: 'key', action: 'press' | 'down' | 'up', key, modifiers? }
 *         { type: 'text', text }
 *         { type: 'nav', action: 'open' | 'back' | 'forward' | 'reload', url? }
 */
export function parseInput(input) {
  if (typeof input !== 'object' || input === null) throw new InputError('input must be an object')
  switch (input.type) {
    case 'mouse': {
      if (!['move', 'down', 'up', 'wheel'].includes(input.action)) throw new InputError('mouse action must be move, down, up or wheel')
      const out = { type: 'mouse', action: input.action, x: fraction(input.x), y: fraction(input.y) }
      if (input.action === 'down' || input.action === 'up') {
        out.button = BUTTONS.has(input.button) ? input.button : 'left'
        out.clickCount = Math.min(3, Math.max(1, Math.trunc(Number(input.clickCount) || 1)))
      }
      if (input.action === 'wheel') {
        const clamp = v => Math.min(3000, Math.max(-3000, Number(v) || 0))
        out.dx = clamp(input.dx)
        out.dy = clamp(input.dy)
      }
      return out
    }
    case 'key': {
      if (!['press', 'down', 'up'].includes(input.action)) throw new InputError('key action must be press, down or up')
      const key = String(input.key ?? '')
      if (!NAMED_KEYS.has(key) && !(input.action === 'press' && SHORTCUT_KEYS.test(key))) throw new InputError(`unsupported key "${key.slice(0, 20)}"`)
      const modifiers = Array.isArray(input.modifiers) ? input.modifiers.filter(m => ['Shift', 'Alt', 'ControlOrMeta'].includes(m)) : []
      // A bare letter is typing, not a key: it comes as text. Only shortcuts press one.
      if (SHORTCUT_KEYS.test(key) && !modifiers.includes('ControlOrMeta')) throw new InputError('type characters with a text input')
      return { type: 'key', action: input.action, key, modifiers }
    }
    case 'text': {
      const text = String(input.text ?? '')
      if (!text || text.length > MAX_TEXT) throw new InputError(`text must be 1 to ${MAX_TEXT} characters`)
      return { type: 'text', text }
    }
    case 'nav': {
      if (!['open', 'back', 'forward', 'reload'].includes(input.action)) throw new InputError('nav action must be open, back, forward or reload')
      if (input.action !== 'open') return { type: 'nav', action: input.action }
      let url
      try {
        url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(String(input.url ?? '')) ? String(input.url) : `https://${input.url}`)
      } catch {
        throw new InputError('not a web address')
      }
      if (!['http:', 'https:'].includes(url.protocol)) throw new InputError('only http and https pages can be opened')
      return { type: 'nav', action: 'open', url: url.href }
    }
    default:
      throw new InputError('input type must be mouse, key, text or nav')
  }
}

/** Replays one parsed input on `page` (a Playwright Page). */
export async function applyInput(page, input) {
  const size = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })))
  const at = () => [Math.round(input.x * (size.width - 1)), Math.round(input.y * (size.height - 1))]
  switch (input.type) {
    case 'mouse': {
      const [x, y] = at()
      if (input.action === 'move') return page.mouse.move(x, y)
      if (input.action === 'wheel') {
        await page.mouse.move(x, y)
        return page.mouse.wheel(input.dx, input.dy)
      }
      await page.mouse.move(x, y)
      if (input.action === 'down') return page.mouse.down({ button: input.button, clickCount: input.clickCount })
      return page.mouse.up({ button: input.button, clickCount: input.clickCount })
    }
    case 'key': {
      const key = input.key === 'Space' ? ' ' : input.key
      if (input.action === 'down') return page.keyboard.down(key)
      if (input.action === 'up') return page.keyboard.up(key)
      return page.keyboard.press([...input.modifiers, key].join('+'))
    }
    case 'text':
      return page.keyboard.insertText(input.text)
    case 'nav':
      if (input.action === 'open') return page.goto(input.url, { waitUntil: 'commit', timeout: 30_000 })
      if (input.action === 'back') return page.goBack({ waitUntil: 'commit', timeout: 15_000 })
      if (input.action === 'forward') return page.goForward({ waitUntil: 'commit', timeout: 15_000 })
      return page.reload({ waitUntil: 'commit', timeout: 30_000 })
  }
}
