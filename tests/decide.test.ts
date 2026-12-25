import { describe, expect, test } from 'claude-code/testing'

import { decide, isCheapMoment, isFableOffered, withPins } from '../hooks/decide'
import type { Pins, Rating, Situation } from '../hooks/decide'
import { DEFAULT_POLICY as policy, parsePolicy } from '../hooks/policy'

const rating = (difficulty: number, more: Partial<Rating> = {}): Rating => ({
  kind: 'feature', difficulty, stakes: 2, clarity: 4, newTask: false, needsHistory: true, lastAttemptFailed: false,
  namedModel: 'none', namedEffort: 'none', confidence: 4, reason: 'Some work', ...more,
})
const FIRST: Situation = { isFirst: true, isWarm: false, tokens: 0, model: 'claude-opus-5-6' }
const LONG: Situation = { isFirst: false, isWarm: true, tokens: 300_000, model: 'claude-opus-5-6' }
const on = (model: string, at: Situation = LONG): Situation => ({ ...at, model })
const pick = (r: Rating, at: Situation, pins: Pins = {}, boost = 0) => {
  const d = decide(r, at, pins, boost, policy)
  return `${d.model} ${d.effort}`
}

describe('the table', () => {
  test('a new conversation gets the grade’s own model and effort', () => {
    expect([1, 2, 3, 4, 5].map(g => pick(rating(g, { newTask: true }), FIRST))).toEqual([
      'haiku medium', 'sonnet medium', 'claude-opus-5-6 medium', 'claude-opus-5-6 high', 'claude-opus-5-6 xhigh',
    ])
    expect(pick(rating(3, { newTask: true }), { ...FIRST, model: 'claude-sonnet-5-6' })).toBe('opus medium')
  })
  test('a long running conversation keeps its model and changes the effort', () => {
    expect([1, 2, 3, 4, 5].map(g => pick(rating(g, { newTask: true }), LONG))).toEqual(
      ['low', 'low', 'medium', 'high', 'xhigh'].map(e => `claude-opus-5-6 ${e}`),
    )
  })
  test('one level more on Sonnet and Haiku, and up to Opus for grades 4 and 5', () => {
    expect([1, 2, 3, 4, 5].map(g => pick(rating(g), on('claude-sonnet-5-6')))).toEqual([
      'claude-sonnet-5-6 medium', 'claude-sonnet-5-6 medium', 'claude-sonnet-5-6 high', 'opus high', 'opus xhigh',
    ])
  })
  test('Fable gets low to high', () => {
    const pins: Pins = { model: { name: 'fable', from: 'picker' } }
    expect([1, 2, 3, 4, 5].map(g => pick(rating(g), LONG, pins))).toEqual(['low', 'low', 'medium', 'high', 'high'].map(e => `fable ${e}`))
  })
})

describe('when the model may change', () => {
  test('small, cold or just compacted is cheap; long and warm is not', () => {
    expect(isCheapMoment({ ...LONG, tokens: 79_999 }, policy)).toBe(true)
    expect(isCheapMoment({ ...LONG, isWarm: false }, policy)).toBe(true)
    expect(isCheapMoment({ ...LONG, tokens: undefined }, policy)).toBe(true)
    expect(isCheapMoment({ ...LONG, tokens: 80_000 }, policy)).toBe(false)
  })
  test('after a long break the model follows the task again', () => {
    expect(pick(rating(2), { ...LONG, isWarm: false })).toBe('sonnet medium')
  })
  test('down only where a task starts, so one task stays on one model', () => {
    const small = { ...LONG, tokens: 50_000 }
    expect(pick(rating(2), small)).toBe('claude-opus-5-6 low')
    expect(pick(rating(2, { newTask: true }), small)).toBe('sonnet medium')
  })
  test('up at any cheap moment', () => {
    expect(pick(rating(3), on('claude-haiku-5-5', { ...LONG, tokens: 50_000 }))).toBe('opus medium')
    expect(pick(rating(3), on('claude-haiku-5-5'))).toBe('claude-haiku-5-5 high')
  })
})

describe('your own picks', () => {
  test('are put into a kept setup, with Fable capped at high', () => {
    const kept = { model: 'claude-opus-5-6', effort: 'xhigh', grade: 5 } as const
    expect(withPins(kept, {}, policy)).toEqual(kept)
    expect(withPins(kept, { model: { name: 'fable', from: 'picker' } }, policy)).toMatchObject({ model: 'fable', effort: 'high' })
    expect(withPins(kept, { model: { name: 'fable', from: 'picker' }, effort: { level: 'max', from: 'picker' } }, policy)).toMatchObject({ effort: 'max' })
  })
  test('once let go of, Fable is left at the next prompt', () => {
    expect(pick(rating(2), on('claude-fable-5-2'))).toBe('opus low')
    expect(pick(rating(4), on('claude-fable-5-2'))).toBe('opus high')
    expect(pick(rating(2, { newTask: true }), on('claude-fable-5-2', { ...LONG, tokens: 20_000 }))).toBe('sonnet medium')
  })
})

