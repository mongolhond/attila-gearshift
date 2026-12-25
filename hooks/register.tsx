// Wires the rules to Claude Code. In order, for every prompt:
//   prompt.submit   rate it, decide, and ask about compacting when that pays
//   turn.step       send the main conversation's requests with that model and effort
//   turn.complete   make the session's own model follow, and write one log line
// The row above the prompt box and /gearshift show and change the choice.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Memory, Status } from '../types'
import { adviceFor, adviceText, decide, EFFORTS, familyOf, isFableOffered, setupName, withPins } from './decide'
import type { Decision, Effort, Model, Pins, Rating, Setup, Situation } from './decide'
import { DEFAULT_POLICY, parsePolicy } from './policy'
import type { Mode, Policy } from './policy'
import { isGoOn, parseRating, RATER_SYSTEM, raterPrompt, RATING_SCHEMA, withoutEditorNotes } from './rate'
import type { RatingContext } from './rate'

const FRESH: Memory = {
  mode: null, setup: null, advice: null, rating: null, boost: 0, pins: {}, ranOn: null,
  seenEffort: null, seenModel: null, releasedModel: null, releasedMax: false, keptAtTokens: 0,
}
const memory = atom({ plugin: 'attila-gearshift', key: 'memory' } as const, FRESH)
const status = atom({ plugin: 'attila-gearshift', key: 'status' } as const, { phase: 'idle', isUnrated: false } as Status)

const COMPACT = 'Compact first'
const KEEP = 'Keep everything'
const COMPACT_NOTE = 'A new, separate task starts next. Keep decisions, open points, preferences and file paths; leave out the detail of finished work.'

/** What one turn runs on, settled when its prompt is sent. */
type Plan = {
  setup: Setup | null
  rating: Rating | null
  /** The turn runs exactly as Claude Code would run it. */
  isHandsOff: boolean
  /** "ultrathink" raises the turn by itself; leave that alone. */
  keepsEngineEffort: boolean
  /** This prompt waits for a compaction: its turn ends without asking the model, and it is sent again after. */
  heldText: string | null
  ratingMs: number
  /** What the rating itself used. */
  raterTokens: Tokens | null
  contextTokens: number | null
}
type Tokens = { input: number; output: number }
type Turn = Plan & {
  turnId: string
  /** What Claude Code itself asked for on the first step. If that changes during the turn (a fallback, a skill, a hand pick), it wins. */
  own: { model: string; effort: unknown } | null
  ranOn: string | null
  calls: number
  answeredBy: Record<string, number>
  tokens: { input: number; output: number; read: number; write5m: number; write1h: number }
}

let policy: Policy = DEFAULT_POLICY
let upcoming: Plan | null = null
let running: Turn | null = null
let following: Model | null = null
let resumed: { tokens: number; isExpired: boolean } | null = null
let isLaunchRead = false

const plan = (setup: Setup | null, rating: Rating | null, more: Partial<Plan> = {}): Plan => ({
  setup, rating, isHandsOff: false, keepsEngineEffort: false, heldText: null, ratingMs: 0, raterTokens: null, contextTokens: null, ...more,
})
const isEffort = (v: unknown): v is Effort => EFFORTS.includes(v as Effort)
const inThousands = (tokens: number) => `${Math.round(tokens / 1000).toLocaleString('en-US')},000`

