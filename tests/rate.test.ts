import { describe, expect, test } from 'claude-code/testing'

import { isGoOn, parseRating, raterPrompt } from '../hooks/rate'

const NONE = { earlier: [], lastReply: '', attachments: 0 }
const answer = (more: object = {}) => JSON.stringify({
  reason: 'Routine documentation.', kind: 'documentation', newTask: true, needsHistory: false, lastAttemptFailed: false,
  clarity: 4, stakes: 2, difficulty: 2, confidence: 4, namedModel: 'none', namedEffort: 'none', ...more,
})

describe('follow-ups', () => {
  test('pure go-aheads are not rated again', () => {
    for (const text of ['go ahead', 'Yes, continue.', 'pls continue', 'ok', 'Yes please, go on!', 'perfect, thanks']) expect(isGoOn(text)).toBe(true)
  })
  test('anything that asks for something is', () => {
    for (const text of ['fix it', 'go ahead and deploy', 'Merge #24', 'ok?', 'do the same for logo.png', 'continue with step 3', '', 'no, that is wrong']) expect(isGoOn(text)).toBe(false)
  })
})

describe('the question', () => {
  test('leaves out what the editor adds', () => {
    const text = raterPrompt('<ide_opened_file>secret.env is open</ide_opened_file>\nFix the title', NONE)
    expect(text).toContain('Fix the title')
    expect(text).not.toContain('secret.env')
  })
  test('shortens a very long prompt and keeps both ends', () => {
    const text = raterPrompt(`START ${'x'.repeat(50_000)} END`, NONE)
    expect(text.length).toBeLessThan(9_000)
    expect(text).toContain('START')
    expect(text).toContain('END')
  })
  test('carries a little of the conversation, and attachments', () => {
    const text = raterPrompt('now the footer', { earlier: ['build the header'], lastReply: 'The header is done.', attachments: 2 })
    expect(text).toContain('build the header')
    expect(text).toContain('The header is done.')
    expect(text).toContain('attachments="2"')
  })
})

describe('the answer', () => {
  test('is read as given', () => {
    expect(parseRating(answer(), 'Write docstrings')).toEqual({
      reason: 'Routine documentation', kind: 'documentation', newTask: true, needsHistory: false, lastAttemptFailed: false,
      clarity: 4, stakes: 2, difficulty: 2, confidence: 4, namedModel: 'none', namedEffort: 'none',
    })
  })
  test('is refused when it can’t be trusted', () => {
    for (const text of ['', 'no json', 'null', '{}', answer({ difficulty: 9 }), answer({ difficulty: '3' })]) expect(parseRating(text, 'x')).toBeUndefined()
  })
  test('counts a named model only when the prompt really names it', () => {
    expect(parseRating(answer({ namedModel: 'fable', namedEffort: 'high' }), 'Use Fable at high for this')).toMatchObject({ namedModel: 'fable', namedEffort: 'high' })
    expect(parseRating(answer({ namedModel: 'fable', namedEffort: 'max' }), 'Redesign the logo')).toMatchObject({ namedModel: 'none', namedEffort: 'none' })
    expect(parseRating(answer({ namedEffort: 'xhigh' }), 'run it at extra high effort')).toMatchObject({ namedEffort: 'xhigh' })
  })
  test('doubt about a missing field stays doubt', () => {
    const { confidence: _, needsHistory: __, ...rest } = JSON.parse(answer())
    expect(parseRating(JSON.stringify(rest), 'x')).toMatchObject({ confidence: 2, needsHistory: true })
  })
})
