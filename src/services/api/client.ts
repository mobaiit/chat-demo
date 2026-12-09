import { translate, type TranslationMessage } from '../../i18n/index.js'
import { resizeUploadImage } from '../../utils/resizeUploadImage.js'
import { readMessageEvent } from './parseEvent.js'
import { readServerSentEvents } from './sse.js'
import { anthropicReasoningParams, type LlmProvider, type ProviderKind } from '../settings.js'
import type { ProviderMessage } from '../chat/providerMessages.js'
import type {
  ApiErrorBody,
  CreateMessageRequest,
  FileObject,
  FilePurpose,
  MessageStreamEvent,
  WebSearchResult,
} from './types.js'

/** 构建期 API 地址，默认 https://api.deepseek.com；本地开发支持开发服务器代理 */
export const API_ORIGIN = __API_ORIGIN__
/** Anthropic 兼容接口的前缀 */
const ANTHROPIC_BASE_URL = `${API_ORIGIN}/anthropic/v1`
/** 引用 Files API 上传的图片、调用 Anthropic 兼容 Files API 时必须携带 */
const FILES_BETA = 'files-api-2025-04-14'

export type ApiErrorKind =
  /** 非 2xx 响应 */
  | 'http'
  /** 流中返回的错误帧（如等待生成超时），随后连接关闭 */
  | 'stream'
  /** 请求没有到达服务端（断网、跨域被拦截等） */
  | 'network'
  /** 流在 message_stop 之前结束 */
  | 'interrupted'
  /** 响应不符合协议（如非 SSE 响应） */
  | 'protocol'

export class ApiError extends Error {
  readonly localMessage?: TranslationMessage

  constructor(
    readonly kind: ApiErrorKind,
    message: string | TranslationMessage,
    readonly status?: number
  ) {
    super(typeof message === 'string' ? message : translate(message.key, message.params))
    this.name = 'ApiError'
    this.localMessage = typeof message === 'string' ? undefined : message
  }
}

const isErrorBody = (value: unknown): value is ApiErrorBody =>
  typeof value === 'object' &&
  value !== null &&
  'error' in value &&
  typeof (value as ApiErrorBody).error?.message === 'string'

const readErrorResponse = async (
  response: Response,
  kind: 'http' | 'protocol' = 'http',
  fallback = response.statusText
): Promise<ApiError> => {
  const text = await response.text().catch(() => '')
  let message = text || fallback
  try {
    const body: unknown = JSON.parse(text)
    if (isErrorBody(body)) {
      message = body.error.message
    }
  } catch {
    // 非 JSON 响应体直接展示原文
  }
  return new ApiError(kind, message, response.status)
}