const remember = ($: EngineInterface, change: (m: Memory) => Memory) => update($, memory, change, { lasts: 'transcript' })
const debug = ($: EngineInterface, what: string, error: unknown) =>
  $.ui.log(`${what}: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })

async function homeOf($: EngineInterface): Promise<string> {
  return (await $.env.get('GEARSHIFT_HOME')) ?? `${await $.env.get('HOME')}/.claude/attila-gearshift`
}

async function loadPolicy($: EngineInterface): Promise<Policy> {
  try {
    policy = parsePolicy(await $.fs.read(`${await homeOf($)}/policy.json`))
  } catch {
    policy = DEFAULT_POLICY
  }
  return policy
}

const modeOf = (m: Memory): Mode => m.mode ?? policy.mode

// ---------------------------------------------------------------- situation

/** The newest rows of the conversation; undefined when they can't be read. */
async function newest($: EngineInterface, last: number) {
  const rows = await $.session.messages({ last })
  return Array.isArray(rows) ? rows : undefined
}

async function look($: EngineInterface, m: Memory): Promise<Situation> {
  const usage = await $.session.usage()
  const own = await $.session.model()
  if ((await newest($, 1))?.length === 0) return { isFirst: true, isWarm: false, tokens: 0, model: own }
  const model = m.ranOn ?? own
  if (usage.promptCache) return { isFirst: false, isWarm: usage.promptCache.isWarm, tokens: usage.context.tokens, model }
  if (resumed) return { isFirst: false, isWarm: !resumed.isExpired, tokens: usage.context.tokens ?? resumed.tokens, model }
  // Resumed without a word on its state: take a model change to be costly.
  return { isFirst: false, isWarm: true, tokens: usage.context.tokens ?? policy.cheapBelowTokens, model }
}

async function contextOf($: EngineInterface, attachments: number): Promise<RatingContext> {
  const rows = (await newest($, 60)) ?? []
  const asked = rows.filter(r => r.role === 'user' && withoutEditorNotes(r.text) !== '').map(r => r.text)
  const replies = rows.filter(r => r.role === 'assistant' && r.text.trim() !== '')
  return { earlier: asked.slice(-2), lastReply: replies.at(-1)?.text ?? '', attachments }
}

// -------------------------------------------------- picks made by the person

/** The panel hands its picks to the session as settings of their own. */
async function panelPicks($: EngineInterface): Promise<{ model: string | null; effort: Effort | null }> {
  const flags: Record<string, unknown> = { ...(await $.settings.read({ source: 'flag' })) }
  return {
    model: typeof flags.model === 'string' && flags.model !== '' ? flags.model : null,
    effort: isEffort(flags.effortLevel) ? flags.effortLevel : null,
  }
}

async function startModel($: EngineInterface): Promise<Model | undefined> {
  const user: Record<string, unknown> = { ...(await $.settings.read({ source: 'user' })) }
  const env = typeof user.env === 'object' && user.env !== null ? (user.env as Record<string, unknown>) : {}
  const name = env.ANTHROPIC_MODEL ?? user.model
  return typeof name === 'string' ? familyOf(name) : undefined
}

/** A pick in the panel that wasn't there before. */
function withPanelPicks(m: Memory, picks: { model: string | null; effort: Effort | null }): Memory {
  const pins: Pins = { ...m.pins }
  if (picks.effort !== null && picks.effort !== m.seenEffort) pins.effort = { level: picks.effort, from: 'picker' }
  if (picks.model !== null && picks.model !== m.seenModel) pins.model = { name: picks.model, from: 'picker' }
  return { ...m, pins, setup: m.setup && withPins(m.setup, pins, policy), seenEffort: picks.effort ?? m.seenEffort, seenModel: picks.model ?? m.seenModel }
}

/** --model and --effort, from this program's own arguments. Counted once, for the first prompt of a run. */
async function launchPicks($: EngineInterface): Promise<{ hasModel: boolean; effort: Effort | null }> {
  if (isLaunchRead) return { hasModel: false, effort: null }
  isLaunchRead = true
  try {
    const { stdout } = await $.process.run(['/bin/sh', '-c', 'ps -ww -o args= -p "$PPID"'], { timeoutMs: 2_000 })
    const value = (flag: string) => new RegExp(`\\s--${flag}[= ]([\\w.-]+)`).exec(stdout)?.[1]
    const effort = value('effort') ?? (await $.env.get('CLAUDE_CODE_EFFORT_LEVEL'))
    return { hasModel: familyOf(value('model')) !== undefined, effort: isEffort(effort) ? effort : null }
  } catch {
    return { hasModel: false, effort: null }
  }
}

/** Notices every choice the person made since the last prompt, and keeps it. */
async function takePicks($: EngineInterface): Promise<Memory> {
  const launch = await launchPicks($)
  const picks = await panelPicks($)
  const own = await $.session.model()
  const start = await startModel($)
  return remember($, was => {
    const pins: Pins = { ...was.pins }
    if (launch.effort !== null) pins.effort = { level: launch.effort, from: 'picker' }
    if (launch.hasModel) pins.model = { name: own, from: 'picker' }
    const m = withPanelPicks({ ...was, pins }, picks)
    // Nothing decided here yet, and already not on the start model: a project's setting, or an older
    // conversation on a model picked back then. Somebody's choice.
    const now = familyOf(own)
    const isElsewhere = now === 'fable' || (start !== undefined && now !== start)
    return !m.pins.model && m.setup === null && m.releasedModel === null && isElsewhere
      ? { ...m, pins: { ...m.pins, model: { name: own, from: 'picker' } } }
      : m
  })
}

/**
 * Claude Code keeps max effort out of every setting a mod can read, so a pick of max shows only
 * in the effort of a turn's first request. Resolves to the turn's setup with that pick in it.
 */
async function withMaxPick($: EngineInterface, setup: Setup, engineEffort: unknown): Promise<Setup> {
  const m = await read($, memory)
  const pin = m.pins.effort
  const pins: Pins = { ...m.pins }
  if (engineEffort === 'max') {
    if (m.releasedMax || pin?.level === 'max' || pin?.from === 'prompt') return setup
    pins.effort = { level: 'max', from: 'picker' }
  } else {
    // Another level picked in the panel after max.
    const later = pin?.level === 'max' && pin.from === 'picker' ? (await panelPicks($)).effort : null
    if (later !== null) pins.effort = { level: later, from: 'picker' }
    else if (!m.releasedMax) return setup
  }
  await remember($, was => ({ ...was, pins, setup: was.setup && withPins(was.setup, pins, policy), releasedMax: false }))
  return withPins(setup, pins, policy)
}

// ------------------------------------------------------------ rate and decide

async function rate($: EngineInterface, text: string, context: RatingContext, by: Policy['rater']): Promise<{ rating: Rating | undefined; tokens: Tokens | null }> {
  const answer = await $.model.complete({
    model: by.model, effort: by.effort, timeoutMs: by.timeoutMs, maxTokens: 2_000,
    system: RATER_SYSTEM, prompt: raterPrompt(text, context), schema: RATING_SCHEMA,
  })
  return {
    rating: answer.isAnswered ? parseRating(answer.text, text) : undefined,
    tokens: answer.usage ? { input: answer.usage.input_tokens, output: answer.usage.output_tokens } : null,
  }
}

const setupOf = (d: Decision): Setup => ({ model: d.model, effort: d.effort, grade: d.grade })

/**
 * Decides what this prompt runs on. `joined` is the turn that is running while the prompt is sent:
 * the prompt may become part of it, so it can raise that turn, never lower it or cut it short.
 */
async function prepare($: EngineInterface, text: string, attachments: number, joined: Turn | null): Promise<Plan | null> {
  await loadPolicy($)
  if (modeOf(await read($, memory)) === 'off') return joined ? null : plan(null, null, { isHandsOff: true })
  let m = await takePicks($)
  const at = await look($, m)
  const more: Partial<Plan> = { keepsEngineEffort: /\bultrathink\b/i.test(text), contextTokens: at.tokens ?? null }

  if (m.setup !== null && isGoOn(text)) {
    if (joined) return null
    const setup = withPins(m.setup, m.pins, policy)
    await remember($, was => ({ ...was, setup }))
    return plan(setup, m.rating, more)
  }

  await update($, status, s => ({ ...s, phase: 'rating' as const }))
  const startedAt = await $.clock.now()
  let rated: Rating | undefined
  try {
    const answer = await rate($, text, await contextOf($, attachments), policy.rater)
    rated = answer.rating
    more.raterTokens = answer.tokens
  } catch (error) {
    debug($, 'rating failed', error)
  }
  more.ratingMs = (await $.clock.now()) - startedAt
  m = await read($, memory)

  if (rated === undefined) {
    await update($, status, s => ({ phase: 'idle' as const, isUnrated: joined ? s.isUnrated : true }))
    if (joined) return null
    const setup = withPins(m.setup ?? { ...policy.fallback, grade: 4 }, m.pins, policy)
    await remember($, was => ({ ...was, setup, advice: null }))
    return plan(setup, null, more)
  }
  const rating = rated

  // A model named in a prompt holds for that task; the Stronger button too.
  const pins: Pins = { ...m.pins }
  let boost = m.boost
  if (rating.newTask) {
    boost = 0
    if (pins.model?.from === 'prompt') pins.model = null
    if (pins.effort?.from === 'prompt') pins.effort = null
  }
  if (rating.namedModel !== 'none') pins.model = { name: rating.namedModel, from: 'prompt' }
  if (rating.namedEffort !== 'none') pins.effort = { level: rating.namedEffort, from: 'prompt' }

  let decision = decide(rating, at, pins, boost, policy)
  let advice = adviceFor(rating, at, boost, policy)
  if (joined) {
    await update($, status, s => ({ ...s, phase: 'idle' as const }))
    if (decision.grade <= (joined.setup?.grade ?? 0)) return null
    const setup = setupOf(decision)
    joined.setup = setup
    await remember($, was => ({ ...was, setup, advice, rating, pins, boost }))
    return null
  }

  let keptAtTokens = m.keptAtTokens
  let isCompacting = false
  const tokens = at.tokens ?? 0
  if (decision.askToCompact && attachments === 0 && modeOf(m) === 'auto' && tokens > keptAtTokens + policy.askToCompactAboveTokens) {
    isCompacting = await wantsToCompact($, tokens)
    if (isCompacting) {
      const after = { ...at, tokens: undefined }
      decision = decide(rating, after, pins, boost, policy)
      advice = adviceFor(rating, after, boost, policy)
    }
    keptAtTokens = isCompacting ? 0 : tokens
  }

  const setup = setupOf(decision)
  await remember($, was => ({ ...was, setup, advice, rating, pins, boost, keptAtTokens }))
  await update($, status, () => ({ phase: isCompacting ? ('compacting' as const) : ('idle' as const), isUnrated: false }))
  return plan(setup, rating, { ...more, heldText: isCompacting ? text : null })
}

async function wantsToCompact($: EngineInterface, tokens: number): Promise<boolean> {
  try {
    const answer = await $.ui.ask(
      `This looks like a new task that doesn't need the ${inThousands(tokens)} tokens of conversation so far. Every step re-reads them. Compact first?`,
      { header: 'New task', options: [COMPACT, KEEP] },
    )
    return answer === COMPACT
  } catch {
    return false // Dismissed, or nobody there to ask.
  }
}

