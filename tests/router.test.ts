import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const FULL: Record<string, string> = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-6', fable: 'claude-fable-5-2' }
const full = (model: string) => FULL[model] ?? model
const SECRET = 'PROMPT-TEXT-THAT-MUST-NOT-BE-LOGGED'

type Rated = Record<string, unknown>
const rated = (difficulty: number, more: Rated = {}): Rated => ({
  reason: 'Routine documentation', kind: 'documentation', newTask: true, needsHistory: false, lastAttemptFailed: false,
  clarity: 4, stakes: 2, difficulty, confidence: 4, namedModel: 'none', namedEffort: 'none', ...more,
})

/** A stand-in for Claude Code: one conversation, with what the router did to it. */
function conversation($: Engine, on: On, start: Partial<ReturnType<typeof fresh>> = {}) {
  const w = { ...fresh(), ...start, messages: [...(start.messages ?? [])] }
  /** As the engine resolves it: the panel's pick, what was typed, else the level saved for the model. */
  const effort = () => (w.flags.effortLevel as string | undefined) ?? w.typed ?? (w.model === 'claude-opus-5-6' ? 'high' : 'medium')
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 25) })
  mock.env(on, { HOME: '/home/me' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'gearshift' } }))
  on('session.id', () => ({ value: 'session-1' }))
  on('session.surfaces', () => ({ value: w.isScripted ? [] : ['vscode'] }) as never)
  on('session.model', () => ({ value: w.model }))
  on('session.messages', (_, e) => ({ value: w.messages.slice(-(e.last ?? 1000)) }) as never)
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: w.tokens, window: 1_000_000 }, rateLimits: [], ...(w.isWarm === undefined ? {} : { promptCache: { isWarm: w.isWarm, ttl: '1h' as const } }) } }))
  on('session.waitUntil', () => ({ value: undefined }))
  on('settings.read', (_, e) => {
    if (w.isBroken) throw new Error('broken')
    const all = { env: { ANTHROPIC_MODEL: 'opus' }, model: 'opus', modelSettings: { 'claude-opus-5-6': { effortLevel: 'high' } }, ...w.flags }
    // As the real one: max is never in the settings.
    const seen = ({ effortLevel, ...rest }: Rated) => (effortLevel === 'max' || effortLevel === undefined ? rest : { ...rest, effortLevel })
    return { value: seen(e.source === 'flag' ? w.flags : all) } as never
  })
  on('fs.read', (_, e) => {
    if (w.policy === 'missing') throw new Error('ENOENT')
    return { value: e.path === '/home/me/.claude/attila-gearshift/policy.json' ? w.policy : '' }
  })
  on('model.complete', async (_, e) => {
    w.ratings.push(e.prompt as string)
    const next = w.rate.length > 1 ? w.rate.shift()! : w.rate[0]!
    if (next === 'throws') throw new Error('offline')
    if (next === 'times out') return { value: { isAnswered: false, reason: 'timeout', text: '', model: 'claude-haiku-5-5' } } as never
    return { value: { isAnswered: true, text: typeof next === 'string' ? next : JSON.stringify(next), model: 'claude-opus-5-6', usage: { input_tokens: 9, output_tokens: 8 } } } as never
  })
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    if (line.includes('ps -ww')) return { value: { exitCode: 0, stdout: w.args, stderr: '' } } as never
    if (line.includes('decisions.jsonl')) w.log.push(e.init?.stdin ?? '')
    if (line.includes('report.py')) return { value: { exitCode: 0, stdout: `report ${line.split('--days ')[1]}\n`, stderr: '' } } as never
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('ui.toast', (_, e) => { w.toasts.push(e.text); return { value: undefined } })
  on('ui.log', () => ({ value: undefined }))
  on('tool.call', (_, e) => {
    const question = (e as unknown as { questions: { question: string }[] }).questions[0]!.question
    w.questions.push(question)
    if (w.answer === undefined) throw new Error('nobody there')
    return { result: { answers: { [question]: w.answer } } } as never
  })
  on('prompt.submit', (_, e) => {
    if (w.isDropped) return { drop: 'no' }
    w.entered.push(e.text)
    return { text: e.text }
  })
  on('prompt.fill', () => ({ isFilled: true }) as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }) as never)
  on('turn.step', async function* (_, e) {
    if (e.agentId === undefined) {
      w.requests.push(`${full(e.model).split('-')[1]} ${e.effort}`)
      w.messages.push({ role: 'user', text: 'x', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] })
      w.isWarm ??= true
      w.tokens ??= 20_000
    } else w.helperRequests.push(`${e.model} ${e.effort}`)
    return {
      turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn',
      usage: { model: full(e.model), input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4, ephemeral_1h_input_tokens: 4, ephemeral_5m_input_tokens: 0 },
    } as never
  })
  on('agent.spawn', (_, e) => { w.helpers.push(String(e.model)); return { model: e.model ?? e.parentModel } as never })
  on('command.run', async (_, e) => {
    w.commands.push(`/${e.command} ${e.args}`.trim())
    if (e.command === 'model') await switchModel(e.args, 'command')
    if (e.command === 'compact') w.tokens = undefined
    if (e.command === 'effort') {
      w.typed = e.args === 'auto' ? undefined : e.args
      return { text: `Set effort level to ${e.args} (this session only)` }
    }
    return { text: '' }
  })
  on('classic.PostModelSwitch', () => ({}) as never)
  on('classic.SessionStart', () => ({}) as never)
  on('classic.ConfigChange', () => ({}) as never)

  async function switchModel(to: string, source: 'command' | 'picker' | 'sdk' | 'auto' | 'resume') {
    const from = w.model
    w.model = full(to)
    await $.classic.PostModelSwitch({ from_model: from, to_model: w.model, requested_model: to, source, context_tokens: 0, prompt_cache_warm: true, cache_ttl: '1h' } as never)
  }

  const type = (command: string, args: string) => $.command.run({ command, args, origin: { kind: 'composer' } } as never)
  let turn = 0
  const steps = async (turnId: string, from: number, count: number, more: Rated = {}) => {
    for (let index = from; index < from + count; index++) {
      const stream = $.turn.step({ turnId, index, model: w.model, effort: effort(), messageCount: 1, ...more } as never)
      while (!(await stream.next()).done) { /* read to its end */ }
    }
  }
  const begin = async (text: string, more: Rated = {}) => {
    await $.prompt.submit({ text, wait: false, origin: { kind: 'sdk' }, ...more } as never)
    const turnId = `turn-${++turn}`
    await $.turn.start({ text, turnId })
    return turnId
  }
  const end = async (turnId: string) => {
    await $.turn.complete({ turnId, reason: 'answer', answer: 'Done.', durationMs: 0, isAborted: false } as never)
    await clock.settle()
  }
  const line = async () => {
    const ui = await $.ui.mount({ plugin: 'attila-gearshift', component: 'AbovePrompt', surface: 'vscode', props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 6 } } as never)
    const text = (await ui.find({ type: 'Text' }))?.text ?? ''
    const buttons: string[] = []
    for (const key of ['auto', 'stronger', 'fable', 'off']) if (await ui.find({ key })) buttons.push(key)
    await ui.unmount()
    return `${text} [${buttons.join(' ')}]`
  }
  const press = async (key: string) => {
    const ui = await $.ui.mount({ plugin: 'attila-gearshift', component: 'AbovePrompt', surface: 'vscode', props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 6 } } as never)
    await ui.press({ key })
    await clock.settle()
    await ui.unmount()
  }
  return {
    w, clock, begin, end, steps, line, press, switchModel,
    open: () => $.session.start({ cwd: '/work', surface: null, isInteractive: false }),
    /** One prompt and its whole turn. Resolves to what the requests ran on. */
    async send(text: string, more: Rated = {}, count = 1) {
      const before = w.requests.length
      const id = await begin(text, more)
      await steps(id, 0, count)
      await end(id)
      return w.requests.slice(before)
    },
    type,
    router: (args: string) => type('gearshift', args),
  }
}

