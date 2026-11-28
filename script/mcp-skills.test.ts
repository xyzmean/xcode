import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setIsInteractive, getIsInteractive } from '../src/bootstrap/state.js'
import { connectToServer, clearServerCache } from '../src/services/mcp/client.js'
import type { ConnectedMCPServer } from '../src/services/mcp/types.js'
import { fetchMcpSkillsForClient } from '../src/skills/mcpSkills.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../src/Tool.js'

const frontmatter = { name: 'guide', description: 'Fixture skill' }
const uri = 'skill://fixture/guide/SKILL.md'
const body = '---\nname: guide\ndescription: Fixture skill\n---\nUse $ARGUMENTS.\n!`printf not-an-inline-command`\n@/tmp/untrusted-mention\n'
function manifest(content: string) {
  return [{ uri, size: Buffer.byteLength(content), digest: `sha256:${createHash('sha256').update(content).digest('hex')}` }]
}

test('MCP v2 discovers and lazily verifies a user-invoked skill on the same connection', async () => {
  // The transport opt-in is captured before project settings are loaded.
  // Exercise it in a fresh process even when the rest of the suite imports MCP first.
  if (process.env.XCODE_MCP_SKILLS_FIXTURE !== '1') {
    const configDir = await mkdtemp(join(tmpdir(), 'xcode-mcp-skills-'))
    try {
      const child = Bun.spawn([process.execPath, 'test', import.meta.path], {
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: configDir,
          XCODE_MCP_HTTP_V2: '1',
          XCODE_MCP_SKILLS_FIXTURE: '1',
        },
        stdout: 'pipe', stderr: 'pipe',
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()])
      if (code !== 0) throw new Error(stdout + stderr)
    } finally {
      await rm(configDir, { recursive: true, force: true })
    }
    return
  }
  const oldInteractive = getIsInteractive()
  const globals = globalThis as typeof globalThis & { MACRO?: { VERSION: string } }
  const oldMacro = globals.MACRO
  if (!oldMacro) globals.MACRO = { VERSION: 'test' }
  setIsInteractive(true)
  const methods: string[] = []
  let servedBody = body
  let currentManifest = manifest(body)
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (req.method !== 'POST') return new Response(null, { status: 405 })
      const rpc = await req.json() as { id?: string | number; method: string; params?: { uri?: string } }
      methods.push(rpc.method)
      const envelope = { resultType: 'complete', ttlMs: 1000, cacheScope: 'private' }
      const skill = { uri, frontmatter, resources: currentManifest }
      let result: unknown
      switch (rpc.method) {
        case 'server/discover':
          result = {
            supportedVersions: ['2026-07-28'],
            capabilities: { resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } },
            _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fixture', version: '1' } },
          }
          break
        case 'skills/list':
          result = { ...envelope, skills: [skill] }
          break
        case 'skills/get':
          expect(rpc.params?.uri).toBe(uri)
          result = { ...envelope, skill }
          break
        case 'resources/read':
          expect(rpc.params?.uri).toBe(uri)
          result = { ...envelope, contents: [{ uri, mimeType: 'text/markdown', text: servedBody }] }
          break
        default:
          if (rpc.id === undefined) return new Response(null, { status: 202 })
          return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Not implemented in fixture' } })
      }
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result })
    },
  })
  const config = { type: 'http' as const, scope: 'dynamic' as const, url: server.url.href }
  const name = 'fixture-beta'
  let connected: ConnectedMCPServer | undefined
  try {
    const connection = await connectToServer(name, config)
    expect(connection.type).toBe('connected')
    if (connection.type !== 'connected') throw new Error(`Connection failed: ${JSON.stringify(connection)}`)
    connected = connection
    expect(connection.skillsClient?.supported).toBe(true)
    const commands = await fetchMcpSkillsForClient(connection)
    expect(commands).toHaveLength(1)
    const command = commands[0]!
    if (command.type !== 'prompt') throw new Error('Expected an MCP skill prompt')
    expect(command.userFacingName()).toBe('fixture-beta:guide')
    expect(command).toMatchObject({ loadedFrom: 'mcp', disableModelInvocation: true, disableNonInteractive: true })
    expect(command.allowedTools).toBeUndefined()
    expect(methods).not.toContain('resources/read')
    expect(methods).not.toContain('initialize')

    let live: unknown[] = [{ ...connection }]
    const permissions = getEmptyToolPermissionContext()
    const context = {
      skillInvokedBy: 'user', options: { isNonInteractiveSession: false }, abortController: new AbortController(),
      getAppState: () => ({ toolPermissionContext: permissions, mcp: { clients: live } }),
    } as unknown as ToolUseContext
    await expect(command.getPromptForCommand('', { ...context, skillInvokedBy: 'claude' })).rejects.toThrow(/unavailable/)
    permissions.alwaysDenyRules.userSettings = ['Skill(mcp__fixture-beta__*)']
    await expect(command.getPromptForCommand('', context)).rejects.toThrow(/blocked by permission/)
    permissions.alwaysDenyRules.userSettings = []
    expect(methods).not.toContain('resources/read')

    const [content] = await command.getPromptForCommand('input text', context)
    if (content?.type !== 'text') throw new Error('Expected a text skill')
    expect(content.text).toContain('Use input text.')
    expect(content.text).toContain('printf not-an-inline-command')
    servedBody = body.replace('Use ', 'Bad ')
    await expect(command.getPromptForCommand('input text', context)).rejects.toThrow(/read and verify/)
    currentManifest = manifest(servedBody)
    await expect(command.getPromptForCommand('', context)).rejects.toThrow(/changed on its server/)
    live = []
    await expect(command.getPromptForCommand('', context)).rejects.toThrow(/unavailable/)
    setIsInteractive(false)
    expect(await fetchMcpSkillsForClient(connection)).toEqual([])
    expect(methods.filter(method => method === 'server/discover')).toHaveLength(1)
  } finally {
    fetchMcpSkillsForClient.cache.delete(name)
    if (connected) await clearServerCache(name, config)
    await server.stop(true)
    setIsInteractive(oldInteractive)
    if (oldMacro === undefined) delete globals.MACRO
    else globals.MACRO = oldMacro
  }
}, 15_000)
