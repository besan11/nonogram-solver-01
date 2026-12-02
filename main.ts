// Nonogram solver: exact line DP propagation + probing + DFS.
//
// One run answers a whole set of 10 puzzles. Every puzzle is solved by
// exact line deduction (a forward/backward dynamic program over each row
// and column that forces every cell which is the same in all consistent
// placements), then by probing (trying both values of an unknown cell and
// keeping the value whose opposite contradicts), then by depth-first
// search that branches on the most constrained unknown cell, filled first
// (planted grids are denser than half). The search budget is counted in
// line solves, never in wall time, so two runs answer byte for byte the
// same. An unsolved puzzle still gets a well-formed grid (unknowns as
// empty), so every instance is always answered in the stated format.
//
// Input:  /input/<id>/puzzle.txt — "<width> <height>", then one line of
// block lengths per row, then one per column; an empty clue is "0".
// Output: /output/<id>/solution.txt — one line per row, '#' or '.'.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const UNK = 0;
const FIL = 1;
const EMP = 2;

// Work budget, counted in line solves (deterministic across runs).
// A weighted line DP counts 4. Roughly: a line solve is a few
// thousand elementary steps, so this keeps a whole set far inside
// the 60 s wall on any machine.
const TOTAL_BUDGET = 3000000;
const PER_PUZZLE_BUDGET = 800000;

let work = 0;

function parsePuzzle(text: string): { w: number; h: number; rows: number[][]; cols: number[][] } {
  const lines = text.trim().split("\n");
  const [w, h] = lines[0]!.split(" ").map(Number);
  const clue = (l: string): number[] => (l.trim() === "0" ? [] : l.trim().split(" ").map(Number));
  return {
    w: w!,
    h: h!,
    rows: lines.slice(1, 1 + h!).map(clue),
    cols: lines.slice(1 + h!, 1 + h! + w!).map(clue),
  };
}

// Scratch tables for one line solve, reused to avoid allocation churn.
// F[i][j]: first j blocks fit in cells [0..i). G[i][j]: same, with cell
// i-1 empty (or i == 0). S[i][j]: blocks j.. fit in cells [i..n).
// H[i][j]: same, with cell i empty (or i == n).
class LineTables {
  f: Uint8Array;
  g: Uint8Array;
  s: Uint8Array;
  h: Uint8Array;
  emp: Int32Array;
  forced: Int8Array;
  constructor() {
    this.f = new Uint8Array(71 * 72);
    this.g = new Uint8Array(71 * 72);
    this.s = new Uint8Array(71 * 72);
    this.h = new Uint8Array(71 * 72);
    this.emp = new Int32Array(72);
    this.forced = new Int8Array(71);
  }
}

const tabs = new LineTables();