function fresh() {
  return {
    model: 'claude-opus-5-6', typed: undefined as string | undefined, isBroken: false, isScripted: false, messages: [] as unknown[], tokens: undefined as number | undefined, isWarm: undefined as boolean | undefined,
    flags: {} as Rated, args: '/bin/claude --output-format stream-json', policy: '', answer: undefined as string | undefined, isDropped: false,
    rate: [rated(2)] as (Rated | string)[],
    ratings: [] as string[], requests: [] as string[], helperRequests: [] as string[], helpers: [] as string[], commands: [] as string[], log: [] as string[],
    toasts: [] as string[], questions: [] as string[], entered: [] as string[],
  }
}
/** A long conversation that is still warm. */
const LONG = { messages: [{ role: 'user', text: 'Build the import', toolUses: [] }, { role: 'assistant', text: 'The import works.', toolUses: [] }] as unknown[], tokens: 300_000, isWarm: true }

describe('a prompt', () => {
  test('runs on the setup its rating asks for, every step of it', async ($, on) => {
    const c = conversation($, on)
    expect(await c.send('Write docstrings', {}, 3)).toEqual(['sonnet medium', 'sonnet medium', 'sonnet medium'])
    expect(c.w.commands).toEqual(['/model sonnet'])
    expect(await c.line()).toBe('Auto: Sonnet, medium. Routine documentation. [stronger fable off]')
  })
  test('in a scripted run gets its setup too, but no command that would replace the answer', async ($, on) => {
    const c = conversation($, on, { isScripted: true, rate: [rated(2), rated(3)] })
    expect([await c.send('a'), await c.send('b')]).toEqual([['sonnet medium'], ['opus medium']])
    expect(c.w.commands).toEqual([])
  })
  test('changes only the effort in a long conversation, and runs no command', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [rated(2, { newTask: false }), rated(4), rated(1, { needsHistory: true })] })
    expect([await c.send('a'), await c.send('b'), await c.send('c')]).toEqual([['opus low'], ['opus high'], ['opus low']])
    expect(c.w.commands).toEqual([])
  })
  test('goes to the rater with a little context, never with what the editor adds', async ($, on) => {
    const c = conversation($, on, LONG)
    await c.send('<ide_opened_file>private.env</ide_opened_file>Now the export')
    expect(c.w.ratings[0]).toContain('Now the export')
    expect(c.w.ratings[0]).toContain('The import works.')
    expect(c.w.ratings[0]).not.toContain('private.env')
  })
  test('that only says go on keeps the setup without a rating', async ($, on) => {
    const c = conversation($, on, { rate: [rated(3), rated(1)] })
    await c.send('Build it')
    expect(await c.send('go ahead')).toEqual(['opus medium'])
    expect(c.w.ratings).toHaveLength(1)
  })
  test('that is a command or a skill is left alone', async ($, on) => {
    const c = conversation($, on, { rate: [rated(1)] })
    expect(await c.send('/review', { command: { name: 'review', args: '' } })).toEqual(['opus high'])
    expect(c.w.ratings).toHaveLength(0)
    expect(c.w.commands).toEqual([])
  })
  test('that nobody typed is left alone and runs on the setup in use', async ($, on) => {
    const c = conversation($, on)
    await c.send('Write docstrings')
    expect(await c.send('a background task finished', { origin: { kind: 'task-notification' }, isMeta: true })).toEqual(['sonnet medium'])
    expect(c.w.ratings).toHaveLength(1)
  })
  test('with ultrathink keeps the effort Claude Code gives it', async ($, on) => {
    const c = conversation($, on, { ...LONG, typed: 'xhigh', rate: [rated(1)] })
    expect(await c.send('ultrathink: where is it?')).toEqual(['opus xhigh'])
    expect(await c.line()).toContain('[stronger fable off]')
  })
})

