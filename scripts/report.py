#!/usr/bin/env python3
"""What Claude Code used, and what the router picked.

  python3 report.py              the last 14 days, next to the four weeks before the router
  python3 report.py --days 30
  python3 report.py --from 2027-01-01 --to 2027-01-15

Reads two things on this computer and sends nothing anywhere:
  ~/.claude/projects/**/*.jsonl                  Claude Code's own transcripts: model, effort and tokens of every call
  ~/.claude/attila-gearshift/decisions.jsonl     the router's log: one line per turn, without prompt text

"Before" is the four weeks up to the first line in that log. Claude Code deletes
transcripts after 30 days unless told otherwise, so the first report keeps those
figures in before.json. Dollar figures are list prices. A subscription isn't
billed that way, but the proportions hold.

Folders named under "reportSkips" in policy.json are never counted.
"""
import argparse
import collections
import datetime as dt
import glob
import json
import os

HOME = os.path.expanduser("~")
DATA = os.environ.get("GEARSHIFT_HOME") or os.path.join(HOME, ".claude", "attila-gearshift")
SKIP = []  # filled from policy.json
# $ per million tokens: input, output, cache read, cache write 5 min, cache write 1 hour
PRICES = {
    "fable": (8, 40, 0.20, 10, 16),
    "opus": (4, 20, 0.20, 5, 8),
    "sonnet": (2, 10, 0.10, 2.5, 4),
    "haiku": (0.10, 0.50, 0.01, 0.125, 0.20),
}
FAMILIES = ("fable", "opus", "sonnet", "haiku")
LEVELS = ("low", "medium", "high", "xhigh", "max")


def family(model):
    return next((f for f in FAMILIES if f in (model or "")), None)


def cost(model, inp, out, read, write5, write1h):
    p = PRICES[family(model)]
    return (inp * p[0] + out * p[1] + read * p[2] + write5 * p[3] + write1h * p[4]) / 1e6


def is_typed(row):
    """A prompt that a person typed: no tool result, command, notification or summary."""
    if row.get("isMeta") or row.get("isSidechain") or row.get("isCompactSummary"):
        return False
    content = (row.get("message") or {}).get("content")
    if isinstance(content, list):
        if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
            return False
        content = "\n".join(b.get("text", "") for b in content if isinstance(b, dict))
    text = (content or "").strip()
    skip = ("<command-", "<local-command", "<task-notification", "<bash-", "[Request interrupted", "This session is being continued", "Caveat:")
    return bool(text) and not text.startswith(skip)


def read_calls(start, end):
    """Every model call in the period, in order per transcript, and the number of typed prompts."""
    calls, typed = [], 0
    for path in glob.glob(HOME + "/.claude/projects/**/*.jsonl", recursive=True):
        if any(word in path for word in SKIP) or os.path.getmtime(path) < start.timestamp():
            continue
        seen, compacted = {}, False
        with open(path, errors="ignore") as lines:
            for line in lines:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if any(word in (row.get("cwd") or "") for word in SKIP):
                    continue
                if row.get("isCompactSummary") or row.get("subtype") == "compact_boundary":
                    compacted = True
                when = row.get("timestamp")
                if not when:
                    continue
                at = dt.datetime.fromisoformat(when.replace("Z", "+00:00"))
                if not start <= at < end:
                    continue
                if row.get("type") == "user" and "/subagents/" not in path and is_typed(row):
                    typed += 1
                message = row.get("message") or {}
                usage = message.get("usage")
                if row.get("type") != "assistant" or not usage or family(message.get("model")) is None:
                    continue
                split = usage.get("cache_creation") or {}
                hour = split.get("ephemeral_1h_input_tokens") or 0
                five = split.get("ephemeral_5m_input_tokens")
                five = (usage.get("cache_creation_input_tokens") or 0) - hour if five is None else five
                tokens = (usage.get("input_tokens") or 0, usage.get("output_tokens") or 0, usage.get("cache_read_input_tokens") or 0, five, hour)
                known = seen.get(message.get("id"))
                seen[message.get("id")] = {
                    "path": path, "at": known["at"] if known else at, "model": message["model"],
                    "effort": row.get("perTurnEffort") or row.get("effort") or "not recorded",
                    "tokens": tokens, "usd": cost(message["model"], *tokens), "context": tokens[0] + tokens[2] + tokens[3] + tokens[4],
                    "sub": "/subagents/" in path or bool(row.get("isSidechain")), "compacted": known["compacted"] if known else compacted,
                }
                compacted = False
        calls.extend(seen.values())
    return calls, typed


def measure(start, end):
    calls, typed = read_calls(start, end)
    total = sum(c["usd"] for c in calls)
    share = lambda test: sum(c["usd"] for c in calls if test(c)) / total if total else 0
    # A call that had to store again what the call before it had stored already.
    causes, last = collections.defaultdict(lambda: [0, 0.0]), {}
    for c in sorted(calls, key=lambda c: c["at"]):
        if c["sub"]:
            continue
        before = last.get(c["path"])
        last[c["path"]] = c
        if before is None or before["context"] <= 20_000 or c["tokens"][2] >= 0.5 * before["context"]:
            continue
        p = PRICES[family(c["model"])]
        why = (
            "compaction" if c["compacted"] else "model change" if family(c["model"]) != family(before["model"])
            else "break of an hour or more" if (c["at"] - before["at"]).total_seconds() > 58 * 60 else "other"
        )
        causes[why][0] += 1
        causes[why][1] += (c["tokens"][3] * p[3] + c["tokens"][4] * p[4]) / 1e6
    return {
        "from": start.date().isoformat(), "to": end.date().isoformat(), "calls": len(calls), "usd": round(total, 2), "prompts": typed,
        "models": {f: round(share(lambda c: family(c["model"]) == f), 4) for f in FAMILIES},
        "efforts": {e: round(share(lambda c: c["effort"] == e), 4) for e in LEVELS + ("not recorded",)},
        "top_effort": round(share(lambda c: c["effort"] in ("xhigh", "max")), 4),
        "over_200k": round(share(lambda c: c["context"] > 200_000), 4),
        "stored_again": {k: [n, round(usd / total, 4) if total else 0] for k, (n, usd) in sorted(causes.items())},
    }