describe('doubt goes up', () => {
  test('high stakes or an unsure rating adds one grade, both together still one', () => {
    expect(decide(rating(2, { stakes: 4 }), LONG, {}, 0, policy).grade).toBe(3)
    expect(decide(rating(2, { confidence: 2 }), LONG, {}, 0, policy).grade).toBe(3)
    expect(decide(rating(2, { stakes: 5, confidence: 1 }), LONG, {}, 0, policy).grade).toBe(3)
    expect(decide(rating(5, { stakes: 5 }), LONG, {}, 0, policy).grade).toBe(5)
  })
  test('a failed attempt adds a grade, moves to Opus and never runs at low', () => {
    const failed = rating(1, { lastAttemptFailed: true })
    expect(pick(failed, on('claude-sonnet-5-6'))).toBe('opus medium')
    expect(pick(failed, on('claude-haiku-5-5'))).toBe('opus medium')
    expect(pick(failed, LONG)).toBe('claude-opus-5-6 medium')
    expect(decide(rating(3, { lastAttemptFailed: true }), LONG, {}, 0, policy).grade).toBe(4)
  })
  test('Stronger adds a grade', () => {
    expect(pick(rating(2), LONG, {}, 1)).toBe('claude-opus-5-6 medium')
    expect(pick(rating(3), on('claude-sonnet-5-6'), {}, 1)).toBe('opus high')
  })
})

describe('what must never happen', () => {
  const every = [1, 2, 3, 4, 5].flatMap(d => [1, 3, 5].flatMap(stakes => [1, 4].flatMap(confidence => [true, false].flatMap(newTask => [true, false].map(
    lastAttemptFailed => rating(d, { stakes, confidence, newTask, lastAttemptFailed, kind: 'visual design' }))))))
  const places = ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2'].flatMap(model => [FIRST, LONG, { ...LONG, isWarm: false }, { ...LONG, tokens: undefined }].map(at => ({ ...at, model })))

  test('Fable or max is never chosen for you', () => {
    for (const r of every) for (const at of places) for (const boost of [0, 1, 4]) {
      const d = decide(r, at, {}, boost, policy)
      expect(d.model).not.toBe('fable')
      expect(d.effort).not.toBe('max')
    }
  })
  test('a hand-picked setup is never changed', () => {
    const pins: Pins = { model: { name: 'claude-sonnet-5-6', from: 'picker' }, effort: { level: 'max', from: 'picker' } }
    for (const r of every) for (const at of places) expect(pick(r, at, pins)).toBe('claude-sonnet-5-6 max')
  })
  test('a hand-picked effort leaves the model to the router, and the other way round', () => {
    expect(pick(rating(2, { newTask: true }), FIRST, { effort: { level: 'high', from: 'picker' } })).toBe('sonnet high')
    expect(pick(rating(4), FIRST, { model: { name: 'haiku', from: 'picker' } })).toBe('haiku xhigh')
  })
})

describe('offers', () => {
  test('Fable is offered for the hardest work and for visual design', () => {
    const offered = (r: Rating, pins: Pins = {}) => isFableOffered(decide(r, LONG, pins, 0, policy), r, pins, policy)
    expect(offered(rating(5))).toBe(true)
    expect(offered(rating(3, { kind: 'visual design' }))).toBe(true)
    expect(offered(rating(4))).toBe(false)
    expect(offered(rating(5), { model: { name: 'fable', from: 'picker' } })).toBe(false)
    expect(offered(rating(5), { model: { name: 'sonnet', from: 'picker' } })).toBe(false)
  })
  test('compacting is offered only for a separate task in a long conversation', () => {
    const asks = (more: Partial<Rating>, tokens: number | undefined = 300_000) => decide(rating(2, more), { ...LONG, tokens }, {}, 0, policy).askToCompact
    expect(asks({ newTask: true, needsHistory: false })).toBe(true)
    expect(asks({ newTask: true, needsHistory: true })).toBe(false)
    expect(asks({ newTask: false, needsHistory: false })).toBe(false)
    expect(asks({ newTask: true, needsHistory: false }, 150_000)).toBe(false)
  })
})

describe('policy.json', () => {
  test('nothing, or nonsense, means the defaults', () => {
    for (const text of [undefined, '', '{', '[]', '"x"', '{"grades": 3, "rater": null}']) expect(parsePolicy(text)).toEqual(policy)
  })
  test('one value can be changed on its own', () => {
    const own = parsePolicy('{"mode":"show","grades":{"2":{"model":"opus"}},"askToCompactAboveTokens":0,"rater":{"timeoutMs":0}}')
    expect(own.mode).toBe('show')
    expect(own.grades[1]).toEqual({ model: 'opus', effort: 'medium', inPlace: 'low' })
    expect(own.grades[0]).toEqual(policy.grades[0])
    expect(own.askToCompactAboveTokens).toBe(0)
    expect(own.rater).toEqual(policy.rater)
  })
  test('a grade can’t name Fable, or a level that doesn’t exist', () => {
    const own = parsePolicy('{"grades":{"5":{"model":"fable","effort":"ultra"}},"fallback":{"model":"fable"}}')
    expect(own.grades[4]).toEqual(policy.grades[4])
    expect(own.fallback).toEqual(policy.fallback)
  })
})
