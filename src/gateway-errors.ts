import { AsyncLocalStorage } from 'node:async_hooks'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmFailure, StreamChunk } from '@deepseek-ai/dsh-llm'
import { billingKindOfFailure, billingUserMessage, classifyFailure, redactApiKey, userMessageForFailure } from './aggregator-error.ts'
import type { BillingAlert } from './billing.ts'
import { chatFetch } from './chat-transport.ts'
import type { ChatRoute } from './chat-transport.ts'

interface GatewayError {
  status?: number
  code?: string
  message?: string
}

interface RequestState {
  apiKey: string | undefined
  error: GatewayError | undefined
  reasoningEffort: string | undefined
  chatRoute: ChatRoute | undefined
  metadata: GatewayMetadata
}

export interface GatewayMetadata {
  generationId?: string
  provider?: string
  reasoningTokens?: number
}

const GENERATION_ID = /^gen_[A-Za-z0-9_-]{8,100}$/u
const PROVIDER_ID = /^[a-z0-9][a-z0-9._/-]{0,119}$/iu

const requestState = new AsyncLocalStorage<RequestState>()
const MAX_ERROR_BYTES = 64 * 1024

export function gatewayRequest(): Pick<RequestState, 'reasoningEffort' | 'chatRoute'> | undefined {
  return requestState.getStore()
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function captureMetadata(metadata: GatewayMetadata, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const data = value as Record<string, unknown>
  const provider = nonEmpty(data['provider'])
  if (provider !== undefined && PROVIDER_ID.test(provider)) metadata.provider ??= provider
  for (const id of [data['generation_id'], data['request_id'], data['id']]) {
    if (typeof id === 'string' && GENERATION_ID.test(id)) metadata.generationId ??= id
  }
  const usage = data['usage'] as { completion_tokens_details?: { reasoning_tokens?: unknown } } | undefined
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens
  if (typeof reasoning === 'number' && Number.isSafeInteger(reasoning) && reasoning >= 0) metadata.reasoningTokens = reasoning
}

function inspectJson(metadata: GatewayMetadata, text: string): void {
  try {
    const data = JSON.parse(text) as { error?: unknown } | null
    captureMetadata(metadata, data)
    captureMetadata(metadata, data?.error)
  } catch { /* Пакет без метаданных */ }
}

/** Inspect SSE records as the SDK pulls bytes, with backpressure and a bounded line buffer. */
function inspectStream(response: Response, metadata: GatewayMetadata): Response {
  if (response.body === null) return response
  const decoder = new TextDecoder()
  let line = ''
  let skipLine = false
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const lines = decoder.decode(chunk, { stream: true }).split('\n')
      for (const [index, part] of lines.entries()) {
        const complete = index < lines.length - 1
        if (!skipLine && line.length + part.length <= MAX_ERROR_BYTES) {
          line += part
          if (complete && line.startsWith('data:')) inspectJson(metadata, line.slice(5))
        } else {
          skipLine = true
        }
        if (complete) { line = ''; skipLine = false }
      }
      controller.enqueue(chunk)
    },
  }))
  return new Response(body, response)
}

function decodeError(body: string): GatewayError | undefined {
  if (!body.trimStart().startsWith('{')) return undefined
  try {
    const value = JSON.parse(body) as { error?: unknown; message?: unknown; detail?: unknown; code?: unknown }
    const nested = value.error as { message?: unknown; code?: unknown } | undefined
    const message = nonEmpty(nested?.message) ?? nonEmpty(value.error) ?? nonEmpty(value.message) ?? nonEmpty(value.detail)
    const code = nonEmpty(nested?.code) ?? nonEmpty(value.code)
    return message === undefined ? undefined : { message, ...(code === undefined ? {} : { code }) }
  } catch {
    return undefined
  }
}

/** Inspect a bounded copy of an error response without consuming the SDK's body. */
async function readErrorBody(response: Response): Promise<string> {
  const reader = response.clone().body?.getReader()
  if (reader === undefined) return ''
  const decoder = new TextDecoder()
  let text = ''
  let remaining = MAX_ERROR_BYTES
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return text + decoder.decode()
      if (value.byteLength > remaining) return text + decoder.decode(value.subarray(0, remaining)) + '…'
      text += decoder.decode(value, { stream: true })
      remaining -= value.byteLength
    }
  } finally {
    // On a tee, cancellation can wait for the SDK to consume the other branch.
    void reader.cancel().catch(() => {})
  }
}

