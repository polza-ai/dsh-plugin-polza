/**
 * Понятные пользователю тексты отказов агрегатора.
 *
 * Сырые сообщения Пользы (JSON, HTTP-коды, детали шлюза, коды апстрима)
 * остаются для логов и диагностики; в чат и в интерфейс уходит только
 * короткая фраза, по которой пользователь понимает, что делать.
 */
import { classifyBilling } from './billing.ts'
import type { BillingKind, BillingAlert } from './billing.ts'

/** Канонические классы отказа, которые harness и его retry-policy понимают. */
export type FailureKind =
  | 'AUTH'
  | 'QUOTA'
  | 'RATE_LIMIT'
  | 'CONTEXT_WINDOW_EXCEEDED'
  | 'INVALID_REQUEST'
  | 'SERVER'
  | 'TIMEOUT'
  | 'TRANSPORT'
  | 'PI_AI_ERROR'

export interface FailureFacts {
  /** Код от harness/провайдера (`RATE_LIMIT`, `PI_AI_ERROR`, …). */
  code?: string | undefined
  /** HTTP-статус ответа агрегатора. */
  status?: number | undefined
  /** Текст ошибки: `message`, `error.message`, тело ответа. */
  message?: string | undefined
}

/** Тексты, которые видит пользователь. Никаких внутренних деталей агрегатора. */
const MESSAGES: Readonly<Record<FailureKind, string>> = Object.freeze({
  AUTH: 'Не удалось авторизоваться. Проверьте ключ API в настройках Пользы.',
  QUOTA: 'Недостаточно средств или исчерпана квота. Пополните баланс или выберите другую модель.',
  RATE_LIMIT: 'Превышен лимит запросов. Подождите немного и попробуйте снова.',
  CONTEXT_WINDOW_EXCEEDED: 'Запрос не помещается в контекст модели. Сократите сообщение или начните новый диалог.',
  INVALID_REQUEST: 'Запрос отклонён. Проверьте параметры модели и попробуйте снова.',
  SERVER: 'Сервис модели временно недоступен. Попробуйте позже или выберите другую модель.',
  TIMEOUT: 'Модель не ответила вовремя. Попробуйте снова.',
  TRANSPORT: 'Нет связи с сервисом модели. Проверьте подключение к интернету и попробуйте снова.',
  PI_AI_ERROR: 'Модель не смогла ответить. Попробуйте снова.',
})

const QUOTA_PATTERNS: readonly RegExp[] = [
  /insufficient[\s_-]+(?:quota|balance|credits?|funds?)/iu,
  /not\s+enough\s+(?:funds?|credits?|balance|money)/iu,
  /недостаточно\s+(?:средств|средств\s+на\s+балансе|баланса)/iu,
  /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/iu,
  /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/iu,
  /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/iu,
  /\bout[\s_-]+of[\s_-]+(?:credits?|budget|funds?)\b/iu,
  /spending\s+limit\s+exceeded/iu,
  /api\s+key\s+is\s+disabled/iu,
]

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /\b(?:rate|requests?|tokens?)[\s_-]+limit(?:s)?[\s_-]+(?:exceeded|reached|hit)\b/iu,
  /\btoo\s+many\s+requests?\b/iu,
  /\b(?:try\s+again\s+later|retry\s+after)\b/iu,
  /\bRESOURCE_EXHAUSTED\b/u,
  /превышен\s+лимит\s+запросов/iu,
]

const CONTEXT_PATTERNS: readonly RegExp[] = [
  /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/iu,
  /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/iu,
  /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b/iu,
  /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/iu,
  /\bcontext[\s_-]length[\s_-]exceeded\b/iu,
  /превышен\s+контекст|контекст\s+переполнен/iu,
]

/** RouterAI-подобные ответы про отсутствие маршрута — это лимит выхода. */
const OUTPUT_BUDGET_PATTERNS: readonly RegExp[] = [
  /no\s+endpoints?\s+found/iu,
  /\b(?:no\s+providers?|no\s+candidates?)\b.{0,80}\b(?:after|were|removed|left)\b/iu,
  /removed\s+during\s+routing/iu,
  /(?:\bmax[_\s-]*(?:completion[_\s-]*)?tokens?\b|maximum\s+output\s+tokens?|output\s+limit)/iu,
  /не\s+осталось\s+провайдеров/iu,
]

const INVALID_REQUEST_PATTERNS: readonly RegExp[] = [
  /\binvalid\s+request\b/iu,
  /\bbad\s+request\b/iu,
  /\bunknown\s+(?:parameter|field|argument)\b/iu,
  /\bunsupported\s+(?:parameter|field|value|variant)\b/iu,
  /\bunrecognized\s+request\s+argument\b/iu,
  /\bmodel\s+not\s+found\b/iu,
  /\bdoes\s+not\s+exist\b/iu,
  /invalid\s+json|malformed\s+json/iu,
  /неверный\s+запрос/iu,
]

const AUTH_PATTERNS: readonly RegExp[] = [
  /\binvalid\s+api[\s_-]+key\b/iu,
  /\bincorrect\s+api[\s_-]+key\b/iu,
  /\bapi[\s_-]+key\s+(?:is\s+)?(?:invalid|not\s+valid|revoked|disabled|missing)\b/iu,
  /\b(?:unauthorized|forbidden)\b/iu,
  /\bauthentication\s+failed\b/iu,
  /\bpermission[\s_-]+denied\b/iu,
  /неверный\s+(?:api[\s_-]*)?ключ/iu,
]

