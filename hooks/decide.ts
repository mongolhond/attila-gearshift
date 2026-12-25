// The rules. No side effects: the same rating in the same situation always
// gives the same setup. The numbers come from policy.json (policy.ts).

import type { Advice, Effort, Model, Pins, Rating, Setup } from '../types'
import type { Policy } from './policy'

export type { Effort, Model, Pins, Rating, Setup }

export const MODELS: readonly Model[] = ['haiku', 'sonnet', 'opus', 'fable']
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

export type Situation = {
  /** Nothing has been answered in this conversation yet. */
  isFirst: boolean
  /** The stored conversation can still be re-read cheaply. */
  isWarm: boolean
  /** Size of the conversation; undefined right after a compaction. */
  tokens: number | undefined
  /** What the conversation runs on now: an alias or a full model id. */
  model: string
}

export type Decision = Setup & { askToCompact: boolean }

export function familyOf(name: string | undefined): Model | undefined {
  const text = (name ?? '').toLowerCase()
  if (text.includes('mythos')) return 'fable'
  return MODELS.find(model => text.includes(model))
}

const rank = (model: Model | undefined) => (model === undefined ? MODELS.indexOf('opus') : MODELS.indexOf(model))
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n))

export function shiftEffort(effort: Effort, by: number): Effort {
  // Max is never reached automatically.
  return EFFORTS[clamp(EFFORTS.indexOf(effort) + by, 0, EFFORTS.indexOf('xhigh'))] as Effort
}

const atMost = (effort: Effort, cap: Effort): Effort =>
  EFFORTS.indexOf(effort) > EFFORTS.indexOf(cap) ? cap : effort
const atLeast = (effort: Effort, floor: Effort): Effort =>
  EFFORTS.indexOf(effort) < EFFORTS.indexOf(floor) ? floor : effort

/** Doubt goes up: an uncertain rating or high stakes adds a grade, a failed attempt adds one more. */
export function gradeOf(rating: Rating, boost: number): number {
  const doubt = rating.stakes >= 4 || rating.confidence <= 2 ? 1 : 0
  const failed = rating.lastAttemptFailed ? 1 : 0
  return clamp(Math.round(rating.difficulty) + doubt + failed + boost, 1, 5)
}

/** Changing the model stores the whole conversation again, so it waits for a moment when that costs little. */
export function isCheapMoment(at: Situation, policy: Policy): boolean {
  return at.isFirst || !at.isWarm || at.tokens === undefined || at.tokens < policy.cheapBelowTokens
}

/** The effort for a grade on a model that isn't the grade's own. */
function effortInPlace(grade: number, model: Model | undefined, policy: Policy): Effort {
  const base = policy.grades[grade - 1]!.inPlace
  if (model === 'haiku' || model === 'sonnet') return shiftEffort(base, 1)
  if (model === 'fable') return atMost(base, policy.fableMaxEffort)
  return base
}

export function decide(rating: Rating, at: Situation, pins: Pins, boost: number, policy: Policy): Decision {
  const grade = gradeOf(rating, boost)
  const rung = policy.grades[grade - 1]!
  const here = familyOf(at.model)
  let model = at.model

  if (pins.model) {
    model = pins.model.name
  } else {
    const target: Model = rating.lastAttemptFailed && rank(rung.model) < rank('opus') ? 'opus' : rung.model
    const isCheap = isCheapMoment(at, policy)
    const goesUp = rank(target) > rank(here)
    const goesDown = rank(target) < rank(here)
    // Down only where a task starts, so one task doesn't bounce between models.
    const isTaskStart = at.isFirst || !at.isWarm || rating.newTask
    // Fable is a person's choice. Once they let go of it, the conversation leaves it.
    if (here === 'fable') model = isCheap && isTaskStart ? target : 'opus'
    else if (goesUp && (isCheap || grade >= 4 || rating.lastAttemptFailed)) model = target
    else if (goesDown && isCheap && isTaskStart) model = target
  }

  const family = familyOf(model)
  let effort = family === rung.model ? rung.effort : effortInPlace(grade, family, policy)
  if (rating.lastAttemptFailed) effort = atLeast(effort, 'medium')
  if (pins.effort) effort = pins.effort.level

  return {
    model,
    effort,
    grade,
    askToCompact:
      policy.askToCompactAboveTokens > 0 &&
      (at.tokens ?? 0) > policy.askToCompactAboveTokens &&
      rating.newTask &&
      !rating.needsHistory,
  }
}

/** What Auto would use for this prompt if the person had picked nothing. */
export function adviceFor(rating: Rating, at: Situation, boost: number, policy: Policy): Advice {
  const { model, effort, grade } = decide(rating, at, {}, boost, policy)
  return { model, effort, grade, isCostly: !isCheapMoment(at, policy) && familyOf(model) !== familyOf(at.model) }
}

/** The same setup with the person's own picks in it. */
export function withPins(setup: Setup, pins: Pins, policy: Policy): Setup {
  const model = pins.model?.name ?? setup.model
  const effort = pins.effort?.level ?? (familyOf(model) === 'fable' ? atMost(setup.effort, policy.fableMaxEffort) : setup.effort)
  return { ...setup, model, effort }
}

/** Fable is offered, never chosen: for the hardest work, and for kinds of work where it does clearly better. */
export function isFableOffered(setup: Setup, rating: Rating | null, pins: Pins, policy: Policy): boolean {
  if (pins.model || familyOf(setup.model) === 'fable') return false
  return setup.grade === 5 || policy.offerFableFor.includes(rating?.kind ?? '')
}

const EFFORT_NAMES: Record<Effort, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'extra high', max: 'max' }
export const effortName = (effort: Effort) => EFFORT_NAMES[effort]
export function modelName(model: string): string {
  const family = familyOf(model)
  return family === undefined ? model : family.charAt(0).toUpperCase() + family.slice(1)
}
export const setupName = (setup: { model: string; effort: Effort }) => `${modelName(setup.model)}, ${effortName(setup.effort)}`

/** The advice next to a pick, in words. Empty when nothing is picked, or Claude Code changed the model for a reason of its own. */
export function adviceText(m: { setup: Setup | null; advice: Advice | null; rating: Rating | null; pins: Pins }, policy: Policy): string {
  const { setup, advice, rating, pins } = m
  if (!setup || !advice || !(pins.model || pins.effort) || pins.model?.from === 'claude-code') return ''
  if (setupName(setup) === setupName(advice)) return 'Auto would pick the same.'
  if (!pins.model) return `Auto would use ${effortName(advice.effort)}.`
  const isFableFitting = familyOf(setup.model) === 'fable' && isFableOffered(advice, rating, {}, policy)
  return (
    `Auto would use ${setupName(advice)}${isFableFitting ? ', but Fable may do better here' : ''}.` +
    (advice.isCostly ? ' Changing the model now costs extra, because this conversation is long.' : '')
  )
}