describe('a rating that fails', () => {
  for (const how of ['throws', 'times out', 'not json']) {
    test(`(${how}) means Opus, high in a new conversation, and no change in a running one`, async ($, on) => {
      const c = conversation($, on, { rate: [how, rated(2), how] })
      expect(await c.send('a')).toEqual(['opus high'])
      expect(await c.line()).toBe('Auto: Opus, high. No rating this time. [stronger fable off]')
      expect(await c.send('b')).toEqual(['sonnet medium'])
      expect(await c.send('c')).toEqual(['sonnet medium'])
    })
  }
  test('never stops the prompt, even when the router itself breaks', async ($, on) => {
    const c = conversation($, on, { isBroken: true })
    expect(await c.send('Do it')).toEqual(['opus high'])
    expect(c.w.entered).toEqual(['Do it'])
  })
})

describe('your own picks stay', () => {
  test('an effort picked in the panel', async ($, on) => {
    const c = conversation($, on, { flags: { effortLevel: 'max' }, rate: [rated(2), rated(4)] })
    expect([await c.send('a'), await c.send('b')]).toEqual([['sonnet max'], ['opus max']])
    expect(await c.line()).toBe('Auto: Opus, max. Routine documentation. Effort: your pick. Auto would use high. [auto fable off]')
  })
  test('a model picked in the panel, also in the middle of a conversation', async ($, on) => {
    const c = conversation($, on, { rate: [rated(3), rated(1), rated(5)] })
    await c.send('a')
    await c.switchModel('sonnet', 'sdk')
    expect([await c.send('b'), await c.send('c')]).toEqual([['sonnet medium'], ['sonnet xhigh']])
    expect(await c.line()).toContain('Model: your pick. Auto would use Opus, extra high. [auto fable off]')
  })
  test('Fable, picked by hand: low to high effort', async ($, on) => {
    const c = conversation($, on, { rate: [1, 2, 3, 4, 5].map(d => rated(d)) })
    await c.switchModel('fable', 'picker')
    const ran: string[] = []
    for (const text of ['a', 'b', 'c', 'd', 'e']) ran.push(...(await c.send(text)))
    expect(ran).toEqual(['fable low', 'fable low', 'fable medium', 'fable high', 'fable high'])
  })
  test('Fable at max, both picked by hand', async ($, on) => {
    const c = conversation($, on, { flags: { effortLevel: 'max' }, rate: [rated(1)] })
    await c.switchModel('fable', 'sdk')
    expect(await c.send('a')).toEqual(['fable max'])
    expect(await c.line()).toBe('Your pick: Fable, max. Routine documentation. Auto would use Haiku, medium. [auto off]')
  })
  test('--model and --effort at the start, even when they equal the defaults', async ($, on) => {
    const c = conversation($, on, { args: 'claude -p --model opus --effort high', rate: [rated(1), rated(5)] })
    expect([await c.send('a'), await c.send('b')]).toEqual([['opus high'], ['opus high']])
    expect(c.w.commands).toEqual([])
  })
  test('another start model than the default', async ($, on) => {
    const c = conversation($, on, { model: 'claude-sonnet-5-6', rate: [rated(5)] })
    expect(await c.send('a')).toEqual(['sonnet xhigh'])
  })
  test('an older conversation that already ran on Fable', async ($, on) => {
    const c = conversation($, on, { ...LONG, isWarm: false, model: 'claude-fable-5-2', rate: [rated(2)] })
    expect(await c.send('a')).toEqual(['fable low'])
    expect(await c.line()).toContain('Model: your pick.')
  })
  test('max: noticed, replaced by a later pick, noticed again', async ($, on) => {
    const c = conversation($, on, { rate: [rated(3)] })
    expect(await c.send('a')).toEqual(['opus medium'])
    c.w.flags = { effortLevel: 'low' }
    expect(await c.send('b')).toEqual(['opus low'])
    c.w.flags = { effortLevel: 'max' }
    expect(await c.send('c', {}, 2)).toEqual(['opus max', 'opus max'])
    expect(JSON.parse(c.w.log.at(-1)!)).toMatchObject({ effort: 'max', effortBy: 'picker' })
    c.w.flags = { effortLevel: 'low' }
    expect(await c.send('d')).toEqual(['opus low'])
    expect(await c.line()).toContain('Opus, low.')
  })
  test('max: Auto lets go of it, until it is picked anew', async ($, on) => {
    const c = conversation($, on, { flags: { effortLevel: 'max' }, rate: [rated(3)] })
    expect(await c.send('a')).toEqual(['opus max'])
    await c.press('auto')
    expect([await c.send('b'), await c.send('c')]).toEqual([['opus medium'], ['opus medium']])
    c.w.flags = {}
    expect(await c.send('d')).toEqual(['opus medium'])
    c.w.flags = { effortLevel: 'max' }
    expect(await c.send('e')).toEqual(['opus max'])
  })
  test('max: an effort named in the prompt goes first', async ($, on) => {
    const c = conversation($, on, { flags: { effortLevel: 'max' }, rate: [rated(3, { namedEffort: 'low' })] })
    expect(await c.send('Use low effort here')).toEqual(['opus low'])
  })
  test('come with advice: what Auto would use, and what pressing it then does', async ($, on) => {
    const c = conversation($, on, { flags: { effortLevel: 'max' }, rate: [rated(2)] })
    await c.switchModel('fable', 'sdk')
    expect(await c.send('a')).toEqual(['fable max'])
    expect(await c.line()).toContain('Your pick: Fable, max. Routine documentation. Auto would use Sonnet, medium.')
    expect((await c.router('')).text).toContain('Auto would use Sonnet, medium.')
    await c.press('auto')
    expect(await c.send('b')).toEqual(['sonnet medium'])
    expect(await c.line()).toBe('Auto: Sonnet, medium. Routine documentation. [stronger fable off]')
  })
  test('advice says when a change costs extra', async ($, on) => {
    const c = conversation($, on, { ...LONG, model: 'claude-fable-5-2', rate: [rated(2)] })
    await c.send('a')
    expect(await c.line()).toContain('Auto would use Opus, low. Changing the model now costs extra, because this conversation is long.')
  })
  test('advice agrees when the pick is what Auto would use', async ($, on) => {
    const c = conversation($, on, { flags: { effortLevel: 'high' }, rate: [rated(4)] })
    await c.send('a')
    expect(await c.line()).toContain('Effort: your pick. Auto would pick the same.')
  })
  test('no advice without a rating', async ($, on) => {
    const c = conversation($, on, { flags: { effortLevel: 'max' }, rate: [rated(2), 'throws'] })
    await c.send('a')
    await c.send('b')
    expect(await c.line()).not.toContain('Auto would')
    expect((await c.router('')).text).not.toContain('Auto would')
  })
  test('/effort typed in the conversation, until /effort auto', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [rated(1)] })
    await c.type('effort', 'max')
    expect(await c.send('a')).toEqual(['opus max'])
    expect(await c.line()).toContain('Effort: your pick.')
    await c.type('effort', 'auto')
    expect(await c.send('b')).toEqual(['opus low'])
  })
  test('an effort picked in the panel shows in the line before the next prompt', async ($, on) => {
    const c = conversation($, on, { rate: [rated(3)] })
    await c.send('a')
    c.w.flags = { effortLevel: 'xhigh' }
    await $.classic.ConfigChange({ source: 'user_settings' } as never)
    expect(await c.line()).toContain('Auto: Opus, extra high. Routine documentation. Effort: your pick. Auto would use medium.')
  })
  test('a model named in the prompt, for that task only', async ($, on) => {
    const c = conversation($, on, { rate: [rated(2, { namedModel: 'fable', namedEffort: 'high' }), rated(1, { newTask: false }), rated(3)] })
    expect(await c.send('Use Fable at high effort for the poster')).toEqual(['fable high'])
    expect(await c.send('Make the title bigger')).toEqual(['fable high'])
    expect(await c.send('New: build the import')).toEqual(['opus medium'])
  })
  test('what Claude Code switched to by itself', async ($, on) => {
    const c = conversation($, on, { rate: [rated(3), rated(5)] })
    await c.send('a')
    await c.switchModel('sonnet', 'auto')
    expect(await c.send('b')).toEqual(['sonnet xhigh'])
    expect(await c.line()).toContain('Model: set by Claude Code. [auto fable off]')
  })
  test('a fallback or a skill’s own setting in the middle of a turn', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [rated(3)] })
    const id = await c.begin('a')
    await c.steps(id, 0, 1)
    await c.steps(id, 1, 1, { model: 'claude-sonnet-5-6', effort: 'low' })
    await c.steps(id, 2, 1)
    await c.end(id)
    expect(c.w.requests).toEqual(['opus medium', 'sonnet low', 'opus medium'])
  })
})

