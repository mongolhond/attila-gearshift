# attila-gearshift

**The right gear for every prompt.** A Claude Code mod that picks the model and the effort level for each prompt, and shows its choice in one line above the prompt box:

> **Auto: Sonnet, medium.** Routine documentation. `Stronger` `Fable` `Off`

It is easy to leave a coding assistant on its strongest setting all day. A lookup then costs as much per token as an architecture decision. attila-gearshift rates each prompt, applies fixed rules, and leaves the last word to the person.

It was built by a person without a technical background, working with Claude Code. See [How it was built](#how-it-was-built).

## Results

| What was checked | Result |
|---|---|
| Rating 125 real prompts, three times each | 99.7% got the intended grade or one higher, none got a lower one, and 96% got the same grade all three times |
| Seven small coding tasks with automatic checks | All 14 routed runs passed, as did all 7 runs on Opus at high effort |
| Cost of lookups and routine tasks | 53% to 89% less than Opus at high effort |
| Cost of larger tasks | No saving shown: 17% more in a sample of three tasks |
| Replay of 30 recorded days of real use | An estimated 30% lower token cost, within a range of 19% to 39% |

How to read these figures:

- The intended grades were set by Opus at high effort, and the rater is Opus at low effort. That can flatter the agreement.
- The rater's instructions were adjusted on 58 of the 125 prompts. On the other 67, every rating got the intended grade or one higher.
- The replay is an estimate. The low end counts only cheaper models. The high end also assumes that real work shrinks at lower effort as much as it did in two test tasks.
- Costs are list prices in December 2026.

## How it works

```mermaid
flowchart LR
  A[Prompt] --> B[Rating<br/>Opus, low effort<br/>1 to 2 seconds]
  B --> C[Fixed rules]
  C --> D[Model and effort]
  P[Your own pick] --> C
  D --> E[Claude Code<br/>does the work]
  D --> F[Line above<br/>the prompt box]
```

The model only judges the prompt: difficulty, stakes, clarity, and whether it starts a new task. Plain code decides, so the same rating in the same situation always gives the same setup.

| Grade | Typical work | When the model can change | Otherwise, effort only |
|---|---|---|---|
| 1 | Lookups | Haiku, medium | low |
| 2 | Questions, routine work | Sonnet, medium | low |
| 3 | Everyday work in several steps | Opus, medium | medium |
| 4 | Bugs, architecture, risky work | Opus, high | high |
| 5 | The hardest work | Opus, extra high | extra high |

The rules that matter most:

- **Effort before model.** Changing the effort keeps the stored conversation. Changing the model means storing all of it again, so that happens only when it is cheap or when the work needs a stronger model.
- **Doubt goes up.** An uncertain rating, high stakes or a failed attempt adds a grade.
- **The person decides.** A model or effort picked by hand always stays. The line then says what the router would have used.
- **It never blocks.** If the rating fails or takes over four seconds, the prompt simply runs.
- **Private by design.** The log holds grades and token counts, never prompt text. Prompts go only to Claude, the service they were meant for.

## Install

It needs Claude Code 2.1.299 or later. The report also needs Python 3. It was tested on macOS only, in VS Code and in the terminal.

In Claude Code, type:

```
/plugin install attila-gearshift --marketplace mongolhond/attila-gearshift
```

To try it without installing:

```sh
git clone https://github.com/mongolhond/attila-gearshift.git
cd attila-gearshift
claude --plugin-dir .
```

## Use

| You want | Do this |
|---|---|
| Normal work | Nothing |
| More power for the current task | Press `Stronger` |
| Your own model or effort | Pick it as usual. Press `Auto` to hand the choice back |
| No router in this conversation | Press `Off` |
| What was picked, and what it cost | `/gearshift report` |

Grades and limits can be changed in `~/.claude/attila-gearshift/policy.json`. Without that file, these defaults apply:

```json
{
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
}
```

`inPlace` is the effort used when the model stays as it is. Add `"reportSkips": ["folder-name"]` to leave folders out of the report.

## Code and tests

| Path | What it holds |
|---|---|
| `hooks/decide.ts` | The rules, without side effects |
| `hooks/rate.ts` | What the rater is asked, and how its answer is read |
| `hooks/policy.ts` | The defaults, and how `policy.json` overrides them |
| `hooks/register.tsx` | The connection to Claude Code: events, the line, `/gearshift` |
| `tests/` | 79 tests |
| `eval/` | 20 invented prompts with the grades they should get |
| `scripts/report.py` | The usage report |

```sh
claude plugin validate .
claude plugin test .
```

To check the rating itself, which uses less than a dollar at list prices:

```sh
claude -p "/gearshift eval $PWD/eval/cases.json /tmp/ratings.json opus low 3" --plugin-dir .
python3 eval/compare.py /tmp/ratings.json --show
```

On these 20 prompts, 85% got exactly the expected grade, the rest got one grade more, and none got less. The rater's instructions name most of these kinds of task as examples, so this shows that it follows its instructions, not how well it judges unfamiliar work.

As a separate check, Attila graded the same 20 prompts without seeing the expected grades: 12 matched the router's grade, and 18 were at most one grade apart.

## Limits

- A rating can be wrong. Mistakes lean towards the stronger setup.
- Each rating costs about one cent at list prices and adds one to two seconds.
- Long conversations stay expensive. The router can only offer to compact them.
- An update to Claude Code can break a mod. Claude Code then runs with your saved settings.

## How it was built

Attila, who has no technical background, set the goal, chose how much the router may decide on its own, and shaped it through several rounds of review: from advice only, to automatic choice, to automatic choice that still advises when you pick by hand. Claude Code researched, wrote the code and ran the measurements.

## Inspired by

No code was taken from these projects. Their published ideas helped shape the rules:

- [OpenRouter Auto](https://openrouter.ai/docs/guides/routing/routers/auto-router) and [Auto Code](https://openrouter.ai/docs/guides/routing/routers/auto-code): change effort before model
- [Cloudflare's auto router](https://blog.cloudflare.com/auto-router/): rate stakes and ambiguity, and weigh what a switch costs in a long conversation
- [Azure model router](https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-router): stay on a model while its stored conversation can be reused
- [Maxim](https://www.getmaxim.ai/resources/llm-router): judge the work, not the length of the prompt

This is an independent project. It is not affiliated with Anthropic or any of the companies above.

## License

[MIT](LICENSE)