export function gatewayFetch(fetch: typeof globalThis.fetch, apiKey: string | undefined): typeof globalThis.fetch {
  const state = requestState.getStore()
  if (state === undefined) return fetch
  state.apiKey = apiKey
  const send = chatFetch(fetch, state.chatRoute)
  return async (...args) => {
    state.error = undefined
    state.metadata = {}
    const response = await send(...args)
    for (const name of ['x-generation-id', 'generation-id', 'x-request-id', 'request-id']) {
      const id = response.headers.get(name)
      if (id !== null && GENERATION_ID.test(id)) state.metadata.generationId ??= id
    }
    for (const name of ['x-provider', 'x-upstream-provider', 'x-model-provider', 'provider']) {
      const provider = response.headers.get(name)
      if (provider !== null && PROVIDER_ID.test(provider)) state.metadata.provider ??= provider
    }
    const json = /\b(?:application\/json|[\w.-]+\+json)\b/iu.test(response.headers.get('content-type') ?? '')
    if (!response.ok || json) {
      const body = await readErrorBody(response).catch(() => '')
      inspectJson(state.metadata, body)
      const error = decodeError(body)
      if (!response.ok) {
        const message = error?.message ?? nonEmpty(body)
        state.error = { ...error, status: response.status, ...(message === undefined ? {} : { message }) }
      } else if (error !== undefined) {
        state.error = error
      }
    }
    return response.ok && /\btext\/event-stream\b/iu.test(response.headers.get('content-type') ?? '')
      ? inspectStream(response, state.metadata)
      : response
  }
}

function displayFailure(failure: LlmFailure, state: RequestState, report: (alert: BillingAlert) => void): LlmFailure {
  // The OpenAI client already forwards the message of in-band SSE errors.
  if (state.apiKey === undefined && state.error === undefined) return failure
  const gateway = state.error ?? decodeError(failure.message)
  const original = gateway?.message ?? failure.message
  const status = gateway?.status ?? failure.status
  const safeOriginal = redactApiKey(original, state.apiKey)
  const facts = { code: gateway === undefined ? failure.code : gateway.code, status, message: safeOriginal }
  const billing = billingKindOfFailure(facts)
  const kind = classifyFailure(facts)
  const classifiedCode = kind === 'PI_AI_ERROR' ? failure.code : kind
  const stockCodes = ['AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED']
  const code = billing !== undefined ? 'POLZA_PAYMENT_REQUIRED'
    : stockCodes.includes(classifiedCode) ? `POLZA_${classifiedCode}` : classifiedCode
  const summary = billing === undefined ? userMessageForFailure(kind) : billingUserMessage(billing)
  const id = state.metadata.generationId
  const message = id === undefined ? summary : `${summary} Номер запроса в Пользе: ${id}`
  if (billing !== undefined) report({ kind: billing, message, at: Date.now() })
  if (message === failure.message && code === failure.code && status === failure.status) return failure
  return { ...failure, code, message, ...(status === undefined ? {} : { status }) }
}

export async function* withGatewayErrors(
  stream: () => AsyncIterable<StreamChunk>,
  report: (alert: BillingAlert) => void,
  reasoningEffort?: string,
  chatRoute?: ChatRoute,
  onUsage?: (chunk: StreamChunk, metadata: GatewayMetadata) => void,
): AsyncIterable<StreamChunk> {
  const state: RequestState = { apiKey: undefined, error: undefined, reasoningEffort, chatRoute, metadata: {} }
  let iterator: AsyncIterator<StreamChunk> | undefined
  try {
    const source = requestState.run(state, () => stream()[Symbol.asyncIterator]())
    iterator = source
    while (true) {
      const { done, value } = await requestState.run(state, () => source.next())
      if (done) {
        iterator = undefined
        return
      }
      if (value.type === 'usage') onUsage?.(value, state.metadata)
      if (value.type === 'finish' && value.reason.kind === 'error') {
        const failure = displayFailure(value.reason.failure, state, report)
        yield { ...value, reason: { kind: 'error', failure } }
      } else {
        yield value
      }
    }
  } catch (error) {
    if (error instanceof LlmError) {
      const failure = displayFailure(error.failure, state, report)
      if (failure !== error.failure) {
        if ('fromFailure' in LlmError && typeof LlmError.fromFailure === 'function') {
          throw LlmError.fromFailure(failure, { cause: error })
        }
        // Older Harness releases accept plugin-specific codes in the constructor.
        throw new LlmError(failure.message, failure.code as ConstructorParameters<typeof LlmError>[1], failure)
      }
    }
    throw error
  } finally {
    await requestState.run(state, () => iterator?.return?.())
  }
}
