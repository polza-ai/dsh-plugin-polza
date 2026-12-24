import { expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gatewayFetch, withGatewayErrors } from '../src/gateway-errors.ts'
import { parsePolzaCatalogEntry } from '../src/contract.ts'
import { SpendLedger, priceRub } from '../src/spend.ts'

it('delivers the first SSE event while the response stays open and inspects metadata in order', async () => {
  let upstream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { upstream = controller } })
  const encoder = new TextEncoder()
  const metadata: unknown[] = []
  const iterator = withGatewayErrors(async function* () {
    const response = await gatewayFetch(async () => new Response(body, {
      headers: { 'content-type': 'text/event-stream', 'x-generation-id': 'gen_stream123' },
    }), 'fixture-key')('https://example.invalid')
    const reader = response.body!.getReader()
    try {
      for (let index = 0; index < 2; index++) {
        const { done } = await reader.read()
        if (done) return
        yield { type: 'usage', usage: {} } as never
      }
    } finally {
      await reader.cancel()
    }
  }, () => {}, undefined, undefined, (_chunk, facts) => metadata.push({ ...facts }))[Symbol.asyncIterator]()
  upstream.enqueue(encoder.encode('data: {"provider":"fixture/fp8","choices":[]}\n\n'))
  try {
    expect((await iterator.next()).done).toBe(false)
    expect(metadata[0]).toEqual({ generationId: 'gen_stream123', provider: 'fixture/fp8' })
    upstream.enqueue(encoder.encode('data: {"usage":{"completion_tokens_details":{"reasoning_tokens":0}}}\n\n'))
    expect((await iterator.next()).done).toBe(false)
    expect(metadata[1]).toEqual({ generationId: 'gen_stream123', provider: 'fixture/fp8', reasoningTokens: 0 })
  } finally {
    upstream.close()
    await iterator.return?.()
  }
}, 2_000)

it('uses the actual provider rate and keeps sessions isolated during a reset', async () => {
  const path = await mkdtemp(join(tmpdir(), 'polza-spend-fixture-'))
  try {
    const ledger = new SpendLedger(join(path, 'spend.json'), () => {})
    const model = parsePolzaCatalogEntry({ id: 'vendor/model', top_provider: { pricing: { prompt_per_million: 100, completion_per_million: 100 } } })!
    const rate = { promptPerMillion: 20, completionPerMillion: 50, cacheReadPerMillion: 5, cacheWritePerMillion: 7 }
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, reasoningTokens: 0 }
    expect(priceRub(model, usage, rate)).toBe(82)
    expect(priceRub(model, usage, { ...rate, completionPerMillion: null })).toBeNull()
    ledger.record('session-a', model.id, model, usage, { name: 'fixture/fp8', price: rate })
    ledger.record('session-b', model.id, model, usage)
    expect(ledger.get('session-a')).toMatchObject({ lastRub: 82, lastProvider: 'fixture/fp8', last: { reasoning: 0 } })
    expect(ledger.get('session-b')?.lastProvider).toBeUndefined()
    ledger.record('session-b', model.id, model, usage, { name: 'fixture/unknown', price: null })
    expect(ledger.get('session-b')).toMatchObject({ unpriced: 1, last: { unpriced: true } })
    await ledger.reset('session-a')
    const recovered = new SpendLedger(join(path, 'spend.json'), () => {})
    await recovered.load()
    expect(recovered.get('session-a')).toBeUndefined()
    expect(recovered.get('session-b')?.calls).toBe(2)
  } finally { await rm(path, { recursive: true, force: true }) }
})

it('reads the published reasoning defaults without fabricating a selectable level', () => {
  const model = parsePolzaCatalogEntry({ id: 'vendor/model', reasoning: { default_effort: 'low', default_enabled: true } })
  expect(model).toMatchObject({ reasoningDefaultEffort: 'low', reasoningEfforts: null, supportsReasoning: true })
})
