import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const capability = 'reload_plugins_refuse_if_busy_v1'

test('SDK plugin reload honors refusal opt-in while a turn is active', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-sdk-reload-'))
  const { promise: requestStarted, resolve: markStarted } = Promise.withResolvers<void>()
  const { promise: resume, resolve: finish } = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/responses') return new Response(null, { status: 404 })
      markStarted()
      await resume
      const item = { type: 'message', id: 'msg_fixture' }
      const events = [
        { type: 'response.created', response: { id: 'resp_fixture' } },
        { type: 'response.output_item.added', item },
        { type: 'response.output_text.delta', item_id: item.id, delta: 'Fixture finished.' },
        { type: 'response.output_item.done', item },
        { type: 'response.completed' },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
    },
  })
  try {
    await mkdir(join(dir, '.claude', 'skills'), { recursive: true })
    const platform = process.platform === 'win32' ? 'windows' : process.platform
    const binary = process.env.XCODE_TEST_BINARY ?? join(import.meta.dirname, '..', 'dist', `${platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
    const child = Bun.spawn([
      binary, '--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--no-session-persistence', '--tools', '',
    ], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir,
        OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin,
      },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(12_000),
    })
    const reader = child.stdout.getReader()
    const stderr = child.stderr.text()
    const decoder = new TextDecoder()
    let buffer = ''
    const recent: string[] = []
    async function send(message: object) {
      child.stdin.write(JSON.stringify(message) + '\n')
      await child.stdin.flush()
    }
    async function readUntil(predicate: (event: Record<string, any>) => boolean) {
      while (true) {
        const newline = buffer.indexOf('\n')
        if (newline !== -1) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          if (!line.trim()) continue
          const event = JSON.parse(line)
          if (predicate(event)) return event
          recent.push(`${event.type}:${event.subtype ?? event.response?.subtype ?? ''}`)
          continue
        }
        const { value, done } = await reader.read()
        if (done) throw new Error(`CLI exited ${await child.exited} before expected SDK event (${recent.join(', ')}): ${await stderr}`)
        buffer += decoder.decode(value, { stream: true })
      }
    }
    async function control(id: string, request: object) {
      await send({ type: 'control_request', request_id: id, request })
      const event = await readUntil(event => event.type === 'control_response' && event.response?.request_id === id)
      return event.response
    }
    try {
      child.stdin.write([
        { type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } },
        { type: 'control_request', request_id: 'idle', request: { subtype: 'reload_plugins', refuse_if_busy: true } },
        { type: 'user', message: { role: 'user', content: 'Run the fixture.' } },
      ].map(message => JSON.stringify(message) + '\n').join(''))
      await child.stdin.flush()
      const init = await readUntil(event => event.type === 'control_response' && event.response?.request_id === 'init')
      expect(init.response.response.capabilities).toContain(capability)
      const idle = await readUntil(event => event.type === 'control_response' && event.response?.request_id === 'idle')
      expect(idle.response.subtype, JSON.stringify(idle)).toBe('success')
      const system = await readUntil(event => event.type === 'system' && event.subtype === 'init')
      expect(system.capabilities).toContain(capability)
      await Promise.race([requestStarted, child.exited.then(() => { throw new Error('Fixture turn never reached Responses') })])
      const busy = await control('busy', { subtype: 'reload_plugins', refuse_if_busy: true })
      expect(busy).toMatchObject({ subtype: 'error', error_code: 'reload_plugins_busy' })
      const legacy = await control('legacy', { subtype: 'reload_plugins' })
      expect(legacy.subtype, JSON.stringify(legacy)).toBe('success')
      finish()
      const result = await readUntil(event => event.type === 'result')
      expect(result.result).toBe('Fixture finished.')
      child.stdin.end()
      expect(await child.exited, await stderr).toBe(0)
    } finally {
      finish()
      if (child.exitCode === null) child.kill()
      reader.releaseLock()
      await child.exited
    }
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)