// ----------------------------------------------------------- after the turn

/** Makes the session's own model the one that answers, so the picker, compaction and subagents agree with it. Runs once the session is idle. */
async function follow($: EngineInterface, model: string): Promise<void> {
  const want = familyOf(model)
  if (want === undefined || want === familyOf(await $.session.model())) return
  // In a scripted run (claude -p) the command's own output would replace the answer.
  if ((await $.session.surfaces()).length === 0) return
  following = want
  try {
    await $.command.run({ command: 'model', args: model })
  } catch (error) {
    debug($, 'the session model did not follow', error)
  }
  following = null
}

async function compactThenStart($: EngineInterface, text: string, next: Plan): Promise<void> {
  try {
    await $.command.run({ command: 'compact', args: COMPACT_NOTE })
  } catch (error) {
    debug($, 'compaction failed', error)
  }
  await update($, status, s => ({ ...s, phase: 'idle' as const }))
  upcoming = { ...next, heldText: null }
  const sent = await $.prompt.submit({ text, asUser: true })
  if (sent.drop !== undefined) {
    upcoming = null
    await $.prompt.fill({ text })
    $.ui.toast('Your prompt is back in the box. Send it again to start.')
  }
}

/** One line per turn: what was picked and what it used. Never the prompt, nor anything from it. */
async function record($: EngineInterface, turn: Turn, m: Memory, outcome: string): Promise<void> {
  const r = turn.rating
  const line = {
    at: new Date(await $.clock.now()).toISOString(), session: await $.session.id(), mode: modeOf(m), outcome,
    grade: turn.setup?.grade ?? null, model: turn.setup?.model ?? null, effort: turn.setup?.effort ?? null, answeredBy: turn.answeredBy,
    kind: r?.kind ?? null, difficulty: r?.difficulty ?? null, stakes: r?.stakes ?? null, confidence: r?.confidence ?? null,
    newTask: r?.newTask ?? null, needsHistory: r?.needsHistory ?? null, failed: r?.lastAttemptFailed ?? null, boost: m.boost,
    modelBy: m.pins.model?.from ?? 'router', effortBy: turn.keepsEngineEffort ? 'ultrathink' : (m.pins.effort?.from ?? 'router'),
    calls: turn.calls, tokens: turn.tokens, contextTokens: turn.contextTokens,
    ratingMs: turn.ratingMs, rater: turn.raterTokens && { model: policy.rater.model, ...turn.raterTokens },
  }
  await $.process.run(['/bin/sh', '-c', 'mkdir -p "$(dirname "$0")" && cat >> "$0"', `${await homeOf($)}/decisions.jsonl`], { stdin: `${JSON.stringify(line)}\n` })
}

