import { describe, expect, it } from 'vitest'
import {
  billingAlertFor, billingKindOfFailure, classifyFailure, redactApiKey, userFailureMessage, userMessageForFailure,
} from '../src/aggregator-error.ts'

describe('ошибки агрегатора для пользователя', () => {
  it('классифицирует отказы Пользы в канонические коды без утечки деталей', () => {
    expect(classifyFailure({ status: 400, message: 'Поле temperature должно быть числом' })).toBe('INVALID_REQUEST')
    expect(classifyFailure({ status: 401, message: 'Ключ pza_x отозван' })).toBe('AUTH')
    expect(classifyFailure({ status: 402, message: 'Недостаточно средств. Требуется: 1 ₽' })).toBe('QUOTA')
    expect(classifyFailure({ status: 403, message: 'Ключу запрещён доступ к этой модели' })).toBe('AUTH')
    expect(classifyFailure({ status: 404, message: 'Указанный маршрут модели не найден' })).toBe('PI_AI_ERROR')
    expect(classifyFailure({ status: 429, message: 'Слишком много запросов. Повторите позже.' })).toBe('RATE_LIMIT')
    expect(classifyFailure({ status: 429, message: 'Quota exceeded for this model' })).toBe('QUOTA')
    expect(classifyFailure({ status: 503, message: 'Шлюз временно недоступен' })).toBe('SERVER')
    expect(classifyFailure({ message: 'Quota exhausted upstream' })).toBe('QUOTA')
  })

  it('возвращает пользователю короткую фразу вместо JSON и HTTP-деталей', () => {
    const rate = userFailureMessage({ status: 429, message: 'Too many requests: rate_limit_error {"x":{"trace":"abc"}}' })
    expect(rate).toBe('Превышен лимит запросов. Подождите немного и попробуйте снова.')
    expect(rate).not.toContain('trace')
    expect(userMessageForFailure('AUTH')).toContain('ключ API')
    expect(userMessageForFailure('QUOTA')).toContain('Недостаточно средств')
    expect(redactApiKey('Ключ pza_secret отозван', 'pza_secret')).toBe('Ключ [REDACTED] отозван')
    expect(redactApiKey('Ключ pza_secret', undefined)).toBe('Ключ pza_secret')
  })

  it('не показывает пользователю внутренности для ошибок оплаты', () => {
    expect(billingKindOfFailure({ status: 402, message: 'Недостаточно средств' })).toBe('balance')
    expect(billingKindOfFailure({ status: 402, message: 'Достигнут дневной лимит по сумме' })).toBe('key-limit')
    expect(billingAlertFor('key-limit', 1).message).toBe('Достигнут лимит ключа. Увеличьте лимит в кабинете Пользы или выберите другую модель.')
    expect(billingAlertFor('balance', 1).message).toBe('Недостаточно средств или исчерпана квота. Пополните баланс или выберите другую модель.')
  })
})
