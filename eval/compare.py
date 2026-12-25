#!/usr/bin/env python3
"""Compares ratings of prompts with the grades they should get.

  python3 compare.py ratings.json              the totals
  python3 compare.py ratings.json --show       and every prompt that was rated too low, or two or more too high
  python3 compare.py ratings.json --cases my-cases.json

ratings.json comes from:  /gearshift eval <cases.json> <ratings.json> [model] [effort] [repeats]

cases.json here holds 20 invented prompts. Your own prompts make a better test: put
them in a file of the same format, outside this repository, and pass it with --cases.
"""
import argparse
import collections
import json
import os


def grade(r):
    """As in hooks/decide.ts: doubt or high stakes add a grade, a failed attempt adds one more."""
    doubt = r["stakes"] >= 4 or r["confidence"] <= 2
    return max(1, min(5, round(r["difficulty"]) + doubt + bool(r["lastAttemptFailed"])))


def main():
    ap = argparse.ArgumentParser(description="Compares ratings of prompts with the grades they should get.")
    ap.add_argument("ratings")
    ap.add_argument("--cases", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "cases.json"))
    ap.add_argument("--show", action="store_true", help="list the prompts that were rated wrong")
    a = ap.parse_args()
    with open(a.cases) as f:
        cases = {c["id"]: c for c in json.load(f)}
    runs = collections.defaultdict(list)
    with open(a.ratings) as f:
        for r in json.load(f):
            if r["id"] in cases:
                runs[r["id"]].append(grade(r["rating"]) if r["rating"] else None)
    every = [(g, cases[i]["expected"]) for i, got in runs.items() for g in got if g]
    if not every:
        raise SystemExit("No ratings for these prompts.")
    share = lambda test: sum(test(g, want) for g, want in every) / len(every)
    same = sum(len(set(got)) == 1 for got in runs.values()) / len(runs)
    print(f"{len(runs)} prompts, {len(every)} ratings, {sum(got.count(None) for got in runs.values())} failed")
    print(f"  as expected              {share(lambda g, w: g == w):.0%}")
    print(f"  as expected or one more  {share(lambda g, w: w <= g <= w + 1):.1%}   (at least 90%)")
    print(f"  too low                  {share(lambda g, w: g < w):.1%}   (at most 5%)")
    print(f"  the same every time      {same:.1%}   (at least 90%)")
    if a.show:
        for i, got in runs.items():
            want = cases[i]["expected"]
            if any(g and not want <= g <= want + 1 for g in got):
                print(f"  expected {want}, rated {got}: {cases[i]['text'][:110]}")


if __name__ == "__main__":
    main()