export const request = async (url: string, init: RequestInit): Promise<Response> => {
  let response: Response
  try {
    response = await fetch(url, init)
  } catch (error) {
    if (init.signal?.aborted) {
      throw error
    }
    throw new ApiError('network', error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) {
    throw await readErrorResponse(response)
  }
  return response
}

const anthropicHeaders = (apiKey: string, beta: boolean): Record<string, string> => ({
  // DeepSeek 兼容接口的鉴权方式，也可使用 Authorization: Bearer。
  'x-api-key': apiKey,
  // Files API 和通过 file_id 引用图片时必传；纯文本聊天无需携带。
  ...(beta ? { 'anthropic-beta': FILES_BETA } : {}),
})

/** 用 GET /models 校验 API Key（不产生费用） */
export const verifyApiKey = async (apiKey: string, signal?: AbortSignal): Promise<void> => {
  await request(`${API_ORIGIN}/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  })
}

const providerHeaders = (kind: ProviderKind, apiKey: string): Record<string, string> =>
  kind === 'anthropic'
    ? {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      }
    : { Authorization: `Bearer ${apiKey}` }

export const listModels = async (
  kind: ProviderKind | 'deepseek',
  baseUrl: string,
  apiKey: string,
  signal?: AbortSignal
): Promise<string[]> => {
  const models = new Set<string>()
  let afterId: string | undefined
  for (let page = 0; page < 20; page++) {
    const url = new URL(`${baseUrl.replace(/\/+$/, '')}/models`)
    if (kind === 'anthropic') {
      url.searchParams.set('limit', '100')
      if (afterId) {
        url.searchParams.set('after_id', afterId)
      }
    }
    const response = await request(url.toString(), {
      method: 'GET',
      headers:
        kind === 'deepseek' ? { Authorization: `Bearer ${apiKey}` } : providerHeaders(kind, apiKey),
      signal,
    })
    const body: unknown = await response.json()
    if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data)) {
      throw new ApiError('protocol', 'Invalid models response')
    }
    const items = body.data as unknown[]
    for (const item of items) {
      if (item && typeof item === 'object' && 'id' in item && typeof item.id === 'string') {
        models.add(item.id)
      }
    }
    if (kind !== 'anthropic' || !('has_more' in body) || body.has_more !== true) {
      break
    }
    afterId =
      items.at(-1) && typeof items.at(-1) === 'object' && 'id' in (items.at(-1) as object)
        ? String((items.at(-1) as { id: unknown }).id)
        : undefined
    if (!afterId) {
      break
    }
  }
  return [...models].sort((a, b) => a.localeCompare(b))
}

/**
 * POST /anthropic/v1/files 上传附件（不设过期时间，会话里的历史附件一直可用）。
 * purpose 为 null 时不传该字段（图片）；purpose 必须排在 file 之前。
 */
export const uploadFile = async (
  apiKey: string,
  file: File,
  purpose: FilePurpose | null,
  signal?: AbortSignal
): Promise<FileObject> => {
  const form = new FormData()
  if (purpose) {
    form.append('purpose', purpose)
  }
  form.append('file', purpose === null ? await resizeUploadImage(file, signal) : file)
  const response = await request(`${ANTHROPIC_BASE_URL}/files`, {
    method: 'POST',
    headers: anthropicHeaders(apiKey, true),
    body: form,
    signal,
  })
  return (await response.json()) as FileObject
}

/** DELETE /anthropic/v1/files/{file_id} */
export const deleteFile = async (apiKey: string, fileId: string): Promise<void> => {
  await request(`${ANTHROPIC_BASE_URL}/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: anthropicHeaders(apiKey, true),
  })
}

const hasFile = (body: CreateMessageRequest) =>
  body.messages.some(
    (message) =>
      typeof message.content !== 'string' &&
      message.content.some((block) => block.type === 'image' || block.type === 'document')
  )

/**
 * POST /anthropic/v1/messages（stream: true），逐个产出流式事件，收到 message_stop 时结束。
 * ping、保活注释与无法解析的内容不产出；中止请求时抛出 signal 的 AbortError。
 */
export async function* streamMessage(
  apiKey: string,
  body: CreateMessageRequest,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const response = await request(`${ANTHROPIC_BASE_URL}/messages`, {
    method: 'POST',
    headers: {
      ...anthropicHeaders(apiKey, hasFile(body)),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }
  for await (const { event: eventName, data } of readServerSentEvents(response.body, signal)) {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      if (eventName !== 'error') {
        continue
      }
    }
    if (isErrorBody(payload)) {
      throw new ApiError('stream', payload.error.message)
    }
    if (eventName === 'error') {
      throw new ApiError('stream', data)
    }
    const event = readMessageEvent(payload)
    if (!event) {
      continue
    }
    yield event
    if (event.type === 'message_stop') {
      return
    }
  }
  // 服务端没有提供错误内容时保持为空，不推测断流原因。
  throw new ApiError('interrupted', '')
}

const textMessages = (body: CreateMessageRequest) => {
  const system: string[] = [body.system]
  const messages: { role: 'user' | 'assistant'; content: string }[] = []
  for (const message of body.messages) {
    if (message.role === 'latest_reminder') {
      system.push(message.content)
      continue
    }
    const content =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .flatMap((block) =>
              block.type === 'text'
                ? [block.text]
                : block.type === 'image' || block.type === 'document'
                  ? ['[Attachment from the previous provider is unavailable]']
                  : []
            )
            .join('\n\n')
    if (content.trim()) {
      messages.push({ role: message.role, content })
    }
  }
  return { system: system.filter(Boolean).join('\n\n'), messages }
}

const isPlaceholderText = (text: string) => /^[.。…\s]*$/.test(text)

/**
 * 与 Claude Code 的 WebSearch 相同：搜索是交给模型的客户端工具，由模型决定是否调用及搜索词，
 * 调用后再单独发一次只带 web_search 服务端工具的请求取回结果。
 * 不用 web_search 这个名字，部分兼容接口（如 kiro-rs）见到它会直接拿原话搜索。
 */
export const SEARCH_TOOL = {
  name: 'search_web',
  description:
    'Search the web and return result titles, URLs and snippets. Use it only when the answer depends on recent events, live data, or facts you are not sure about. Do not use it for greetings, casual chat, math, coding, or stable general knowledge. You may call it several times with different queries.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'A concise search query' },
    },
    required: ['query'],
  },
}
/** 模型连续调用搜索的轮数上限，达到后要求直接作答 */
const MAX_SEARCH_ROUNDS = 5
const SNIPPET_LIMIT = 500