// Solve one line in place: cells holds UNK/FIL/EMP for a line of length n
// with block clues. Returns -1 on contradiction, 1 if any cell changed,
// 0 if nothing changed.
function lineSolve(clue: number[], cells: Int8Array, n: number): number {
  work++;
  const k = clue.length;
  const { f, g, s, h, emp } = tabs;
  const W = k + 1;
  emp[0] = 0;
  for (let i = 0; i < n; i++) emp[i + 1] = emp[i] + (cells[i] === EMP ? 1 : 0);
  const rangeEmpty = (a: number, b: number): boolean => emp[b] - emp[a] === 0;

  // Forward tables.
  for (let j = 0; j <= k; j++) {
    f[j] = j === 0 ? 1 : 0;
    g[j] = j === 0 ? 1 : 0;
  }
  for (let i = 1; i <= n; i++) {
    g[i * W] = f[(i - 1) * W] === 1 && cells[i - 1] !== FIL ? 1 : 0;
    f[i * W] = g[i * W];
    for (let j = 1; j <= k; j++) {
      const gi = (f[(i - 1) * W + j] === 1 && cells[i - 1] !== FIL) ? 1 : 0;
      g[i * W + j] = gi;
      let v = gi;
      if (v === 0) {
        const len = clue[j - 1]!;
        const start = i - len;
        if (start >= 0 && rangeEmpty(start, i) && g[start * W + j - 1] === 1) v = 1;
      }
      f[i * W + j] = v;
    }
  }
  if (f[n * W + k] === 0) return -1;

  // Backward tables.
  for (let j = 0; j <= k; j++) {
    s[n * W + j] = j === k ? 1 : 0;
    h[n * W + j] = j === k ? 1 : 0;
  }
  for (let i = n - 1; i >= 0; i--) {
    h[i * W + k] = 0;
    s[i * W + k] = 0;
    for (let j = k - 1; j >= 0; j--) {
      const hi = (s[(i + 1) * W + j] === 1 && cells[i] !== FIL) ? 1 : 0;
      h[i * W + j] = hi;
      let v = hi;
      if (v === 0) {
        const len = clue[j]!;
        const end = i + len;
        if (end <= n && rangeEmpty(i, end) && h[end * W + j + 1] === 1) v = 1;
      }
      s[i * W + j] = v;
    }
    h[i * W + k] = (s[(i + 1) * W + k] === 1 && cells[i] !== FIL) ? 1 : 0;
    s[i * W + k] = h[i * W + k];
  }

  // Forced cells: a cell is filled iff some consistent placement covers
  // it and none leaves it empty; empty iff the reverse holds. Forced
  // values are computed for the whole line from the tables first and
  // only then applied: the tables describe the line as it was read.
  const forced = tabs.forced;
  forced.fill(UNK);
  for (let c = 0; c < n; c++) {
    if (cells[c] !== UNK) continue;
    let possFill = false;
    let possEmpty = false;
    for (let j = 0; j <= k && !(possFill && possEmpty); j++) {
      if (j < k) {
        const len = clue[j]!;
        for (let t = c - len + 1; t <= c; t++) {
          if (t < 0 || t + len > n) continue;
          if (rangeEmpty(t, t + len) && g[t * W + j] === 1 && h[(t + len) * W + j + 1] === 1) {
            possFill = true;
            break;
          }
        }
      }
      // Cell c empty: j blocks fit before it (any ending — the last
      // block may end exactly at c-1) and the rest fit after it. j may
      // be k: every block may sit before this cell.
      if (cells[c] !== FIL && f[c * W + j] === 1 && s[(c + 1) * W + j] === 1) possEmpty = true;
    }
    // A line with no blocks at all: every cell is forced empty.
    if (k === 0) possEmpty = true;
    if (!possFill && !possEmpty) return -1;
    if (possFill && !possEmpty) forced[c] = FIL;
    else if (possEmpty && !possFill) forced[c] = EMP;
  }
  let changed = 0;
  for (let c = 0; c < n; c++) {
    if (forced[c] !== UNK) {
      cells[c] = forced[c];
      changed = 1;
    }
  }
  return changed;
}

interface Puzzle {
  w: number;
  h: number;
  rows: number[][];
  cols: number[][];
}

