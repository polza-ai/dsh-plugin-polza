// Расход в рублях по сессиям harness: токены каждого вызова маршрута polza × цены каталога.
// Это оценка (биллинг Пользы — в её кабинете). Хранится в $DSH_HOME/polza/spend.json.
import { readFile } from 'node:fs/promises'
import { writeFileAtomic } from './atomic.ts'
import { estimatePolzaCostRub } from './contract.ts'
import type { PolzaCatalogModel, PolzaProviderPrice } from './contract.ts'

export interface TokenTotals {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface SessionSpend {
  rub: number
  calls: number
  tokens: TokenTotals
  /** Расход последнего вызова. */
  lastRub: number
  lastModel: string | null
  last?: TokenTotals & { reasoning?: number; unpriced?: true }
  lastProvider?: string
  modelProviders?: Record<string, Record<string, { calls: number; rub: number }>>
  /** Вызовы без цены в каталоге: их токены не оценены. */
  unpriced: number
  updatedAt: number
  /** Разбивка по моделям: служебные вызовы видны отдельно. */
  models?: Record<string, { calls: number; rub: number }>
}

/** Доля входа, прочитанного из кэша. */
export function cacheHitRate(tokens: TokenTotals): number | null {
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite
  return prompt === 0 ? null : tokens.cacheRead / prompt
}

export interface UsageLike {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

const MAX_SESSIONS = 500
const SAVE_DELAY_MS = 2_000

export function priceRub(model: PolzaCatalogModel | undefined, usage: UsageLike, rate?: PolzaProviderPrice): number | null {
  const pricing = rate === undefined ? model?.pricing ?? null
    : rate.promptPerMillion === null || rate.completionPerMillion === null ? null : {
      promptPerMillion: rate.promptPerMillion,
      completionPerMillion: rate.completionPerMillion,
      cacheReadPerMillion: rate.cacheReadPerMillion ?? null,
      cacheWritePerMillion: rate.cacheWritePerMillion ?? null,
    }
  return estimatePolzaCostRub(pricing, usageTotals(usage))
}

function usageTotals(usage: UsageLike): TokenTotals {
  return {
    input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0,
    cacheRead: usage.cacheReadTokens ?? 0, cacheWrite: usage.cacheWriteTokens ?? 0,
  }
}

function increment(totals: { calls: number; rub: number } | undefined, rub: number) {
  return { calls: (totals?.calls ?? 0) + 1, rub: (totals?.rub ?? 0) + rub }
}

export class SpendLedger {
  private sessions = new Map<string, SessionSpend>()
  private pendingSave = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly path: string, private readonly onError: (error: unknown) => void) {}

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as Record<string, SessionSpend>
      this.sessions = new Map(Object.entries(raw))
    } catch { /* пусто */ }
  }

  get(sessionId: string): SessionSpend | undefined {
    return this.sessions.get(sessionId)
  }

  record(sessionId: string, modelId: string, model: PolzaCatalogModel | undefined, usage: UsageLike,
    provider?: { name: string; price: PolzaProviderPrice | null },
  ): void {
    const rub = provider?.price === null ? null : priceRub(model, usage, provider?.price)
    const amount = rub ?? 0
    const last: NonNullable<SessionSpend['last']> = {
      ...usageTotals(usage),
      ...(usage.reasoningTokens === undefined ? {} : { reasoning: usage.reasoningTokens }),
      ...(rub === null ? { unpriced: true } : {}),
    }
    const current = this.sessions.get(sessionId) ?? {
      rub: 0, calls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, lastRub: 0, lastModel: null, unpriced: 0, updatedAt: 0,
    }
    const next: SessionSpend = {
      rub: current.rub + (rub ?? 0),
      calls: current.calls + 1,
      tokens: {
        input: current.tokens.input + (usage.inputTokens ?? 0),
        output: current.tokens.output + (usage.outputTokens ?? 0),
        cacheRead: current.tokens.cacheRead + (usage.cacheReadTokens ?? 0),
        cacheWrite: current.tokens.cacheWrite + (usage.cacheWriteTokens ?? 0),
      },
      lastRub: amount,
      lastModel: modelId,
      last,
      ...(provider === undefined ? {} : {
        lastProvider: provider.name,
        modelProviders: {
          ...current.modelProviders,
          [modelId]: {
            ...current.modelProviders?.[modelId],
            [provider.name]: increment(current.modelProviders?.[modelId]?.[provider.name], amount),
          },
        },
      }),
      ...(provider === undefined && current.modelProviders !== undefined ? { modelProviders: current.modelProviders } : {}),
      unpriced: current.unpriced + (rub === null ? 1 : 0),
      updatedAt: Date.now(),
      models: {
        ...current.models,
        [modelId]: { calls: (current.models?.[modelId]?.calls ?? 0) + 1, rub: (current.models?.[modelId]?.rub ?? 0) + (rub ?? 0) },
      },
    }
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, next)
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value as string)
    this.scheduleSave()
  }

  /** Готовая сумма (генерация картинки/видео): токенов нет, цену прислала Польза. */
  recordCost(sessionId: string, modelId: string, rub: number): void {
    const current = this.sessions.get(sessionId) ?? {
      rub: 0, calls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, lastRub: 0, lastModel: null, unpriced: 0, updatedAt: 0,
    }
    this.sessions.delete(sessionId)
    const { lastProvider: _previousProvider, ...session } = current
    this.sessions.set(sessionId, {
      ...session,
      rub: current.rub + rub,
      lastRub: rub,
      lastModel: modelId,
      last: usageTotals({}),
      updatedAt: Date.now(),
      models: { ...current.models, [modelId]: { calls: (current.models?.[modelId]?.calls ?? 0) + 1, rub: (current.models?.[modelId]?.rub ?? 0) + rub } },
    })
    this.scheduleSave()
  }

  private scheduleSave(): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.save() }, SAVE_DELAY_MS)
  }

  private persist(): Promise<void> {
    clearTimeout(this.timer)
    const operation = this.pendingSave.then(() => writeFileAtomic(this.path, JSON.stringify(Object.fromEntries(this.sessions))))
    this.pendingSave = operation.catch(error => { this.onError(error) })
    return operation
  }

  async save(): Promise<void> {
    await this.persist().catch(() => {})
  }

  async reset(sessionId: string): Promise<void> {
    const previous = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    try {
      await this.persist()
    } catch (error) {
      if (previous !== undefined && !this.sessions.has(sessionId)) this.sessions.set(sessionId, previous)
      throw error
    }
  }
}