const SERVER_PATTERNS: readonly RegExp[] = [
  /\binternal[\s_-]+server[\s_-]+error\b/iu,
  /\b(?:service|server)\s+unavailable\b/iu,
  /\bbad\s+gateway\b/iu,
  /\bgateway[\s_-]+timeout\b/iu,
  /\boverloaded\b/iu,
  /\bupstream\s+(?:error|failure|unavailable)\b/iu,
  /\bupstream\s+connect\b/iu,
  /\bempty\s+response\b/iu,
  /сервер\s+недоступен|внутренняя\s+ошибка\s+сервера/iu,
]

const TRANSPORT_PATTERNS: readonly RegExp[] = [
  /\bfetch\s+failed\b/iu,
  /\bECONNRESET\b|\bECONNREFUSED\b|\bETIMEDOUT\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEPIPE\b/u,
  /\bsocket\s+hang\s+up\b|\bother\s+side\s+closed\b|\bconnection\s+(?:aborted|closed|reset)\b/iu,
  /\bnetwork[\s_-]?error\b/iu,
]

const TIMEOUT_PATTERNS: readonly RegExp[] = [
  /\btimed?\s*out\b/iu,
  /\btimeout\b/iu,
  /\btimeouterror\b/iu,
  /\brequest\s+aborted\b/iu,
  /таймаут|время\s+ожидания/iu,
]

const CANONICAL_CODES: ReadonlySet<string> = new Set([
  'AUTH', 'QUOTA', 'RATE_LIMIT', 'CONTEXT_WINDOW_EXCEEDED', 'INVALID_REQUEST',
  'SERVER', 'TIMEOUT', 'TRANSPORT',
])

const testAny = (patterns: readonly RegExp[], text: string): boolean => patterns.some(pattern => pattern.test(text))

export function statusOfCode(code: string | undefined): number | undefined {
  const match = /^HTTP_(\d{3})$/u.exec((code ?? '').trim())
  return match === null ? undefined : Number.parseInt(match[1] as string, 10)
}

/**
 * Классифицировать отказ агрегатора в канонический код harness.
 *
 * Порядок: явный канонический код → сеть/таймаут → авторизация → деньги/квота →
 * лимит запросов → контекст → бюджет ответа → неверный запрос → сервер.
 */
export function classifyFailure(facts: FailureFacts): FailureKind {
  const code = (facts.code ?? '').trim().toUpperCase()
  const text = `${facts.message ?? ''}\n${facts.code ?? ''}`
  const status = facts.status ?? statusOfCode(code)

  if (status === 401 || status === 403 || testAny(AUTH_PATTERNS, text)) return 'AUTH'
  if (status === 402 || testAny(QUOTA_PATTERNS, text)) return 'QUOTA'
  if (status === 429 || testAny(RATE_LIMIT_PATTERNS, text)) return 'RATE_LIMIT'
  if (status === 413 || testAny(CONTEXT_PATTERNS, text)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (testAny(OUTPUT_BUDGET_PATTERNS, text)) return 'INVALID_REQUEST'
  if (status === 400 || testAny(INVALID_REQUEST_PATTERNS, text)) return 'INVALID_REQUEST'
  if (testAny(TIMEOUT_PATTERNS, text)) return 'TIMEOUT'
  if (testAny(TRANSPORT_PATTERNS, text)) return 'TRANSPORT'
  if ((status !== undefined && status >= 500) || testAny(SERVER_PATTERNS, text)) return 'SERVER'
  return CANONICAL_CODES.has(code) ? code as FailureKind : 'PI_AI_ERROR'
}

/** Понятный пользователю текст отказа; для неизвестных классов — undefined. */
export function userMessageForFailure(kind: FailureKind): string {
  return MESSAGES[kind]
}

/** Понятный текст по фактам отказа (или undefined, если класс неизвестен). */
export function userFailureMessage(facts: FailureFacts): string {
  return userMessageForFailure(classifyFailure(facts))
}

/** Текст для индикатора/уведомления о деньгах. */
export function billingUserMessage(kind: BillingKind): string {
  return kind === 'key-limit'
    ? 'Достигнут лимит ключа. Увеличьте лимит в кабинете Пользы или выберите другую модель.'
    : MESSAGES.QUOTA
}

/** Понятное сообщение для BillingAlert, без сырых деталей агрегатора. */
export function billingAlertFor(kind: BillingKind, at: number): BillingAlert {
  return { kind, message: billingUserMessage(kind), at }
}

/** Убрать из строки ключ API, чтобы он не попал в лог/сообщение. */
export function redactApiKey(text: string, apiKey: string | undefined): string {
  return apiKey === undefined || apiKey === '' ? text : text.replaceAll(apiKey, '[REDACTED]')
}

/** Проверка «это ошибка денег агрегатора?» без утечки деталей наружу. */
export function billingKindOfFailure(facts: FailureFacts): BillingKind | undefined {
  return classifyBilling({ message: facts.message ?? '', ...(facts.status === undefined ? {} : { status: facts.status }), ...(facts.code === undefined ? {} : { code: facts.code }) })
}
