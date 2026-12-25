import type { PolzaModelProvider } from './contract.ts'

export const PING_TTL_MS = 5 * 60_000
export const PING_CONCURRENCY = 3
export const PING_DEFAULT_TIMEOUT_SEC = 10
const MAX_RESPONSE_BYTES = 64 * 1024
export const PING_MAX_TARGETS = 12
export const validPingTimeout = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 120

export interface PingResult {
  provider: string
  verdict: 'fast' | 'slow' | 'dead'
  ms: number
}

export function canPingProvider(provider: PolzaModelProvider): boolean {
  return provider.reasoningLevels.includes('off') && provider.hasRequestPrice !== true &&
    provider.price !== null && provider.price.promptPerMillion !== null &&
    provider.price.completionPerMillion !== null
}

/** A short text probe should never need an unbounded response body. */
async function hasCompletion(response: Response): Promise<boolean> {
  const reader = response.body?.getReader()
  if (reader === undefined) return false
  const decoder = new TextDecoder()
  let remaining = MAX_RESPONSE_BYTES
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      remaining -= value.byteLength
      if (remaining < 0) return false
      text += decoder.decode(value, { stream: true })
    }
    const data = JSON.parse(text + decoder.decode()) as { choices?: { message?: { content?: unknown } }[] } | null
    return Array.isArray(data?.choices) && data.choices.some(choice => typeof choice?.message?.content === 'string' && choice.message.content.trim() !== '')
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export async function pingProvider(options: {
  baseUrl: string
  apiKey: string
  model: string
  provider: string
  signal: AbortSignal
  timeoutSec: number
  fetchImpl?: typeof fetch
}): Promise<PingResult> {
  const timeoutMs = options.timeoutSec * 1000
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
  const started = performance.now()
  let ok = false
  try {
    const response = await (options.fetchImpl ?? fetch)(`${options.baseUrl.replace(/\/+$/u, '')}/v1/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        model: options.model,
        provider: { only: [options.provider], allow_fallbacks: false },
        max_tokens: 4,
        stream: false,
        reasoning: { effort: 'none' },
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal,
    })
    if (response.ok) ok = await hasCompletion(response)
    else void response.body?.cancel().catch(() => {})
  } catch {
    options.signal.throwIfAborted()
  }
  options.signal.throwIfAborted()
  const ms = Math.round(performance.now() - started)
  return { provider: options.provider, verdict: !ok || ms > timeoutMs ? 'dead' : ms <= timeoutMs / 2 ? 'fast' : 'slow', ms }
}
