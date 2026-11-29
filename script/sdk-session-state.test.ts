import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type WireEvent = {
  type: string
  subtype?: string
  request_id?: string
  request?: { subtype: string }
  response?: { request_id: string; subtype: string }
  state?: string
  permissionMode?: string
  sdk_host_only?: true
  result?: string
}

const platform = process.platform === 'win32' ? 'windows' : process.platform
const binary = process.env.XCODE_TEST_BINARY ?? join(
  import.meta.dirname, '..', 'dist', `${platform}-${process.arch}`,
  process.platform === 'win32' ? 'xcode.exe' : 'xcode',
)

for (const mode of ['none', 'sdk', 'explicit', 'both'] as const) {
  test(`local SDK snapshots and transitions (${mode})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xcode-sdk-state-'))
    const file = join(dir, 'fixture.txt')
    const { promise: apiStarted, resolve: markStarted } = Promise.withResolvers<void>()
    const { promise: releaseApi, resolve: release } = Promise.withResolvers<void>()
    let requests = 0
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== '/responses') return new Response(null, { status: 404 })
        await req.json()
        const request = ++requests
        const isContinuation = request % 2 === 0
        const item = isContinuation
          ? { type: 'message', id: `msg_${request}` }
          : {
              type: 'function_call', id: `fc_${request}`,
              call_id: `call_${request}`, name: 'Write',
              arguments: JSON.stringify({ file_path: file, content: 'fixture\n' }),
            }
        if (request === 1) {
          markStarted()
          await releaseApi
        }
        const events = [
          { type: 'response.created', response: { id: 'resp_fixture' } },
          { type: 'response.output_item.added', item },
          ...(isContinuation ? [{ type: 'response.output_text.delta', item_id: item.id, delta: 'Fixture finished.' }] : []),
          { type: 'response.output_item.done', item },
          { type: 'response.completed' },
        ]
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      },
    })
    const child = Bun.spawn([
      binary, '--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--no-session-persistence', '--tools', 'Write',
      '--permission-mode', 'default', '--permission-prompt-tool', 'stdio',
    ], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir,
        OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ...(mode === 'sdk' || mode === 'both' ? { CLAUDE_CODE_SDK_READS_SESSION_STATE: '1' } : {}),
        ...(mode === 'explicit' || mode === 'both' ? { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' } : {}),
      },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(12_000),
    })
    const reader = child.stdout.getReader()
    const stderr = child.stderr.text()
    const decoder = new TextDecoder()
    const tape: WireEvent[] = []
    let buffer = ''

    async function send(event: object) {
      child.stdin.write(JSON.stringify(event) + '\n')
      await child.stdin.flush()
    }
    async function next(): Promise<WireEvent | undefined> {
      while (!buffer.includes('\n')) {
        const { value, done } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
      }
      const end = buffer.indexOf('\n')
      const event = JSON.parse(buffer.slice(0, end)) as WireEvent
      buffer = buffer.slice(end + 1)
      tape.push(event)
      return event
    }
    async function until(predicate: (event: WireEvent) => boolean) {
      while (true) {
        const event = await next()
        if (!event) {
          const seen = tape.slice(-30).map(e => e.subtype ?? e.type).join(', ')
          throw new Error(`SDK output ended before expected event (${seen}): ${await stderr}`)
        }
        if (predicate(event)) return event
      }
    }
    async function control(id: string, subtype: string, fields = {}) {
      await send({ type: 'control_request', request_id: id, request: { subtype, ...fields } })
      return (await until(event => event.type === 'control_response' && event.response?.request_id === id)).response
    }
    const isState = (event: WireEvent) => event.type === 'system' && event.subtype === 'session_state_changed'
    const states = () => tape.filter(isState)
    const prompt = { type: 'user', message: { role: 'user', content: 'Run the Write fixture.' } }

    try {
      expect(await control('pre-mode', 'set_permission_mode', { mode: 'acceptEdits' })).toMatchObject({ subtype: 'success' })
      const init = await control('init', 'initialize')
      expect(init).toMatchObject({
        subtype: 'success', response: { current_permission_mode: 'acceptEdits', session_state: 'idle' },
        pending_permission_requests: [],
      })
      expect(tape.filter(e => e.subtype === 'status').map(e => e.permissionMode)).toEqual(['acceptEdits'])
      expect(await control('change-mode', 'set_permission_mode', { mode: 'default' })).toMatchObject({ subtype: 'success' })
      expect(await control('same-mode', 'set_permission_mode', { mode: 'default' })).toMatchObject({ subtype: 'success' })
      expect(await control('rejected-mode', 'set_permission_mode', { mode: 'bypassPermissions' })).toMatchObject({ subtype: 'error' })
      expect(tape.filter(e => e.subtype === 'status').map(e => e.permissionMode)).toEqual(['acceptEdits', 'default'])

      await send(prompt)
      await Promise.race([apiStarted, child.exited.then(() => { throw new Error('Fixture never reached Responses') })])
      const running = await control('running', 'initialize')
      expect(running).toMatchObject({
        subtype: 'success', response: { current_permission_mode: 'default', session_state: 'running' },
        pending_permission_requests: [],
      })
      if (mode !== 'none') {
        expect(states().map(e => e.state)).toEqual(['running'])
        expect(tape.indexOf(states()[0]!)).toBeLessThan(tape.findIndex(e => e.type === 'system' && e.subtype === 'init'))
      }
      release()
      const permission = await until(event => event.type === 'control_request' && event.request?.subtype === 'can_use_tool')
      if (mode !== 'none') expect(states().map(e => e.state)).toEqual(['running', 'requires_action'])
      const blocked = await control('blocked', 'initialize')
      expect(blocked).toMatchObject({
        subtype: 'success', response: { current_permission_mode: 'default', session_state: 'requires_action' },
        pending_permission_requests: [permission],
      })
      await send({
        type: 'control_response',
        response: { subtype: 'success', request_id: permission.request_id, response: { behavior: 'deny', message: 'Fixture denied.' } },
      })
      const result = await until(event => event.type === 'result')
      expect(result.result).toBe('Fixture finished.')
      if (mode !== 'none') await until(event => isState(event) && event.state === 'idle')
      expect(await control('idle', 'initialize')).toMatchObject({
        subtype: 'success', response: { current_permission_mode: 'default', session_state: 'idle' },
        pending_permission_requests: [],
      })
      expect(await Bun.file(file).exists()).toBe(false)
      expect(states().map(e => e.state)).toEqual(mode === 'none' ? [] : ['running', 'requires_action', 'running', 'idle'])
      expect(states().map(e => e.sdk_host_only)).toEqual(states().map(() => mode === 'sdk' ? true : undefined))

      // Changing the actual mode changes execution, not just the snapshot.
      expect(await control('auto-accept-edit', 'set_permission_mode', { mode: 'acceptEdits' })).toMatchObject({ subtype: 'success' })
      await send(prompt)
      const nextResult = await until(event => event.type === 'result' || event.request?.subtype === 'can_use_tool')
      expect(nextResult).toMatchObject({ type: 'result', result: 'Fixture finished.' })
      expect(await Bun.file(file).text()).toBe('fixture\n')
      expect(requests).toBe(4)
      child.stdin.end()
      while (await next()) { /* Drain through EOF to detect late duplicates. */ }
      expect(states().map(e => e.state)).toEqual(mode === 'none' ? [] : ['running', 'requires_action', 'running', 'idle', 'running', 'idle'])
      expect(await child.exited, await stderr).toBe(0)
    } finally {
      release()
      if (child.exitCode === null) child.kill()
      reader.releaseLock()
      await child.exited
      await server.stop(true)
      await rm(dir, { recursive: true, force: true })
    }
  }, 15_000)
}