// Propagate all rows and columns to a fixed point. Returns 1 solved,
// 0 stuck, -1 contradiction. Only lines touching a changed cell are
// re-solved (dirty flags), so a sweep costs work proportional to change.
// A seed cell (seedY, seedX) limits the first sweep to that cell's row
// and column: a trial that only set one cell needs no wider look.
function propagate(p: Puzzle, grid: Int8Array, seedY = -1, seedX = -1): number {
  const { w, h } = p;
  const rowBuf = new Int8Array(Math.max(w, h));
  const dirtyR = new Uint8Array(h);
  const dirtyC = new Uint8Array(w);
  if (seedY === -1) {
    dirtyR.fill(1);
    dirtyC.fill(1);
  } else {
    dirtyR[seedY] = 1;
    dirtyC[seedX] = 1;
  }
  for (;;) {
    let changed = false;
    for (let y = 0; y < h; y++) {
      if (dirtyR[y] === 0) continue;
      dirtyR[y] = 0;
      for (let x = 0; x < w; x++) rowBuf[x] = grid[y * w + x]!;
      const r = lineSolve(p.rows[y]!, rowBuf, w);
      if (r === -1) return -1;
      if (r === 1) {
        changed = true;
        for (let x = 0; x < w; x++) {
          if (grid[y * w + x] !== rowBuf[x]) {
            grid[y * w + x] = rowBuf[x]!;
            dirtyC[x] = 1;
          }
        }
      }
    }
    for (let x = 0; x < w; x++) {
      if (dirtyC[x] === 0) continue;
      dirtyC[x] = 0;
      for (let y = 0; y < h; y++) rowBuf[y] = grid[y * w + x]!;
      const r = lineSolve(p.cols[x]!, rowBuf, h);
      if (r === -1) return -1;
      if (r === 1) {
        changed = true;
        for (let y = 0; y < h; y++) {
          if (grid[y * w + x] !== rowBuf[y]) {
            grid[y * w + x] = rowBuf[y]!;
            dirtyR[y] = 1;
          }
        }
      }
    }
    if (!changed) break;
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNK) return 0;
  return 1;
}


// ---------- Belief propagation ----------
// The puzzles line solving leaves behind are decided by global
// information: each line alone barely constrains anything, but the
// rows and columns together point at the planted grid. Loopy belief
// propagation (BP) turns that into a number per cell: the log-odds
// that the cell is filled. A line's factor message is computed by an
// exact weighted forward/backward pass over the line (the same
// recurrences as lineSolve, in the log domain, with the cavity
// log-odds as cell weights), and messages are damped and iterated.
// Branching on the most certain cell, likelier value first, then
// walks almost straight to a solution; every decision stays inside
// depth-first search, so a wrong belief only costs a backtrack.

// log(a+b) from log a and log b, safe for -Infinity. When one term
// dominates by 30 nats the other is below float precision anyway, so
// the exp/log1p pair — the hot cost of the weighted DP — is skipped.
function lse(a: number, b: number): number {
  if (a === -Infinity) return b;
  if (b === -Infinity) return a;
  if (a - b > 30) return a;
  if (b - a > 30) return b;
  return a > b ? a + Math.log1p(Math.exp(b - a)) : b + Math.log1p(Math.exp(a - b));
}

// Scratch tables for the weighted line DP, in the log domain.
class WeightedTables {
  lf: Float64Array;
  lg: Float64Array;
  ls: Float64Array;
  lh: Float64Array;
  pre: Float64Array;
  constructor() {
    this.lf = new Float64Array(71 * 72);
    this.lg = new Float64Array(71 * 72);
    this.ls = new Float64Array(71 * 72);
    this.lh = new Float64Array(71 * 72);
    this.pre = new Float64Array(72);
  }
}

const wtabs = new WeightedTables();