// ------------------------------------------------------- buttons and command

async function stronger($: EngineInterface): Promise<void> {
  const m = await read($, memory)
  if (m.rating === null) return
  const boost = Math.min(4, m.boost + 1)
  const at = await look($, m)
  const setup = setupOf(decide(m.rating, at, m.pins, boost, policy))
  const advice = adviceFor(m.rating, at, boost, policy)
  if (setup.grade === m.setup?.grade) {
    $.ui.toast('Already at the strongest automatic setup. Fable is one click away.')
    return
  }
  await remember($, was => ({ ...was, boost, setup, advice }))
  $.ui.toast(`From your next prompt: ${setupName(setup)}.`)
}

async function useFable($: EngineInterface): Promise<void> {
  const m = await read($, memory)
  const at = await look($, m)
  const pins: Pins = { ...m.pins, model: { name: 'fable', from: 'button' } }
  const setup = m.rating ? setupOf(decide(m.rating, at, pins, m.boost, policy)) : withPins({ ...policy.fallback, grade: 4 }, pins, policy)
  await remember($, was => ({ ...was, pins, setup }))
  const isCostly = at.isWarm && (at.tokens ?? 0) > policy.cheapBelowTokens
  $.ui.toast(isCostly ? `Fable from your next prompt. That stores ${inThousands(at.tokens ?? 0)} tokens of conversation again.` : 'Fable from your next prompt.')
  // While a turn runs, its end takes care of this.
  if (running === null) await follow($, 'fable')
}

