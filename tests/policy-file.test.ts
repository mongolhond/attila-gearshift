import { expect, test } from 'claude-code/testing'

import { DEFAULT_POLICY, parsePolicy } from '../hooks/policy'

// The example in the README. It spells out the defaults.
const EXAMPLE = `{
  "mode": "auto",
  "grades": {
    "1": { "model": "haiku", "effort": "medium", "inPlace": "low" },
    "2": { "model": "sonnet", "effort": "medium", "inPlace": "low" },
    "3": { "model": "opus", "effort": "medium", "inPlace": "medium" },
    "4": { "model": "opus", "effort": "high", "inPlace": "high" },
    "5": { "model": "opus", "effort": "xhigh", "inPlace": "xhigh" }
  },
  "fableMaxEffort": "high",
  "offerFableFor": ["visual design"],
  "cheapBelowTokens": 80000,
  "askToCompactAboveTokens": 150000,
  "rater": { "model": "opus", "effort": "low", "timeoutMs": 4000 },
  "fallback": { "model": "opus", "effort": "high" }
}`

test('the policy.json in the README says exactly what the defaults say', () => {
  expect(parsePolicy(EXAMPLE)).toEqual(DEFAULT_POLICY)
})