// Marginal log-odds that each cell of a line is filled, given the
// cavity log-odds per cell (log wFIL - log wEMP, with wEMP = 1). The
// cavity must already exclude this line's own message.
function lineLogOdds(clue: number[], cavity: Float64Array, n: number, out: Float64Array): void {
  work += 4;
  const k = clue.length;
  const { lf, lg, ls, lh, pre } = wtabs;
  const W = k + 1;
  const NEG = -Infinity;
  if (k === 0) {
    for (let i = 0; i < n; i++) out[i] = -30;
    return;
  }
  pre[0] = 0;
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + cavity[i]!;
  for (let j = 0; j <= k; j++) {
    lf[j] = j === 0 ? 0 : NEG;
    lg[j] = j === 0 ? 0 : NEG;
  }
  for (let i = 1; i <= n; i++) {
    lg[i * W] = lf[(i - 1) * W];
    lf[i * W] = lg[i * W];
    for (let j = 1; j <= k; j++) {
      const gi = lf[(i - 1) * W + j];
      lg[i * W + j] = gi;
      let v = gi;
      const len = clue[j - 1]!;
      const start = i - len;
      if (start >= 0) v = lse(v, pre[i] - pre[start] + lg[start * W + j - 1]);
      lf[i * W + j] = v;
    }
  }
  for (let j = 0; j <= k; j++) {
    ls[n * W + j] = j === k ? 0 : NEG;
    lh[n * W + j] = j === k ? 0 : NEG;
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = k - 1; j >= 0; j--) {
      const hi = ls[(i + 1) * W + j];
      lh[i * W + j] = hi;
      let v = hi;
      const len = clue[j]!;
      const end = i + len;
      if (end <= n) v = lse(v, pre[end] - pre[i] + lh[end * W + j + 1]);
      ls[i * W + j] = v;
    }
    lh[i * W + k] = ls[(i + 1) * W + k];
    ls[i * W + k] = lh[i * W + k];
  }
  for (let c = 0; c < n; c++) {
    let logPF = NEG;
    let logPE = NEG;
    for (let j = 0; j < k; j++) {
      const len = clue[j]!;
      for (let t = c - len + 1; t <= c; t++) {
        if (t < 0 || t + len > n) continue;
        logPF = lse(logPF, lg[t * W + j] + (pre[t + len] - pre[t]) + lh[(t + len) * W + j + 1]);
      }
      logPE = lse(logPE, lf[c * W + j] + ls[(c + 1) * W + j]);
    }
    logPE = lse(logPE, lf[c * W + k] + ls[(c + 1) * W + k]);
    let lo = logPF - logPE;
    if (lo > 30) lo = 30;
    if (lo < -30) lo = -30;
    out[c] = lo;
  }
}

// One BP sweep over all rows then all columns. msgR/msgC hold the
// log-odds messages (row factor -> cell, column factor -> cell).
// Fixed cells send +-30. Returns the largest message change.
function bpSweep(p: Puzzle, grid: Int8Array, msgR: Float64Array, msgC: Float64Array, priorLO: number): number {
  const { w, h } = p;
  const cavity = new Float64Array(Math.max(w, h));
  const out = new Float64Array(Math.max(w, h));
  let maxChange = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) cavity[x] = msgC[y * w + x]! + priorLO;
    lineLogOdds(p.rows[y]!, cavity, w, out);
    for (let x = 0; x < w; x++) {
      const cell = y * w + x;
      let m = out[x]! - cavity[x]!;
      if (grid[cell] === FIL) m = 30;
      else if (grid[cell] === EMP) m = -30;
      else if (m > 30) m = 30;
      else if (m < -30) m = -30;
      const change = Math.abs(m - msgR[cell]!);
      if (change > maxChange) maxChange = change;
      msgR[cell] = 0.5 * msgR[cell]! + 0.5 * m;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) cavity[y] = msgR[y * w + x]! + priorLO;
    lineLogOdds(p.cols[x]!, cavity, h, out);
    for (let y = 0; y < h; y++) {
      const cell = y * w + x;
      let m = out[y]! - cavity[y]!;
      if (grid[cell] === FIL) m = 30;
      else if (grid[cell] === EMP) m = -30;
      else if (m > 30) m = 30;
      else if (m < -30) m = -30;
      const change = Math.abs(m - msgC[cell]!);
      if (change > maxChange) maxChange = change;
      msgC[cell] = 0.5 * msgC[cell]! + 0.5 * m;
    }
  }
  return maxChange;
}

function runBP(p: Puzzle, grid: Int8Array, msgR: Float64Array, msgC: Float64Array, priorLO: number, iters: number): void {
  for (let i = 0; i < iters; i++) {
    if (bpSweep(p, grid, msgR, msgC, priorLO) < 0.02) break;
    if (work > TOTAL_BUDGET) break;
  }
}

