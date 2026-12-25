// policy.json holds the numbers a person may want to change. Anything missing
// or malformed there falls back to the default below, field by field, so a
// typo can't switch the router off or send work to a model by accident.

import { EFFORTS, MODELS } from './decide'
import type { Effort, Model } from './decide'

export type Mode = 'auto' | 'show' | 'off'
export type Grade = { model: Model; effort: Effort; inPlace: Effort }
export type Policy = {
  mode: Mode
  grades: Grade[]
  fableMaxEffort: Effort
  offerFableFor: string[]
  cheapBelowTokens: number
  askToCompactAboveTokens: number
  rater: { model: string; effort: Effort; timeoutMs: number }
  fallback: { model: Model; effort: Effort }
}

export const DEFAULT_POLICY: Policy = {
  mode: 'auto',
  grades: [
    { model: 'haiku', effort: 'medium', inPlace: 'low' },
    { model: 'sonnet', effort: 'medium', inPlace: 'low' },
    { model: 'opus', effort: 'medium', inPlace: 'medium' },
    { model: 'opus', effort: 'high', inPlace: 'high' },
    { model: 'opus', effort: 'xhigh', inPlace: 'xhigh' },
  ],
  fableMaxEffort: 'high',
  offerFableFor: ['visual design'],
  cheapBelowTokens: 80_000,
  askToCompactAboveTokens: 150_000,
  // Measured on 125 real prompts: Haiku and Sonnet rated too low or not the same twice; more effort didn't help.
  rater: { model: 'opus', effort: 'low', timeoutMs: 4_000 },
  fallback: { model: 'opus', effort: 'high' },
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const effort = (v: unknown, or: Effort): Effort => (EFFORTS.includes(v as Effort) ? (v as Effort) : or)
// Fable is only ever offered, so a grade can't name it.
const autoModel = (v: unknown, or: Model): Model => (MODELS.includes(v as Model) && v !== 'fable' ? (v as Model) : or)
const count = (v: unknown, or: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : or)

export function parsePolicy(text: string | undefined): Policy {
  let raw: unknown
  try {
    raw = JSON.parse(text ?? '')
  } catch {
    return DEFAULT_POLICY
  }
  if (!isRecord(raw)) return DEFAULT_POLICY
  const d = DEFAULT_POLICY
  const grades = isRecord(raw.grades) ? raw.grades : {}
  const rater = isRecord(raw.rater) ? raw.rater : {}
  const fallback = isRecord(raw.fallback) ? raw.fallback : {}
  return {
    mode: raw.mode === 'show' || raw.mode === 'off' || raw.mode === 'auto' ? raw.mode : d.mode,
    grades: d.grades.map((grade, i) => {
      const own = grades[String(i + 1)]
      const g = isRecord(own) ? own : {}
      return { model: autoModel(g.model, grade.model), effort: effort(g.effort, grade.effort), inPlace: effort(g.inPlace, grade.inPlace) }
    }),
    fableMaxEffort: effort(raw.fableMaxEffort, d.fableMaxEffort),
    offerFableFor: Array.isArray(raw.offerFableFor) ? raw.offerFableFor.filter((k): k is string => typeof k === 'string') : d.offerFableFor,
    cheapBelowTokens: count(raw.cheapBelowTokens, d.cheapBelowTokens),
    askToCompactAboveTokens: count(raw.askToCompactAboveTokens, d.askToCompactAboveTokens),
    rater: {
      model: typeof rater.model === 'string' && rater.model !== '' ? rater.model : d.rater.model,
      effort: effort(rater.effort, d.rater.effort),
      timeoutMs: count(rater.timeoutMs, d.rater.timeoutMs) || d.rater.timeoutMs,
    },
    fallback: { model: autoModel(fallback.model, d.fallback.model), effort: effort(fallback.effort, d.fallback.effort) },
  }
}
