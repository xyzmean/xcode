import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NormalizedMessage } from '../src/types/message.js'
import { isFocusViewMessage } from '../src/utils/focusView.js'

test('focus view hides tool chatter without changing the conversation', () => {
  const events = [
    { type: 'user', message: { content: [{ type: 'text', text: 'Prompt' }] } },
    { type: 'assistant', message: { content: [{ type: 'thinking' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result' }] } },
    { type: 'user', isMeta: true, message: { content: [{ type: 'text' }] } },
    { type: 'user', isMeta: true, isCompactSummary: true, message: { content: [{ type: 'text' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Answer' }] } },
    { type: 'system', subtype: 'local_command' },
    { type: 'system', level: 'warning' },
  ] as NormalizedMessage[]
  expect(events.filter(isFocusViewMessage)).toEqual([events[0], ...events.slice(5)])
  expect(events).toHaveLength(9)
})

test('the headless focus command reports that view switching is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-focus-'))
  try {
    const platform = process.platform === 'win32' ? 'windows' : process.platform
    const binary = process.env.XCODE_TEST_BINARY ?? join(import.meta.dirname, '..', 'dist', `${platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
    const child = Bun.spawn([binary, '--print', '--no-session-persistence', '--output-format', 'json', '/focus on'], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir,
        OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: 'http://127.0.0.1:1',
      },
      stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(8_000),
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()])
    expect(code, stderr).toBe(0)
    expect(JSON.parse(stdout).result).toBe("/focus isn't available here yet")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 10_000)
