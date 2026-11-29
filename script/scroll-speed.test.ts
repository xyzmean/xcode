import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { getIsInteractive, setIsInteractive } from '../src/bootstrap/state.js'
import scrollSpeed from '../src/commands/scroll-speed/index.js'
import {
  computeWheelStep,
  initWheelAccel,
  refreshWheelAccel,
  SCROLL_SPEED_ENV,
} from '../src/components/ScrollKeybindingHandler.js'
import { render } from '../src/ink.js'
import instances from '../src/ink/instances.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../src/ink/parse-keypress.js'
import type { LocalJSXCommandContext } from '../src/types/command.js'

test('scroll speed is offered only in fullscreen interactive sessions', () => {
  const originalFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  const originalInteractive = getIsInteractive()
  try {
    process.env.CLAUDE_CODE_NO_FLICKER = '1'
    setIsInteractive(false)
    expect(scrollSpeed.isEnabled()).toBe(false)
    setIsInteractive(true)
    expect(scrollSpeed.isEnabled()).toBe(true)
    process.env.CLAUDE_CODE_NO_FLICKER = '0'
    expect(scrollSpeed.isEnabled()).toBe(false)
  } finally {
    setIsInteractive(originalInteractive)
    if (originalFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = originalFullscreen
  }
})

test('the existing wheel state refreshes on a new speed and all wheel profiles use it', () => {
  const original = process.env[SCROLL_SPEED_ENV]
  try {
    process.env[SCROLL_SPEED_ENV] = '2'
    const previous = refreshWheelAccel(null)
    expect(previous.base).toBe(2)
    expect(refreshWheelAccel(previous)).toBe(previous)
    process.env[SCROLL_SPEED_ENV] = '8'
    const changed = refreshWheelAccel(previous)
    expect(changed).not.toBe(previous)
    expect(changed.base).toBe(8)
    expect(computeWheelStep(initWheelAccel(false, 8), 1, 1000)).toBe(8)
    expect(computeWheelStep(initWheelAccel(true, 8), 1, 1000)).toBe(8)
    const highRate = initWheelAccel(false, 2, true)
    expect(computeWheelStep(highRate, 1, 1000)).toBe(6)
    expect(computeWheelStep(highRate, 1, 1010)).toBe(2)
    expect(computeWheelStep(initWheelAccel(false, 0.25), 1, 1000)).toBe(1)
  } finally {
    if (original === undefined) delete process.env[SCROLL_SPEED_ENV]
    else process.env[SCROLL_SPEED_ENV] = original
  }
})

test('dialog previews, cancels, saves, and removes just the user speed override', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xcode-scroll-speed-'))
  const settings = join(dir, 'settings.json')
  const originalDir = process.env.CLAUDE_CONFIG_DIR
  const originalSpeed = process.env[SCROLL_SPEED_ENV]
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env[SCROLL_SPEED_ENV] = '3'
  writeFileSync(settings, JSON.stringify({ env: { [SCROLL_SPEED_ENV]: '3', KEEP_ME: 'yes' } }))

  async function openDialog(keys: string[], verifyPreview?: () => void): Promise<string | undefined> {
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream
    let result: string | undefined
    const { call } = await scrollSpeed.load()
    const node = await call(value => { result = value }, { messages: [] } as unknown as LocalJSXCommandContext, '')
    const ink = await render(node, { stdout, patchConsole: false })
    try {
      for (const [index, sequence] of keys.entries()) {
        let [parsed, state] = parseMultipleKeypresses(INITIAL_STATE, sequence)
        if (!parsed.length) [parsed] = parseMultipleKeypresses(state, null)
        for (const key of parsed) {
          if (key.kind === 'key') instances.get(stdout)?.dispatchKeyboardEvent(key)
        }
        if (index === 0) verifyPreview?.()
      }
      return result
    } finally {
      ink.unmount()
      ink.cleanup()
    }
  }

  try {
    expect(await openDialog(['\x1b[C', '\x1b'], () => {
      expect(process.env[SCROLL_SPEED_ENV]).toBe('4')
    })).toBe('Scroll speed unchanged')
    expect(process.env[SCROLL_SPEED_ENV]).toBe('3')
    expect(JSON.parse(readFileSync(settings, 'utf8')).env[SCROLL_SPEED_ENV]).toBe('3')

    expect(await openDialog(['\x1b[C', '\r'])).toContain('Scroll speed set to 4 lines per notch')
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ [SCROLL_SPEED_ENV]: '4', KEEP_ME: 'yes' })

    expect(await openDialog(['r', '\r'])).toContain('Scroll speed reset to auto')
    expect(process.env[SCROLL_SPEED_ENV]).toBeUndefined()
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ KEEP_ME: 'yes' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    if (originalDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = originalDir
    if (originalSpeed === undefined) delete process.env[SCROLL_SPEED_ENV]
    else process.env[SCROLL_SPEED_ENV] = originalSpeed
  }
})