describe('Auto, Stronger, Fable and Off', () => {
  test('Auto lets go of the picks, and leaves Fable', async ($, on) => {
    const c = conversation($, on, { ...LONG, flags: { effortLevel: 'max' }, model: 'claude-fable-5-2', rate: [rated(2), rated(3)] })
    expect(await c.send('a')).toEqual(['fable max'])
    await c.press('auto')
    expect(await c.line()).toBe('Auto: picks the model and effort when you send a prompt. [off]')
    expect(await c.send('b')).toEqual(['opus medium'])
    expect(c.w.commands).toEqual(['/model opus'])
    expect(await c.line()).toBe('Auto: Opus, medium. Routine documentation. [stronger fable off]')
  })
  test('Stronger raises the task by one grade until the next task', async ($, on) => {
    const c = conversation($, on, { rate: [rated(2), rated(2, { newTask: false }), rated(2)] })
    await c.send('a')
    await c.press('stronger')
    expect(await c.line()).toContain('Auto: Opus, medium.')
    expect(await c.send('Try that again')).toEqual(['opus medium'])
    expect(await c.send('Something else')).toEqual(['sonnet medium'])
  })
  test('Stronger stops at the top and points to Fable', async ($, on) => {
    const c = conversation($, on, { rate: [rated(5)] })
    await c.send('a')
    expect(await c.line()).toBe('Auto: Opus, extra high. Routine documentation. Fable may do better here. [stronger fable off]')
    await c.press('stronger')
    expect(c.w.toasts.at(-1)).toContain('Already at the strongest')
  })
  test('Fable switches this conversation to Fable', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [rated(5)] })
    await c.send('a')
    await c.press('fable')
    expect(c.w.commands).toEqual(['/model fable'])
    expect(c.w.toasts.at(-1)).toBe('Fable from your next prompt. That stores 300,000 tokens of conversation again.')
    expect(await c.send('b')).toEqual(['fable high'])
    expect(await c.line()).toBe('Auto: Fable, high. Routine documentation. Model: your pick. Auto would use Opus, extra high, but Fable may do better here. [auto off]')
  })
  test('Fable pressed during a turn waits for the turn to end', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [rated(4)] })
    const id = await c.begin('a')
    await c.steps(id, 0, 1)
    await c.press('fable')
    expect(c.w.commands).toEqual([])
    await c.steps(id, 1, 1)
    await c.end(id)
    expect(c.w.requests).toEqual(['opus high', 'opus high'])
    expect(c.w.commands).toEqual(['/model fable'])
  })
  test('Off gives the conversation back as the picker has it', async ($, on) => {
    const c = conversation($, on, { rate: [rated(2)] })
    await c.send('a')
    expect(c.w.model).toBe('claude-sonnet-5-6')
    await c.press('off')
    expect(c.w.model).toBe('claude-opus-5-6')
    expect(await c.send('b')).toEqual(['opus high'])
    expect(c.w.ratings).toHaveLength(1)
    expect(await c.line()).toBe('Router off here. Your picker settings apply. [auto]')
  })
  test('/gearshift show only says what it would use', async ($, on) => {
    const c = conversation($, on, { rate: [rated(2)] })
    await c.router('show')
    expect(await c.send('a')).toEqual(['opus high'])
    expect(c.w.commands).toEqual([])
    expect(await c.line()).toBe('Would use: Sonnet, medium. Routine documentation. [auto off]')
  })
  test('/gearshift explains, reports, and policy.json can switch it off everywhere', async ($, on) => {
    const c = conversation($, on, { rate: [rated(2)] })
    await c.send('a')
    expect((await c.router('')).text).toContain('In use: Sonnet, medium (grade 2 of 5).')
    expect((await c.router('report 30')).text).toBe('report 30')
    c.w.policy = '{"mode":"off"}'
    expect(await c.send('b')).toEqual(['sonnet medium'])
    expect(c.w.ratings).toHaveLength(1)
  })
})

