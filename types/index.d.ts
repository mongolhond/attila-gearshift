// The shapes the router keeps. Self-contained: Claude Code reads this file on its own.

export type Model = 'haiku' | 'sonnet' | 'opus' | 'fable'
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** What the rater says about one prompt. */
export type Rating = {
  kind: string
  difficulty: number
  stakes: number
  clarity: number
  newTask: boolean
  needsHistory: boolean
  lastAttemptFailed: boolean
  namedModel: Model | 'none'
  namedEffort: Effort | 'none'
  confidence: number
  reason: string
}

/** Where a choice that the router must keep came from. */
export type PinSource = 'picker' | 'prompt' | 'button' | 'claude-code'
export type Pins = {
  model?: { name: string; from: PinSource } | null
  effort?: { level: Effort; from: PinSource } | null
}

export type Setup = { model: string; effort: Effort; grade: number }
/** What Auto would use without the person's picks. isCostly: going there now stores a long conversation again. */
export type Advice = Setup & { isCostly: boolean }

/** What the router remembers for one conversation. Kept with it, so a resumed conversation goes on as it was. */
export type Memory = {
  /** null: as policy.json says. */
  mode: 'auto' | 'show' | 'off' | null
  /** What the conversation runs on, as last decided. */
  setup: Setup | null
  /** For the last rated prompt. Shown next to a pick. */
  advice: Advice | null
  rating: Rating | null
  /** Grades added with the Stronger button, for the current task. */
  boost: number
  pins: Pins
  /** The model that gave the last answer: the stored conversation is on it. */
  ranOn: string | null
  /** The panel's own picks as last seen, to notice a new one. */
  seenEffort: string | null
  seenModel: string | null
  /** The model that the session stood on when the person pressed Auto: not a pick any more. */
  releasedModel: string | null
  /** The person pressed Auto while the session stood on max effort: not a pick any more. */
  releasedMax: boolean
  /** Size of the conversation when the person last chose to keep it whole. */
  keptAtTokens: number
}

export type Status = { phase: 'idle' | 'rating' | 'compacting'; isUnrated: boolean }

declare module 'claude-code' {
  interface PluginState {
    'attila-gearshift': { memory: Memory; status: Status }
  }
}