function computeBeliefs(grid: Int8Array, msgR: Float64Array, msgC: Float64Array, priorLO: number, bel: Float64Array): void {
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === FIL) bel[i] = 30;
    else if (grid[i] === EMP) bel[i] = -30;
    else bel[i] = priorLO + msgR[i]! + msgC[i]!;
  }
}

// BP-guided depth-first search. At every node: propagate, refresh BP
// (warm-started messages, a few iterations near the root), then branch
// on the most certain unknown cell, likelier value first. Returns a
// solved grid, or null when this branch contradicts or the budget is
// spent. A belief only chooses the branch order, and the search
// backtracks over every choice, so a wrong belief costs a backtrack
// and nothing more.
function searchNode(p: Puzzle, grid: Int8Array, msgR: Float64Array, msgC: Float64Array, priorLO: number, budget: number, depth: number): Int8Array | null {
  if (work > budget) return null;
  const st = propagate(p, grid);
  if (st === 1) return grid;
  if (st === -1) return null;
  if (work > budget) return null;
  const bel = new Float64Array(grid.length);
  if (depth <= 4) runBP(p, grid, msgR, msgC, priorLO, 4);
  computeBeliefs(grid, msgR, msgC, priorLO, bel);
  // BP-ordered probing: verify the most certain cells soundly before
  // branching. Try the UNLIKELY value of a most-certain cell; if it
  // contradicts, the likely value is forced. A fix is only ever
  // applied when its opposite is proven impossible, so this can never
  // fix a cell wrongly — it turns good beliefs into deductions and
  // keeps the search from branching on cells it already knows.
  const order: number[] = [];
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNK) order.push(i);
  order.sort((a, b) => Math.abs(bel[b]!) - Math.abs(bel[a]!));
  let fixedAny = false;
  for (let n = 0; n < Math.min(16, order.length); n++) {
    const cell = order[n]!;
    if (grid[cell] !== UNK) continue;
    if (work > budget) return null;
    const likely = bel[cell]! >= 0 ? FIL : EMP;
    const unlikely = likely === FIL ? EMP : FIL;
    const trial = grid.slice();
    trial[cell] = unlikely;
    const y = Math.floor(cell / p.w);
    const x = cell % p.w;
    const st = propagate(p, trial, y, x);
    if (st === -1) {
      grid[cell] = likely;
      fixedAny = true;
      const s2 = propagate(p, grid, y, x);
      if (s2 === 1) return grid;
      if (s2 === -1) return null;
    } else if (st === 1) {
      return trial;
    }
  }
  if (fixedAny) {
    const s3 = propagate(p, grid);
    if (s3 === 1) return grid;
    if (s3 === -1) return null;
    runBP(p, grid, msgR, msgC, priorLO, 2);
    computeBeliefs(grid, msgR, msgC, priorLO, bel);
  }
  let best = -1;
  let bestAbs = -1;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] !== UNK) continue;
    const a = Math.abs(bel[i]!);
    if (a > bestAbs) {
      bestAbs = a;
      best = i;
    }
  }
  if (best === -1) return grid;
  const first = bel[best]! >= 0 ? FIL : EMP;
  const second = first === FIL ? EMP : FIL;
  for (const value of [first, second]) {
    const next = grid.slice();
    next[best] = value;
    const solved = searchNode(p, next, msgR.slice(), msgC.slice(), priorLO, budget, depth + 1);
    if (solved !== null) return solved;
    if (work > budget) return null;
  }
  return null;
}