async function setMode($: EngineInterface, mode: Mode): Promise<void> {
  const was = await read($, memory)
  if (mode === 'auto') {
    // Lets go of every pick made so far; a new one counts again.
    const picks = await panelPicks($)
    const own = await $.session.model()
    await remember($, m => ({
      ...m, mode, setup: null, advice: null, pins: {}, boost: 0, seenEffort: picks.effort ?? m.seenEffort, seenModel: picks.model ?? m.seenModel,
      releasedModel: own, releasedMax: m.releasedMax || (m.pins.effort?.level === 'max' && m.pins.effort.from === 'picker'),
    }))
    return
  }
  await remember($, m => ({ ...m, mode }))
  // The picker's settings apply again, so give back the model it started with, unless the person has picked one since.
  const start = await startModel($)
  if (modeOf(was) === 'auto' && was.setup !== null && !was.pins.model && start !== undefined) await follow($, start)
}

const BY: Record<string, string> = { picker: 'your pick', button: 'your pick', prompt: 'named in your prompt', 'claude-code': 'set by Claude Code' }

function describe(m: Memory): string {
  if (modeOf(m) === 'off') return 'The router is off in this conversation. Your picker settings apply.'
  if (m.setup === null) return 'The router is on. Your next prompt decides the model and effort.'
  const lines = [`${modeOf(m) === 'show' ? 'Would use' : 'In use'}: ${setupName(m.setup)} (grade ${m.setup.grade} of 5).`]
  if (m.pins.model) lines.push(`Model: ${BY[m.pins.model.from]}.`)
  if (m.pins.effort) lines.push(`Effort: ${BY[m.pins.effort.from]}.`)
  if (adviceText(m, policy)) lines.push(adviceText(m, policy))
  if (m.rating) {
    const r = m.rating
    lines.push(
      `Last rating: ${r.reason || r.kind}. Difficulty ${r.difficulty}, stakes ${r.stakes}, clarity ${r.clarity}, confidence ${r.confidence}.` +
        `${r.newTask ? ' New task.' : ''}${r.lastAttemptFailed ? ' Last attempt failed.' : ''}${m.boost ? ` Raised by you: ${m.boost}.` : ''}`,
    )
  }
  return lines.join('\n')
}