type SearchOutcome = { results: WebSearchResult[]; error: string | null }

/** 官方接口的 encrypted_content 是不可读的密文；kiro-rs 在这里放的是明文摘要。 */
const readableSnippet = (value: unknown) =>
  typeof value === 'string' && !/^[A-Za-z0-9+/=_-]{120,}$/.test(value)
    ? value.slice(0, SNIPPET_LIMIT)
    : ''

async function* readAnthropicPayloads(
  provider: LlmProvider,
  payload: Record<string, unknown>,
  signal: AbortSignal
): AsyncGenerator<Record<string, unknown>> {
  const response = await request(`${provider.baseUrl.replace(/\/+$/, '')}/messages`, {
    method: 'POST',
    headers: {
      ...providerHeaders('anthropic', provider.apiKey),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({ ...payload, stream: true }),
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }
  for await (const { event: eventName, data } of readServerSentEvents(response.body, signal)) {
    let value: unknown
    try {
      value = JSON.parse(data)
    } catch {
      if (eventName === 'error') {
        throw new ApiError('stream', data)
      }
      continue
    }
    if (isErrorBody(value)) {
      throw new ApiError('stream', value.error.message)
    }
    if (eventName === 'error') {
      throw new ApiError('stream', data)
    }
    if (value && typeof value === 'object') {
      yield value as Record<string, unknown>
    }
  }
}

/** 执行一次搜索：拿到第一个搜索结果块就结束，官方接口后续生成的回答不需要。 */
const searchWeb = async (
  provider: LlmProvider,
  model: string,
  query: string,
  signal: AbortSignal
): Promise<SearchOutcome> => {
  const payload = {
    model,
    max_tokens: 4096,
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
    messages: [{ role: 'user', content: `Perform a web search for the query: ${query}` }],
  }
  try {
    for await (const value of readAnthropicPayloads(provider, payload, signal)) {
      const block = value.content_block as Record<string, unknown> | undefined
      if (value.type !== 'content_block_start' || block?.type !== 'web_search_tool_result') {
        continue
      }
      if (!Array.isArray(block.content)) {
        const code = (block.content as Record<string, unknown> | undefined)?.error_code
        return { results: [], error: typeof code === 'string' ? code : 'unavailable' }
      }
      const results = block.content.flatMap((item: unknown): WebSearchResult[] => {
        const result = item as Record<string, unknown> | null
        if (result?.type !== 'web_search_result' || typeof result.url !== 'string') {
          return []
        }
        return [
          {
            type: 'web_search_result',
            title: typeof result.title === 'string' && result.title ? result.title : result.url,
            url: result.url,
            snippet: readableSnippet(result.encrypted_content),
            site_name: null,
            site_icon: null,
            page_age: typeof result.page_age === 'string' ? result.page_age : null,
            encrypted_content: '',
          },
        ]
      })
      return { results, error: null }
    }
    return { results: [], error: 'no_results' }
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    return { results: [], error: error instanceof Error ? error.message : String(error) }
  }
}

const searchToolResult = (outcome: SearchOutcome) => {
  if (outcome.error) {
    return `Search failed: ${outcome.error}`
  }
  if (outcome.results.length === 0) {
    return 'No results.'
  }
  return outcome.results
    .map((result, index) =>
      [
        `${index + 1}. ${result.title}`,
        `URL: ${result.url}`,
        result.page_age ? `Date: ${result.page_age}` : '',
        result.snippet,
      ]
        .filter(Boolean)
        .join('\n')
    )
    .join('\n\n')
}

/** 回传历史时去掉流式拼接用的临时字段和空文本块（官方接口拒绝空文本块）。 */
const toHistoryBlock = (block: Record<string, unknown>) => {
  const { input_json: inputJson, ...rest } = block
  if (typeof inputJson === 'string') {
    try {
      rest.input = JSON.parse(inputJson || '{}')
    } catch {
      rest.input = {}
    }
  }
  return rest
}

/**
 * 自定义 Anthropic 供应商的 Messages 流。开启联网搜索时提供 search_web 工具，
 * 模型调用后在客户端执行搜索并回传 tool_result，直到模型给出最终回答。
 * 每轮请求的块索引都从 0 开始，这里重新编号，保证整条回复内唯一。
 */
export async function* streamAnthropicProvider(
  provider: LlmProvider,
  body: CreateMessageRequest,
  providerMessages: ProviderMessage[],
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const { system } = textMessages(body)
  const reasoning =
    provider.thinkingEnabled !== false && provider.reasoning && provider.reasoning !== 'off'
  const searchKind = reasoning ? 'deep_search' : 'search'
  const messages: ProviderMessage[] = [...providerMessages]
  let nextIndex = 0
  for (let round = 0; ; round++) {
    const payload = {
      model: body.model,
      system,
      messages,
      max_tokens: reasoning ? 16000 : 4096,
      ...(reasoning ? anthropicReasoningParams(provider.reasoning ?? 'adaptive:high') : {}),
      ...(provider.webSearch
        ? {
            tools: [SEARCH_TOOL],
            ...(round >= MAX_SEARCH_ROUNDS ? { tool_choice: { type: 'none' } } : {}),
          }
        : {}),
    }
    const rawBlocks = new Map<number, Record<string, unknown>>()
    const indexes = new Map<number, number>()
    // kiro-rs 会在正文后追加只有 ... 的思考块，出现实际内容前先暂存，避免正文被当成思考前的说明。
    const deferredThinking = new Map<number, MessageStreamEvent[]>()
    let finalDelta: MessageStreamEvent | null = null
    let stopReason = ''
    let stopped = false
    for await (const value of readAnthropicPayloads(provider, payload, signal)) {
      if (value.type === 'message_stop') {
        stopped = true
        break
      }
      if (value.type === 'message_delta') {
        stopReason = String((value.delta as Record<string, unknown> | undefined)?.stop_reason ?? '')
        finalDelta = readMessageEvent(value)
        continue
      }
      const upstream = typeof value.index === 'number' ? value.index : -1
      if (value.type === 'content_block_start' && value.content_block) {
        rawBlocks.set(upstream, { ...(value.content_block as Record<string, unknown>) })
      } else if (value.type === 'content_block_delta') {
        const block = rawBlocks.get(upstream)
        const delta = value.delta as Record<string, unknown> | undefined
        if (block && delta?.type === 'text_delta') {
          block.text = String(block.text ?? '') + String(delta.text ?? '')
        } else if (block && delta?.type === 'thinking_delta') {
          block.thinking = String(block.thinking ?? '') + String(delta.thinking ?? '')
        } else if (block && delta?.type === 'signature_delta') {
          block.signature = String(block.signature ?? '') + String(delta.signature ?? '')
        } else if (block && delta?.type === 'input_json_delta') {
          block.input_json = String(block.input_json ?? '') + String(delta.partial_json ?? '')
        }
      }
      // 工具调用由下面统一转换成搜索步骤，不直接交给界面。
      if (rawBlocks.get(upstream)?.type === 'tool_use') {
        continue
      }
      const parsed = readMessageEvent(value)
      if (!parsed || (parsed.type === 'message_start' && round > 0)) {
        continue
      }
      let event: MessageStreamEvent = parsed
      if (event.type === 'content_block_start') {
        indexes.set(event.index, nextIndex)
        event = { ...event, index: nextIndex++ }
      } else if (event.type === 'content_block_delta' || event.type === 'content_block_stop') {
        const index = indexes.get(event.index)
        if (index === undefined) {
          continue
        }
        event = { ...event, index }
      }
      if (
        event.type === 'content_block_start' &&
        event.content_block.type === 'thinking' &&
        isPlaceholderText(event.content_block.thinking)
      ) {
        deferredThinking.set(event.index, [event])
        continue
      }
      if (event.type === 'content_block_stop' && deferredThinking.delete(event.index)) {
        continue
      }
      const held =
        event.type === 'content_block_delta' ? deferredThinking.get(event.index) : undefined
      if (held && event.type === 'content_block_delta') {
        if (event.delta.type !== 'thinking_delta' || isPlaceholderText(event.delta.thinking)) {
          held.push(event)
          continue
        }
        deferredThinking.delete(event.index)
        yield* held
      }
      yield event
    }
    if (!stopped) {
      throw new ApiError('interrupted', '')
    }

    const blocks = [...rawBlocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, block]) => toHistoryBlock(block))
    const toolUses = blocks.filter((block) => block.type === 'tool_use')
    if (stopReason !== 'tool_use' || toolUses.length === 0) {
      if (finalDelta) {
        yield finalDelta
      }
      yield { type: 'message_stop' }
      return
    }

    // 同一轮的多个搜索并行执行，界面先显示全部搜索中的步骤。
    const searches = toolUses.map((use) => {
      const input = use.input as Record<string, unknown> | undefined
      const query = typeof input?.query === 'string' ? input.query.trim() : ''
      return { id: String(use.id), name: use.name, query, index: nextIndex }
    })
    for (const search of searches) {
      if (search.name !== SEARCH_TOOL.name || !search.query) {
        continue
      }
      search.index = nextIndex
      nextIndex += 2
      yield {
        type: 'content_block_start',
        index: search.index,
        content_block: {
          type: 'server_tool_use',
          id: search.id,
          name: 'deepseek_web_search',
          kind: searchKind,
          caller: { type: 'direct' },
          input: { action: 'search', query: search.query, queries: [search.query] },
        },
      }
      yield { type: 'content_block_stop', index: search.index }
    }
    const outcomes = await Promise.all(
      searches.map((search) =>
        search.name === SEARCH_TOOL.name && search.query
          ? searchWeb(provider, body.model, search.query, signal)
          : Promise.resolve<SearchOutcome>({
              results: [],
              error: search.query ? `unknown tool ${String(search.name)}` : 'empty query',
            })
      )
    )
    const toolResults: Record<string, unknown>[] = []
    searches.forEach((search, i) => {
      const outcome = outcomes[i]
      toolResults.push({
        type: 'tool_result',
        tool_use_id: search.id,
        content: searchToolResult(outcome),
        ...(outcome.error ? { is_error: true } : {}),
      })
    })
    for (const [i, search] of searches.entries()) {
      if (search.name !== SEARCH_TOOL.name || !search.query) {
        continue
      }
      const outcome = outcomes[i]
      yield {
        type: 'content_block_start',
        index: search.index + 1,
        content_block: {
          type: 'web_search_tool_result',
          tool_use_id: search.id,
          kind: searchKind,
          content: outcome.error
            ? [{ type: 'web_search_tool_result_error', error_code: 'unavailable' }]
            : outcome.results,
        },
      }
      yield { type: 'content_block_stop', index: search.index + 1 }
    }
    messages.push(
      {
        role: 'assistant',
        content: blocks.filter((block) => block.type !== 'text' || String(block.text ?? '').trim()),
      },
      { role: 'user', content: toolResults }
    )
  }
}