def read_log(start, end):
    path = os.path.join(DATA, "decisions.jsonl")
    rows = []
    if os.path.exists(path):
        with open(path, errors="ignore") as lines:
            for line in lines:
                try:
                    row = json.loads(line)
                    if start <= dt.datetime.fromisoformat(row["at"].replace("Z", "+00:00")) < end:
                        rows.append(row)
                except (ValueError, KeyError):
                    continue
    return rows


def show(now, then, log):
    pct = lambda x: f"{100 * x:.0f}%"
    each = lambda m: f"${m['usd'] / m['prompts']:.2f}" if m["prompts"] else "-"
    rows = [
        ("", f"{now['from']} to {now['to']}", f"{then['from']} to {then['to']}" if then else ""),
        ("Usage at list prices", f"${now['usd']:.0f}", f"${then['usd']:.0f}" if then else ""),
        ("Per prompt you typed", f"{each(now)} ({now['prompts']} prompts)", f"{each(then)} ({then['prompts']} prompts)" if then else ""),
        ("At max or extra high effort", pct(now["top_effort"]), pct(then["top_effort"]) if then else ""),
        *((f"On {f.capitalize()}", pct(now["models"][f]), pct(then["models"][f]) if then else "") for f in FAMILIES),
        ("In calls over 200,000 tokens", pct(now["over_200k"]), pct(then["over_200k"]) if then else ""),
    ]
    again = lambda m, k: "{} times, {}".format(m["stored_again"][k][0], pct(m["stored_again"][k][1])) if k in m["stored_again"] else "none"
    rows += [(f"Stored again: {k}", again(now, k), again(then, k) if then else "") for k in ("model change", "break of an hour or more", "compaction")]
    widths = [max(len(r[i]) for r in rows) for i in range(3)]
    print("\n".join("  ".join(cell.ljust(w) for cell, w in zip(row, widths)).rstrip() for row in rows))
    if not log:
        print("\nThe router has no log lines for this period.")
        return
    print(f"\nThe router's own log: {len(log)} turns.")
    routed = [r for r in log if r.get("mode") == "auto" and r.get("model")]
    picks = collections.Counter((r.get("grade"), family(r["model"]), r.get("effort")) for r in routed)
    for (grade, model, effort), n in sorted(picks.items(), key=lambda kv: (kv[0][0] or 0, -kv[1])):
        print(f"  grade {grade}: {(model or '?').capitalize()}, {effort}: {n}")
    raised = sum(1 for r in routed if r.get("boost"))
    yours = sum(1 for r in routed if r.get("modelBy") != "router" or r.get("effortBy") != "router")
    unrated = sum(1 for r in routed if r.get("ratingMs") and r.get("difficulty") is None)
    print(f"  Raised with Stronger: {raised}. With your own pick: {yours}. Without a rating: {unrated}.")
    waits = sorted(r["ratingMs"] for r in routed if r.get("ratingMs"))
    spent = sum(cost(r["rater"]["model"], r["rater"]["input"], r["rater"]["output"], 0, 0, 0) for r in log if r.get("rater") and family(r["rater"].get("model")))
    if waits:
        print(f"  Rating a prompt took {waits[len(waits) // 2] / 1000:.1f} s (median). All ratings together: ${spent:.2f}.")


def skips():
    try:
        with open(os.path.join(DATA, "policy.json")) as f:
            return [word for word in json.load(f).get("reportSkips", []) if isinstance(word, str) and word]
    except (OSError, ValueError, AttributeError, TypeError):
        return []


def before():
    """The four weeks before the router's first turn. Measured once, then kept."""
    path = os.path.join(DATA, "before.json")
    if os.path.exists(path):
        with open(path) as f:
            return json.load(f)
    log = read_log(dt.datetime.min.replace(tzinfo=dt.timezone.utc), dt.datetime.max.replace(tzinfo=dt.timezone.utc))
    if not log:
        return None
    first = dt.datetime.fromisoformat(min(row["at"] for row in log).replace("Z", "+00:00"))
    found = measure(first - dt.timedelta(days=28), first)
    if not found["prompts"]:
        return None
    with open(path, "w") as f:
        json.dump(found, f, indent=1)
    return found


def day(text):
    return dt.datetime.fromisoformat(text).astimezone()


def main():
    global DATA
    ap = argparse.ArgumentParser(description="What Claude Code used, and what the router picked.")
    ap.add_argument("--days", type=int, default=14)
    ap.add_argument("--from", dest="start")
    ap.add_argument("--to", dest="end")
    ap.add_argument("--home", default=DATA, help="the folder that holds policy.json and decisions.jsonl")
    a = ap.parse_args()
    DATA = a.home
    SKIP.extend(skips())
    end = day(a.end) if a.end else dt.datetime.now().astimezone()
    start = day(a.start) if a.start else end - dt.timedelta(days=a.days)
    show(measure(start, end), before(), read_log(start, end))


if __name__ == "__main__":
    main()