const HELP = '/gearshift auto, show or off: for this conversation. /gearshift report [days]: what was used, and what it cost.\nGrades and limits: ~/.claude/attila-gearshift/policy.json'

async function runRouter($: EngineInterface, args: string): Promise<string> {
  const [verb = '', ...rest] = args.trim().split(/\s+/)
  if (verb === 'auto' || verb === 'show' || verb === 'off') {
    await setMode($, verb)
    return describe(await read($, memory))
  }
  if (verb === 'report') {
    const days = /^\d+$/.test(rest[0] ?? '') ? rest[0]! : '14'
    const ran = await $.process.run(['/usr/bin/env', 'python3', `${$.plugin.root}/scripts/report.py`, '--home', await homeOf($), '--days', days], { timeoutMs: 120_000 })
    return ran.exitCode === 0 ? ran.stdout.trimEnd() : `The report failed: ${ran.stderr.trim().slice(-400)}`
  }
  if (verb === 'eval') return evaluate($, rest)
  await loadPolicy($)
  return `${describe(await read($, memory))}\n${HELP}`
}

type Case = { id: string; text: string } & RatingContext

/** For tuning: rates a file of prompts exactly as a live prompt is rated. /gearshift eval <cases.json> <out.json> [model] [effort] [repeats] */
async function evaluate($: EngineInterface, args: readonly string[]): Promise<string> {
  const [from, to, model = policy.rater.model, effort, repeats = '1'] = args
  if (from === undefined || to === undefined) return 'Usage: /gearshift eval <cases.json> <out.json> [model] [effort] [repeats]'
  const by = { model, effort: isEffort(effort) ? effort : policy.rater.effort, timeoutMs: 90_000 }
  const cases = JSON.parse(await $.fs.read(from)) as Case[]
  const jobs = cases.flatMap(c => Array.from({ length: Number(repeats) || 1 }, () => c))
  const results: { id: string; ms: number; rating: Rating | null }[] = []
  let at = 0
  const work = async () => {
    while (at < jobs.length) {
      const job = jobs[at++]!
      const startedAt = await $.clock.now()
      const answer = await rate($, job.text, job, by).catch(() => undefined)
      results.push({ id: job.id, ms: (await $.clock.now()) - startedAt, rating: answer?.rating ?? null })
    }
  }
  await Promise.all(Array.from({ length: 12 }, work))
  await $.fs.write(to, JSON.stringify(results))
  return `Rated ${results.length}, failed ${results.filter(r => r.rating === null).length}.`
}

// ------------------------------------------------------------------- hooks