/** OpenAI Chat Completions 的增量转换成应用内的内容块事件。 */
export async function* streamOpenAiProvider(
  provider: LlmProvider,
  body: CreateMessageRequest,
  providerMessages: ProviderMessage[],
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  if (provider.apiMode === 'responses') {
    yield* streamOpenAiResponses(provider, body, providerMessages, signal)
    return
  }
  const { system } = textMessages(body)
  const response = await request(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      ...providerHeaders('openai', provider.apiKey),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      model: body.model,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...providerMessages],
      stream: true,
      ...(provider.thinkingEnabled !== false && provider.reasoning && provider.reasoning !== 'off'
        ? { reasoning_effort: provider.reasoning }
        : {}),
    }),
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }
  let started = false
  let finished = false
  for await (const { data } of readServerSentEvents(response.body, signal)) {
    if (data === '[DONE]') {
      if (!finished) {
        yield { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } }
      }
      yield { type: 'message_stop' }
      return
    }
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      continue
    }
    if (isErrorBody(payload)) {
      throw new ApiError('stream', payload.error.message)
    }
    if (
      !payload ||
      typeof payload !== 'object' ||
      !('choices' in payload) ||
      !Array.isArray(payload.choices)
    ) {
      continue
    }
    const choice = payload.choices[0]
    if (!choice || typeof choice !== 'object') {
      continue
    }
    const delta =
      'delta' in choice && choice.delta && typeof choice.delta === 'object'
        ? (choice.delta as { content?: unknown; refusal?: unknown })
        : null
    const content =
      typeof delta?.content === 'string'
        ? delta.content
        : typeof delta?.refusal === 'string'
          ? delta.refusal
          : ''
    if (content) {
      if (!started) {
        started = true
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
      }
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: content } }
    }
    if ('finish_reason' in choice && choice.finish_reason) {
      finished = true
      yield {
        type: 'message_delta',
        delta: {
          stop_reason: choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn',
          stop_sequence: null,
        },
      }
    }
  }
  throw new ApiError('interrupted', '')
}