describe('a new task in a long conversation', () => {
  const separate = rated(2, { newTask: true, needsHistory: false })
  test('asks once; compacting comes first and the task starts by itself', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [separate], answer: 'Compact first' })
    const id = await c.begin('A new task')
    expect(await c.line()).toBe('Auto: compacting first, then your task starts. []')
    await c.steps(id, 0, 1)
    expect(c.w.requests).toEqual([])
    await c.end(id)
    expect(c.w.questions).toHaveLength(1)
    expect(c.w.questions[0]).toContain('300,000 tokens')
    expect(c.w.commands[0]).toStartWith('/compact')
    expect(c.w.entered).toEqual(['A new task', 'A new task'])
    await $.turn.start({ text: 'A new task', turnId: 'again' })
    await c.steps('again', 0, 1)
    await c.end('again')
    expect(c.w.requests).toEqual(['sonnet medium'])
  })
  test('keeping everything goes straight on, and is not asked again soon', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [separate], answer: 'Keep everything' })
    expect(await c.send('A new task')).toEqual(['opus low'])
    c.w.tokens = 420_000
    await c.send('Another one')
    expect(c.w.questions).toHaveLength(1)
    c.w.tokens = 460_000
    await c.send('And another one')
    expect(c.w.questions).toHaveLength(2)
  })
  test('nobody there to answer means no compaction', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [separate] })
    expect(await c.send('A new task')).toEqual(['opus low'])
  })
  test('is not asked when files are attached, or while a turn runs', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [separate, rated(3, { newTask: false }), separate], answer: 'Compact first' })
    await c.send('With a picture', { attachments: [{ kind: 'image' }] })
    const id = await c.begin('Carry on with the import')
    await $.prompt.submit({ text: 'And then a new task', wait: false, origin: { kind: 'sdk' }, turnId: id } as never)
    await c.steps(id, 0, 1)
    await c.end(id)
    expect(c.w.ratings).toHaveLength(3)
    expect(c.w.questions).toEqual([])
  })
})