const FROM_A_PERSON = ['composer', 'bridge', 'sdk']
const FOLLOWS_THE_MODEL = ['general-purpose', 'Explore', 'Plan', 'claude']

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await loadPolicy($)
    await $.command.register({ name: 'gearshift', description: 'Model and effort router: what it uses, auto, show, off, report', argumentHint: '[auto | show | off | report [days]]' })
    return started
  })

  on('classic.SessionStart', ($, e, next) => {
    if ((e.source === 'resume' || e.source === 'fork') && typeof e.context_tokens === 'number') {
      resumed = { tokens: e.context_tokens, isExpired: e.prompt_cache_likely_expired === true }
    } else if (e.source === 'clear') {
      resumed = null
      upcoming = null
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.isMeta || !FROM_A_PERSON.includes(e.origin.kind)) return next(e)
    if (e.command) {
      // A command or skill brings its own settings.
      upcoming = plan(null, null, { isHandsOff: true })
      return next(e)
    }
    const joined = e.turnId !== undefined && running?.turnId === e.turnId ? running : null
    const planned = await prepare($, e.text, e.attachments?.length ?? 0, joined)
    if (planned) upcoming = planned
    const entered = await next(e)
    if (planned && entered.drop !== undefined) upcoming = null
    return entered
  }).catch(async ($, e, next) => {
    // The router must never stand between a person and their prompt.
    await update($, status, () => ({ phase: 'idle' as const, isUnrated: true }))
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const m = await read($, memory)
      running = {
        ...(upcoming ?? plan(m.setup, m.rating)), turnId: e.turnId, own: null, ranOn: null, calls: 0, answeredBy: {},
        tokens: { input: 0, output: 0, read: 0, write5m: 0, write1h: 0 },
      }
      upcoming = null
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const turn = running
    if (e.agentId !== undefined || turn === null || turn.turnId !== e.turnId) return yield* next(e)

    if (turn.heldText !== null) {
      const text = 'Compacting the conversation first. Your task starts right after.'
      yield { kind: 'text', index: 0, text }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: 'end_turn', usage: null }
    }

    if (turn.own === null) {
      turn.own = { model: e.model, effort: e.effort }
      if (turn.setup !== null && !turn.isHandsOff && !turn.keepsEngineEffort) turn.setup = await withMaxPick($, turn.setup, e.effort)
    }
    const m = await read($, memory)

    let sent = e
    if (turn.setup !== null && !turn.isHandsOff && modeOf(m) === 'auto') {
      const { model, effort } = turn.setup
      sent = {
        ...e,
        // The same model under another name would start a second stored conversation.
        model: e.model !== turn.own.model || familyOf(model) === familyOf(e.model) ? e.model : model,
        effort: e.effort !== turn.own.effort || turn.keepsEngineEffort ? e.effort : effort,
      }
    }
    const result = yield* next(sent)
    if (result.usage) {
      const u = result.usage
      turn.calls += 1
      turn.ranOn = u.model
      turn.answeredBy[u.model] = (turn.answeredBy[u.model] ?? 0) + 1
      turn.tokens.input += u.input_tokens
      turn.tokens.output += u.output_tokens
      turn.tokens.read += u.cache_read_input_tokens ?? 0
      turn.tokens.write1h += u.ephemeral_1h_input_tokens ?? 0
      turn.tokens.write5m += u.ephemeral_5m_input_tokens ?? (u.ephemeral_1h_input_tokens === undefined ? (u.cache_creation_input_tokens ?? 0) : 0)
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const turn = running
    if (e.agentId !== undefined || turn === null || turn.turnId !== e.turnId) return done
    running = null
    if (turn.heldText !== null) {
      void compactThenStart($, turn.heldText, turn).catch(error => debug($, 'the held prompt did not start', error))
      return done
    }
    const m = await remember($, was => ({ ...was, ranOn: turn.ranOn ?? was.ranOn }))
    if (turn.calls > 0) $.session.waitUntil(record($, turn, m, e.reason).catch(error => debug($, 'no log line', error)), { label: 'router log line' })
    if (m.setup !== null && !turn.isHandsOff && modeOf(m) === 'auto') void follow($, m.setup.model)
    return done
  })

  on('classic.PostModelSwitch', async ($, e, next) => {
    // A switch that the router asked for is no choice of the person's.
    if (following === null || following !== familyOf(e.to_model)) {
      if (e.source !== 'resume') {
        const from = e.source === 'auto' ? ('claude-code' as const) : ('picker' as const)
        await remember($, was => {
          const pins: Pins = { ...was.pins, model: { name: e.to_model, from } }
          return { ...was, pins, setup: was.setup && withPins(was.setup, pins, policy) }
        })
      }
    }
    return next(e)
  })

  // A pick in the panel is saved as well: notice it then, so the line shows it before the next prompt.
  on('classic.ConfigChange', async ($, e, next) => {
    const passed = await next(e)
    const picks = await panelPicks($)
    const m = await read($, memory)
    if ((picks.effort ?? m.seenEffort) !== m.seenEffort || (picks.model ?? m.seenModel) !== m.seenModel) await remember($, was => withPanelPicks(was, picks))
    return passed
  })

  on('command.run', { command: 'effort' }, async ($, e, next) => {
    const ran = await next(e)
    const level = (/\bto (low|medium|high|xhigh|max|auto)\b/i.exec(ran.text ?? '')?.[1] ?? e.args.trim()).toLowerCase()
    if (e.origin.kind !== 'plugin' && (isEffort(level) || level === 'auto')) {
      await remember($, was => {
        const pins: Pins = { ...was.pins, effort: isEffort(level) ? { level, from: 'picker' } : null }
        return { ...was, pins, setup: was.setup && withPins(was.setup, pins, policy) }
      })
    }
    return ran
  })

  // Until the session's own model has followed, a helper would start on the old one.
  on('agent.spawn', async ($, e, next) => {
    const setup = running?.isHandsOff === false ? running.setup : null
    const want = familyOf(setup?.model)
    if (
      setup && want !== undefined && want !== 'fable' && e.model === undefined && e.resume === undefined &&
      e.provider.plugin === 'engine' && FOLLOWS_THE_MODEL.includes(e.subagentType) &&
      want !== familyOf(e.parentModel) && modeOf(await read($, memory)) === 'auto'
    ) {
      return next({ ...e, model: want })
    }
    return next(e)
  })

  on('command.run', { command: 'gearshift' }, async ($, e) => ({ text: await runRouter($, e.args), isTextDisplayOnly: true as const }))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const m = await read($, memory)
    const s = await read($, status)
    const { Box, Button, Text } = $.ui.resolve(e)
    const mode = modeOf(m)
    const auto = <Button key="auto" label="Auto" onPress={() => setMode($, 'auto')} />
    const off = <Button key="off" label="Off" onPress={() => setMode($, 'off')} />

    if (mode === 'off') {
      return <Box gap="sm" flexWrap="wrap" alignItems="center"><Text dimColor>Router off here. Your picker settings apply.</Text>{auto}</Box>
    }
    if (s.phase !== 'idle') {
      return <Box gap="sm"><Text dimColor>{s.phase === 'rating' ? 'Auto: rating your prompt.' : 'Auto: compacting first, then your task starts.'}</Text></Box>
    }
    if (m.setup === null) {
      return <Box gap="sm" flexWrap="wrap" alignItems="center"><Text dimColor>Auto: picks the model and effort when you send a prompt.</Text>{off}</Box>
    }

    const { model, effort } = m.pins
    const picked = model && effort ? '' : model ? ` Model: ${BY[model.from]}.` : effort ? ` Effort: ${BY[effort.from]}.` : ''
    const why = s.isUnrated ? ' No rating this time.' : m.rating?.reason ? ` ${m.rating.reason}.` : ''
    const advice = s.isUnrated ? '' : adviceText(m, policy)
    const isOffered = isFableOffered(m.setup, m.rating, m.pins, policy)
    const head = mode === 'show' ? 'Would use' : model && effort ? 'Your pick' : 'Auto'
    return (
      <Box gap="sm" flexWrap="wrap" alignItems="center">
        <Text><Text bold>{head}: {setupName(m.setup)}.</Text><Text dimColor>{why}{picked}{advice && ` ${advice}`}{isOffered ? ' Fable may do better here.' : ''}</Text></Text>
        {mode === 'show' || model || effort ? auto : <Button key="stronger" label="Stronger" onPress={() => stronger($)} />}
        {mode === 'show' || familyOf(m.setup.model) === 'fable' ? null : <Button key="fable" label={isOffered ? 'Use Fable' : 'Fable'} onPress={() => useFable($)} />}
        {off}
      </Box>
    )
  })
}