/** Official Responses API, used when the provider enables native web search. */
async function* streamOpenAiResponses(
  provider: LlmProvider,
  body: CreateMessageRequest,
  providerMessages: ProviderMessage[],
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const { system } = textMessages(body)
  const input = providerMessages.map((message) => ({
    role: message.role,
    content:
      typeof message.content === 'string'
        ? message.content
        : message.content.map((part) => {
            if (part.type === 'image_url') {
              const image = part.image_url as { url: string }
              return { type: 'input_image', image_url: image.url }
            }
            if (part.type === 'file') {
              return { type: 'input_file', ...(part.file as object) }
            }
            return { type: 'input_text', text: part.text }
          }),
  }))
  const response = await request(`${provider.baseUrl.replace(/\/+$/, '')}/responses`, {
    method: 'POST',
    headers: {
      ...providerHeaders('openai', provider.apiKey),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      model: body.model,
      input,
      instructions: system || undefined,
      stream: true,
      ...(provider.thinkingEnabled !== false && provider.reasoning && provider.reasoning !== 'off'
        ? { reasoning: { effort: provider.reasoning } }
        : {}),
      ...(provider.webSearch ? { tools: [{ type: 'web_search' }] } : {}),
    }),
    signal,
  })
  if (
    !response.body ||
    !(response.headers.get('Content-Type') ?? '').includes('text/event-stream')
  ) {
    throw await readErrorResponse(response, 'protocol', '')
  }
  let started = false
  for await (const { data } of readServerSentEvents(response.body, signal)) {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      continue
    }
    if (!payload || typeof payload !== 'object') {
      continue
    }
    const event = payload as {
      type?: string
      delta?: string
      error?: { message?: string }
      response?: { error?: { message?: string } }
    }
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      if (!started) {
        started = true
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
      }
      yield {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: event.delta },
      }
    } else if (event.type === 'response.completed') {
      yield { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } }
      yield { type: 'message_stop' }
      return
    } else if (event.type === 'response.failed' || event.type === 'error') {
      throw new ApiError('stream', event.response?.error?.message || event.error?.message || data)
    }
  }
  throw new ApiError('interrupted', '')
}