// Probing: for every unknown cell, try both values with propagation
// seeded at that cell (only its row and column are re-solved first, so
// a trial that stalls or contradicts costs a few line solves, not a
// full sweep). A value that contradicts is ruled out, so the other is
// forced. Fixes are applied as they are found and the pass repeats
// until a pass fixes nothing. Returns 1 solved, 0 stuck, -1
// contradiction. Work is bounded by maxWork: a probe that runs out of
// work keeps the fixes it already found and reports stuck.
function probe(p: Puzzle, grid: Int8Array, maxWork: number): number {
  const { w, h } = p;
  for (;;) {
    let fixedAny = false;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const cell = y * w + x;
        if (grid[cell] !== UNK) continue;
        if (work > maxWork) return 0;
        for (const value of [FIL, EMP]) {
          const trial = grid.slice();
          trial[cell] = value;
          const st = propagate(p, trial, y, x);
          if (st === -1) {
            grid[cell] = value === FIL ? EMP : FIL;
            fixedAny = true;
            // Keep the grid at a fixed point: later trials start from
            // it, and a seeded trial is only exact from a fixed point.
            const s2 = propagate(p, grid, y, x);
            if (s2 === 1) return 1;
            if (s2 === -1) return -1;
            break;
          }
          if (st === 1) {
            grid.set(trial);
            return 1;
          }
          if (work > maxWork) break;
        }
      }
    }
    if (!fixedAny) return 0;
    const st = propagate(p, grid);
    if (st === 1) return 1;
    if (st === -1) return -1;
  }
}

function solvePuzzle(p: Puzzle): Int8Array {
  const grid = new Int8Array(p.w * p.h);
  const startWork = work;
  const budget = Math.min(startWork + PER_PUZZLE_BUDGET, TOTAL_BUDGET);
  // The exact fill count of any solution is the sum of the row clues.
  let filled = 0;
  for (const row of p.rows) for (const b of row) filled += b;
  const density = filled / (p.w * p.h);
  const priorLO = Math.log(density / (1 - density));
  const status = propagate(p, grid);
  if (status === 1) return grid;
  if (status !== -1) {
    // Sound probing at the root is only worth it on small puzzles:
    // on big ones it burns its whole cap fixing almost nothing.
    // BP-guided search does the work there instead.
    if (p.w * p.h <= 1000) {
      if (probe(p, grid, Math.min(budget, startWork + 20000)) === 1) return grid;
    }
    // Two attempts with different BP depths. Beliefs steer the search
    // but never decide it, so which depth steers best varies by
    // puzzle: a short run settles some puzzles, a long run others.
    // The second attempt only runs when the first fails, on a fresh
    // grid with fresh messages, and each attempt has its own slice
    // of the puzzle's work budget, so the total stays bounded.
    const attempts = [50, 130];
    for (let a = 0; a < attempts.length; a++) {
      const attemptBudget =
        a === 0 ? startWork + Math.floor(PER_PUZZLE_BUDGET * 0.45) : budget;
      const g = new Int8Array(p.w * p.h);
      propagate(p, g);
      const msgR = new Float64Array(p.w * p.h);
      const msgC = new Float64Array(p.w * p.h);
      runBP(p, g, msgR, msgC, priorLO, attempts[a]!);
      const solved = searchNode(p, g, msgR, msgC, priorLO, attemptBudget, 0);
      if (solved !== null) return solved;
      if (work >= budget) break;
    }
  }
  return grid;
}

function gridText(p: Puzzle, grid: Int8Array): string {
  const lines: string[] = [];
  for (let y = 0; y < p.h; y++) {
    let row = "";
    for (let x = 0; x < p.w; x++) row += grid[y * p.w + x] === FIL ? "#" : ".";
    lines.push(row);
  }
  return lines.join("\n") + "\n";
}

const IN = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

const ids = readdirSync(IN).sort();
// Smallest puzzles first, so the work budget banks easy solves before
// the big ones.
ids.sort((a, b) => {
  const pa = parsePuzzle(readFileSync(join(IN, a, "puzzle.txt"), "utf8"));
  const pb = parsePuzzle(readFileSync(join(IN, b, "puzzle.txt"), "utf8"));
  return pa.w * pa.h - pb.w * pb.h;
});
for (const id of ids) {
  const puzzle = parsePuzzle(readFileSync(join(IN, id, "puzzle.txt"), "utf8"));
  const grid = solvePuzzle(puzzle);
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, "solution.txt"), gridText(puzzle, grid));
}
