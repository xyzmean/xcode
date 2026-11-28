import {
  Client as V2Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/client'
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js'
import {
  getLiteralValue,
  getObjectShape,
  type AnyObjectSchema,
  type AnySchema,
  safeParse,
  type SchemaOutput,
} from '@modelcontextprotocol/sdk/server/zod-compat.js'
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ElicitResultSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListRootsResultSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  ServerCapabilitiesSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod/v4'

type V1Request = Parameters<Client['request']>[0]
type V1RequestHandler = Parameters<Client['setRequestHandler']>[1]
type V2RequestContext = Parameters<Parameters<V2Client['setRequestHandler']>[2]>[1]

const genericParams = z.record(z.string(), z.unknown())
const rawResult = z.unknown()

function parseV1<S extends AnySchema>(schema: S, value: unknown): SchemaOutput<S> {
  const parsed = safeParse(schema, value)
  if (!parsed.success) throw parsed.error
  return parsed.data
}

function getMethod(schema: AnyObjectSchema): string {
  const field = getObjectShape(schema)?.method
  const method = field && getLiteralValue(field)
  if (typeof method !== 'string') {
    throw new Error('MCP handler schema must have a literal method')
  }
  return method
}

function adaptError(error: unknown): unknown {
  if (error instanceof ProtocolError) {
    return new McpError(error.code, error.message, error.data)
  }
  if (error instanceof SdkHttpError) {
    if (error.status === 401) return new UnauthorizedError(error.message)
    // v1's session-expiry detector uses the HTTP status and RPC response body.
    const message =
      error.status === 404 && typeof error.data.text === 'string'
        ? error.data.text
        : error.message
    return Object.assign(new Error(message, { cause: error }), { code: error.status })
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed) {
    return new McpError(ErrorCode.ConnectionClosed, 'Connection closed')
  }
  return error
}

function requestOptions(options?: RequestOptions) {
  return {
    signal: options?.signal,
    timeout: options?.timeout,
    onprogress: options?.onprogress,
    resetTimeoutOnProgress: options?.resetTimeoutOnProgress,
    maxTotalTimeout: options?.maxTotalTimeout,
  }
}

/** Compatibility facade: the v1 base provides its call-site API, not a connection.
 * Every network operation goes through the sole v2 client/transport pair. */
export class HttpV2Client extends Client {
  readonly #client: V2Client
  readonly #http: StreamableHTTPClientTransport

  constructor(
    info: ConstructorParameters<typeof Client>[0],
    url: URL,
    options: Pick<StreamableHTTPClientTransportOptions, 'fetch' | 'requestInit'>,
  ) {
    const capabilities = { roots: {}, elicitation: {} }
    super(info, { capabilities })
    this.#http = new StreamableHTTPClientTransport(url, options)
    this.#client = new V2Client(info, {
      capabilities,
      versionNegotiation: { mode: 'auto' },
      // The SDK uses subscriptions/listen for modern list-change notifications.
      // xCode's own handlers below continue to own cache invalidation and refresh.
      listChanged: {
        tools: { autoRefresh: false, onChanged: () => {} },
        prompts: { autoRefresh: false, onChanged: () => {} },
        resources: { autoRefresh: false, onChanged: () => {} },
      },
    })
    this.#client.onerror = error => {
      const adapted = adaptError(error)
      this.onerror?.(adapted instanceof Error ? adapted : error)
    }
    this.#client.onclose = () => this.onclose?.()
  }

  override async connect(): Promise<void> {
    try {
      await this.#client.connect(this.#http)
    } catch (error) {
      throw adaptError(error)
    }
  }

  override async close(): Promise<void> {
    if (this.#client.transport) await this.#client.close()
    else await this.#http.close() // Discovery may still own the transport.
  }

  override getServerCapabilities() {
    const capabilities = this.#client.getServerCapabilities()
    return capabilities && ServerCapabilitiesSchema.parse(capabilities)
  }

  override getServerVersion() {
    return this.#client.getServerVersion()
  }

  override getInstructions() {
    return this.#client.getInstructions()
  }

  getSkillsClient(): SkillsClient | undefined {
    if (
      this.#client.getProtocolEra() !== 'modern' ||
      !this.#client.getServerCapabilities()?.resources
    ) {
      return undefined
    }
    const skills = new SkillsClient(this.#client)
    return skills.supported ? skills : undefined
  }

  override async request<S extends AnySchema>(
    request: V1Request,
    schema: S,
    options?: RequestOptions,
  ): Promise<SchemaOutput<S>> {
    try {
      return parseV1(schema, await this.#request(request, options))
    } catch (error) {
      throw adaptError(error)
    }
  }

  async #request(request: V1Request, options?: RequestOptions) {
    const opts = requestOptions(options)
    // Keep the application in charge of when its tool/resource caches refresh.
    const refresh = { ...opts, cacheMode: 'refresh' } as const
    // Use the public v2 verbs for era-aware codecs, multi-round-trip input,
    // pagination, and tool result validation. Custom verbs use the v2 request API.
    switch (request.method) {
      case 'tools/list':
        return this.#client.listTools(
          ListToolsRequestSchema.parse(request).params,
          refresh,
        )
      case 'tools/call':
        return this.#client.callTool(CallToolRequestSchema.parse(request).params, opts)
      case 'prompts/list':
        return this.#client.listPrompts(
          ListPromptsRequestSchema.parse(request).params,
          refresh,
        )
      case 'prompts/get':
        return this.#client.getPrompt(GetPromptRequestSchema.parse(request).params, opts)
      case 'resources/list':
        return this.#client.listResources(
          ListResourcesRequestSchema.parse(request).params,
          refresh,
        )
      case 'resources/templates/list':
        return this.#client.listResourceTemplates(
          ListResourceTemplatesRequestSchema.parse(request).params,
          refresh,
        )
      case 'resources/read':
        return this.#client.readResource(
          ReadResourceRequestSchema.parse(request).params,
          refresh,
        )
      default:
        // Validate with the caller's v1 result schema at the boundary above.
        return this.#client.request(request, rawResult, opts)
    }
  }

  override async callTool(
    params: Parameters<Client['callTool']>[0],
    schema: Parameters<Client['callTool']>[1] = CallToolResultSchema,
    options?: RequestOptions,
  ) {
    // Do not use v1 Client.callTool's additional v1-local tools/list cache or task handling.
    return this.request({ method: 'tools/call', params }, schema, options)
  }

  override async notification(
    notification: Parameters<Client['notification']>[0],
    options?: Parameters<Client['notification']>[1],
  ): Promise<void> {
    try {
      await this.#client.notification(notification, { relatedRequestId: options?.relatedRequestId })
    } catch (error) {
      throw adaptError(error)
    }
  }

  override setRequestHandler<S extends AnyObjectSchema>(
    schema: S,
    handler: (
      request: SchemaOutput<S>,
      extra: Parameters<V1RequestHandler>[1],
    ) => ReturnType<V1RequestHandler>,
  ): void {
    // The v1 Protocol constructor installs its own local defaults before our
    // private fields exist. V2 installs its wire defaults independently.
    if (!(#client in this)) return super.setRequestHandler(schema, handler)
    const method = getMethod(schema)
    const bridge = (request: unknown, ctx: V2RequestContext) =>
      handler(parseV1(schema, request), {
        signal: ctx.mcpReq.signal,
        requestId: ctx.mcpReq.id,
        sessionId: ctx.sessionId,
        sendNotification: notification => ctx.mcpReq.notify(notification),
        sendRequest: async (request, resultSchema, options) =>
          parseV1(resultSchema, await ctx.mcpReq.send(request, rawResult, requestOptions(options))),
      })

    switch (method) {
      case 'roots/list':
        this.#client.setRequestHandler(method, async (request, ctx) =>
          ListRootsResultSchema.parse(await bridge(request, ctx)),
        )
        break
      case 'elicitation/create':
        this.#client.setRequestHandler(method, async (request, ctx) =>
          ElicitResultSchema.parse(await bridge(request, ctx)),
        )
        break
      default:
        this.#client.setRequestHandler(
          method,
          { params: genericParams },
          (params, ctx) => bridge({ method, params }, ctx),
        )
    }
  }

  override removeRequestHandler(method: string): void {
    this.#client.removeRequestHandler(method)
  }

  override setNotificationHandler<S extends AnyObjectSchema>(
    schema: S,
    handler: (notification: SchemaOutput<S>) => void | Promise<void>,
  ): void {
    if (!(#client in this)) return super.setNotificationHandler(schema, handler)
    this.#client.setNotificationHandler(
      getMethod(schema),
      { params: genericParams },
      (_, notification) => handler(parseV1(schema, notification)),
    )
  }

  override removeNotificationHandler(method: string): void {
    this.#client.removeNotificationHandler(method)
  }
}
