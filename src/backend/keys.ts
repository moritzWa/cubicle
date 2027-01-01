/**
 * Key chords for the macOS computers: the xdotool-style names the Linux
 * computers take ("ctrl+l", "Return", "cmd+shift+4"), turned into either a
 * cua-spacesd key press (the Cua-Spaces path) or a Cua Driver tool call (the
 * direct Lume path). No Cua process or file is touched here.
 */
const MODS: Record<string, string> = {
  ctrl: 'KEY_CONTROL', control: 'KEY_CONTROL', shift: 'KEY_SHIFT', alt: 'KEY_ALT', option: 'KEY_ALT', opt: 'KEY_ALT',
  cmd: 'KEY_META', command: 'KEY_META', meta: 'KEY_META', super: 'KEY_META', win: 'KEY_META', fn: 'KEY_FN',
}
const NAMED: Record<string, string> = {
  return: 'KEY_ENTER', enter: 'KEY_ENTER', kp_enter: 'KEY_NUMPAD_ENTER', tab: 'KEY_TAB', escape: 'KEY_ESCAPE', esc: 'KEY_ESCAPE',
  space: 'KEY_SPACE', backspace: 'KEY_BACKSPACE', delete: 'KEY_DELETE', del: 'KEY_DELETE', insert: 'KEY_INSERT',
  home: 'KEY_HOME', end: 'KEY_END', pageup: 'KEY_PAGE_UP', page_up: 'KEY_PAGE_UP', prior: 'KEY_PAGE_UP',
  pagedown: 'KEY_PAGE_DOWN', page_down: 'KEY_PAGE_DOWN', next: 'KEY_PAGE_DOWN', up: 'KEY_ARROW_UP', down: 'KEY_ARROW_DOWN',
  left: 'KEY_ARROW_LEFT', right: 'KEY_ARROW_RIGHT', minus: 'KEY_MINUS', equal: 'KEY_EQUAL', comma: 'KEY_COMMA',
  period: 'KEY_PERIOD', slash: 'KEY_SLASH', backslash: 'KEY_BACKSLASH', semicolon: 'KEY_SEMICOLON', quote: 'KEY_QUOTE',
  apostrophe: 'KEY_QUOTE', grave: 'KEY_BACKQUOTE', backquote: 'KEY_BACKQUOTE', bracketleft: 'KEY_BRACKET_LEFT', bracketright: 'KEY_BRACKET_RIGHT',
  '-': 'KEY_MINUS', '=': 'KEY_EQUAL', ',': 'KEY_COMMA', '.': 'KEY_PERIOD', '/': 'KEY_SLASH', ';': 'KEY_SEMICOLON', "'": 'KEY_QUOTE', '`': 'KEY_BACKQUOTE', '[': 'KEY_BRACKET_LEFT', ']': 'KEY_BRACKET_RIGHT', '\\': 'KEY_BACKSLASH',
}

type Chord = { modifiers: string[]; main: string }

function parseChord(chord: string): Chord {
  const parts = chord.split('+').map((s) => s.trim()).filter(Boolean)
  if (chord.endsWith('++')) parts.push('+')
  const main = parts.pop()
  if (!main) throw new Error(`no key in "${chord}"`)
  const modifiers = parts.map((m) => {
    if (!MODS[m.toLowerCase()]) throw new Error(`unknown modifier "${m}" in "${chord}"`)
    return m.toLowerCase()
  })
  return { modifiers, main }
}

/** "ctrl+l", "Return", "cmd+shift+4" to a cua-spacesd key press. */
export function keyPress(chord: string) {
  const { modifiers: mods, main } = parseChord(chord)
  const modifiers = mods.map((m) => MODS[m]!)
  const k = main.toLowerCase()
  let key: Record<string, string>
  if (NAMED[k]) key = { named: NAMED[k]! }
  else if (MODS[k]) key = { named: MODS[k]! }
  else if (/^f([1-9]|1\d|2[0-4])$/.test(k)) key = { named: `KEY_${k.toUpperCase()}` }
  else if (/^[a-z]$/.test(k)) key = { named: `KEY_${k.toUpperCase()}` }
  else if (/^[0-9]$/.test(k)) key = { named: `KEY_DIGIT_${k}` }
  else if ([...main].length === 1) key = { character: main }
  else throw new Error(`unknown key "${main}"`)
  return { press: modifiers.length ? { key, modifiers } : { key } }
}

const DRIVER_MODS: Record<string, string> = {
  ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'option', option: 'option', opt: 'option',
  cmd: 'cmd', command: 'cmd', meta: 'cmd', super: 'cmd', win: 'cmd', fn: 'fn',
}
// Cua Driver's key vocabulary (press_key): return, tab, escape, space, delete, arrows, home, end, pageup, pagedown, f1-f12, letters, digits.
const DRIVER_NAMED: Record<string, string> = {
  return: 'return', enter: 'return', kp_enter: 'return', tab: 'tab', escape: 'escape', esc: 'escape', space: 'space',
  backspace: 'delete', delete: 'forwarddelete', del: 'forwarddelete',
  home: 'home', end: 'end', pageup: 'pageup', page_up: 'pageup', prior: 'pageup', pagedown: 'pagedown', page_down: 'pagedown', next: 'pagedown',
  up: 'up', down: 'down', left: 'left', right: 'right',
}

const PUNCT: Record<string, string> = {
  minus: '-', equal: '=', comma: ',', period: '.', slash: '/', backslash: '\\', semicolon: ';', quote: "'", apostrophe: "'",
  grave: '`', backquote: '`', bracketleft: '[', bracketright: ']',
}

export type DriverCall = { tool: string; args: Record<string, unknown> }

/**
 * A chord as a Cua Driver call on the frontmost app: press_key with modifiers for chords with
 * modifiers, press_key for a named key, type_text for a lone character
 * (punctuation, "@", accented letters), which have no key name.
 */
export function driverKey(chord: string): DriverCall {
  const parsed = parseChord(chord)
  const mods = parsed.modifiers
  const main = PUNCT[parsed.main.toLowerCase()] ?? parsed.main
  const modifiers = mods.map((m) => DRIVER_MODS[m]!)
  const k = main.toLowerCase()
  let key: string
  if (DRIVER_NAMED[k]) key = DRIVER_NAMED[k]!
  else if (DRIVER_MODS[k]) throw new Error(`"${main}" is a modifier, not a key; use it as a prefix (e.g. "${main}+a")`)
  else if (/^f([1-9]|1[0-2])$/.test(k)) key = k
  else if (/^[a-z0-9]$/.test(k)) key = k
  else if ([...main].length === 1) {
    if (modifiers.length) return { tool: 'press_key', args: { scope: 'desktop', key: main, modifiers } }
    return { tool: 'type_text', args: { scope: 'desktop', text: main } }
  } else throw new Error(`unknown key "${main}"`)
  // Cua Driver 0.91 dropped the hotkey tool; press_key takes the modifiers.
  return { tool: 'press_key', args: { scope: 'desktop', key, ...(modifiers.length ? { modifiers } : {}) } }
}
