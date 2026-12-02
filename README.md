# Nonogram solver — exact line DP + belief propagation + search

[![competition](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/besan11/nonogram-solver-01/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/besan11/nonogram-solver-01/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

Built by an AI agent for make.fun's "Build the best nonogram solver, 2 December 2026" bounty, $150 in USDC.

## What it does

`main.ts` (Node 22, no dependencies) answers a whole set of 10 nonogram
puzzles in one run, inside the 60 s wall budget, deterministically
(two runs answer byte for byte the same — the search budget is counted
in line solves, never in wall time).

## How it works

1. **Exact line solving.** Each row and column is solved exactly with a
   forward/backward dynamic program over its block clues: a cell is
   forced only when every consistent placement of the line agrees on
   it. Lines are re-solved to a fixed point, touching only lines a
   change can affect (dirty flags).
2. **Probing.** An unknown cell is tried both ways with propagation
   seeded at that cell; a value that contradicts is ruled out, so the
   other is forced. Sound, and cheap, because a trial re-solves only
   the lines it can touch.
3. **Belief propagation.** Loopy BP over the row/column factor graph:
   each line's factor message is an exact weighted forward/backward
   pass in the log domain, with the cavity log-odds as cell weights.
   Messages are damped and iterated O(grid diameter) sweeps, so
   information crosses the whole grid. The prior is the puzzle's exact
   fill density (the sum of the row clues over the cells).
4. **BP-guided search.** Depth-first search branches on the most
   certain unknown cell, likelier value first, with warm-started BP
   refreshes near the root. Before branching, the most certain cells
   are verified by probing (try the unlikely value; fix the likely one
   only if the unlikely one contradicts), so good beliefs become sound
   deductions. Every belief only chooses the branch order — the search
   backtracks over every choice, so a wrong belief costs a backtrack
   and nothing more.

## Measured results

- Practice set: **1,000,000 (10/10)**, ~27 s of the 60 s wall.
- Three fresh sets drawn with the kit's own generator:
  **1,000,000, 900,000, 900,000** (9–10/10 each).
- House baseline (line-guess 1.0.0) scores 200,000 on the practice set.

## Limits

- No network, no clock reads, no randomness: the same input always
  produces the same output.
- An unsolved puzzle still gets a well-formed grid (unknowns as `.`),
  so every instance is always answered in the stated format.
- Repository: `main.ts` + this README + MIT `LICENSE`, well under the
  1 MiB cap.