describe('a prompt sent while a turn runs', () => {
  test('raises that turn when it is harder, and never lowers it', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [rated(3), rated(1), rated(4)] })
    const id = await c.begin('a')
    await c.steps(id, 0, 1)
    await $.prompt.submit({ text: 'Where is the file?', wait: false, origin: { kind: 'sdk' }, turnId: id } as never)
    await c.steps(id, 1, 1)
    await $.prompt.submit({ text: 'It crashes. Find out why.', wait: false, origin: { kind: 'sdk' }, turnId: id } as never)
    await c.steps(id, 2, 1)
    await c.end(id)
    expect(c.w.requests).toEqual(['opus medium', 'opus medium', 'opus high'])
  })
})

describe('around the turn', () => {
  test('a helper starts on the model the router picked; one with its own model keeps it', async ($, on) => {
    const c = conversation($, on)
    const id = await c.begin('a')
    const spawn = (more: Rated) => $.agent.spawn({ tool_use_id: 't', prompt: 'p', description: 'd', subagentType: 'Explore', provider: { plugin: 'engine', tier: 'core' }, parentModel: c.w.model, background: false, fork: false, ...more } as never)
    await spawn({})
    await spawn({ model: 'haiku' })
    await spawn({ subagentType: 'my-reviewer', provider: { plugin: 'mine', tier: 'user' } })
    expect(c.w.helpers).toEqual(['sonnet', 'haiku', 'undefined'])
    await c.steps(id, 0, 1, { agentId: 'a1', model: 'claude-haiku-5-5', effort: 'low' })
    expect(c.w.helperRequests).toEqual(['claude-haiku-5-5 low'])
  })
  test('one log line per turn, without a word of the prompt', async ($, on) => {
    const c = conversation($, on)
    await c.send(SECRET, {}, 2)
    expect(c.w.log).toHaveLength(1)
    expect(c.w.log[0]).not.toContain(SECRET)
    expect(c.w.log[0]).not.toContain('Routine documentation')
    expect(JSON.parse(c.w.log[0]!)).toMatchObject({
      at: '2026-12-25T00:00:00.000Z', session: 'session-1', mode: 'auto', outcome: 'answer', grade: 2, model: 'sonnet', effort: 'medium',
      answeredBy: { 'claude-sonnet-5-6': 2 }, modelBy: 'router', effortBy: 'router', calls: 2, tokens: { input: 2, output: 4, read: 6, write5m: 0, write1h: 8 }, rater: { model: 'opus', input: 9, output: 8 },
    })
  })
  test('a prompt that another plugin stops leaves nothing behind', async ($, on) => {
    const c = conversation($, on, { ...LONG, rate: [rated(2, { needsHistory: false }), rated(4)], answer: 'Compact first', isDropped: true })
    await $.prompt.submit({ text: 'stopped', wait: false, origin: { kind: 'sdk' } } as never)
    c.w.isDropped = false
    expect(await c.send('a background task finished', { origin: { kind: 'task-notification' }, isMeta: true })).toHaveLength(1)
    expect(c.w.commands.filter(x => x.startsWith('/compact'))).toEqual([])
  })
  test('the line leaves the row to a survey, and draws in the terminal and the desktop app too', async ($, on) => {
    conversation($, on)
    on('ui.render', ($, e) => { const { Text } = $.ui.resolve(e); return Text({ children: 'engine' }) as never })
    const at = (surface: 'terminal' | 'desktop' | 'vscode', hasSurvey: boolean) => $.ui.mount({ plugin: 'attila-gearshift', component: 'AbovePrompt', surface, props: { hasSurvey, isCollapsed: false, isWorking: false, maxRows: 6 } } as never)
    for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
      expect((await (await at(surface, false)).find({ type: 'Text' }))?.text).toContain('Auto: picks the model')
    }
    expect((await (await at('vscode', true)).find({ type: 'Text' }))?.text).toBe('engine')
  })
})
