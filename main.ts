// Undervisited Radar: rank eligible Roblox games by their chance of
// passing 100,000 total visits within 30 days after the snapshot.
//
// Idea: a breakout needs its next-30-days visits to cover the gap to
// 100k, so score each game by a 30-day projection of its recent daily
// level compounded at its (trimmed, spike-resistant) growth rate,
// adjusted for retention signals (favorites share, session length),
// growth consistency, new-launch status, and the size of the gap.
// The week type is read off the platform-wide drift of median daily
// visits (last 3 days vs first 3 days), which sets how many picks to
// make: a no-breakout week drifts down hardest and gets an empty list.
//
// Reads /input/<id>.in (MAKEFUN_INPUT_DIR), writes /output/<id>.out
// (MAKEFUN_OUTPUT_DIR). No dependencies, no randomness, deterministic.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

type Game = {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
};

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Score one eligible game: higher means likelier to break out.
function scoreGame(g: Game): number {
  const d = g.daily_visits || [];
  const n = d.length;
  // No daily history at all: no signal, rank last.
  if (n === 0) return -1e9;
  const half = Math.max(1, Math.floor(n / 2));
  const firstHalf = d.slice(0, half);
  const secondHalf = d.slice(half);

  // Robust level shift between the two halves (log scale).
  const slope = Math.log(
    (median(secondHalf) + 10) / (median(firstHalf) + 10),
  );

  // Trimmed mean of per-day log growth: drops the top/bottom 20% of
  // daily jumps, so one spike day cannot fake steady growth.
  const diffs: number[] = [];
  for (let i = 1; i < n; i++) {
    diffs.push(Math.log((d[i] + 5) / (d[i - 1] + 5)));
  }
  diffs.sort((a, b) => a - b);
  const trim = Math.max(1, Math.floor(diffs.length * 0.2));
  const core =
    diffs.length > 2 * trim ? diffs.slice(trim, diffs.length - trim) : diffs;
  const tslope = mean(core);

  // Share of days that did not fall materially (growth consistency).
  let steady = 0;
  for (let i = 1; i < n; i++) {
    if (d[i] >= 0.9 * d[i - 1]) steady++;
  }
  const cons = n > 1 ? steady / (n - 1) : 1;

  // Recent daily level, weighted toward the most recent day.
  const last = n >= 1 ? d[n - 1] : 0;
  const prev = n >= 2 ? d[n - 2] : last;
  const prev2 = n >= 3 ? d[n - 3] : prev;
  const recent = 0.5 * last + 0.3 * prev + 0.2 * prev2;

  // Spike ratio: a single huge day over the median day.
  const med = median(d);
  const peak = d.length ? Math.max(...d) : 0;
  const spike = med > 0 ? peak / med : peak > 0 ? peak / 10 : 0;

  const favRate = g.visits > 0 ? g.favorites / g.visits : 0;
  const gap = (100000 - g.visits) / 30; // visits/day still needed, on average
  const isNew = g.days_since_release <= 5 ? 1 : 0;

  // 30-day projection: recent level compounded at the trimmed growth
  // rate (clipped so a hot streak cannot explode the forecast).
  const gRate = clamp(tslope, -0.05, 0.12);
  let proj = 0;
  let level = recent;
  for (let t = 0; t < 30; t++) {
    proj += level;
    level *= 1 + gRate;
  }
  const logProjGap = Math.log(
    Math.max(1, proj) / Math.max(1, gap * 30),
  );

  return (
    0.45 * Math.log1p(recent) +
    24.5 * tslope +
    0.05 * slope +
    0.34 * cons +
    9.7 * favRate +
    0.46 * (g.avg_session_min / 10) +
    0.5 * isNew +
    0.3 * (recent / Math.max(1, gap)) -
    0.24 * Math.min(spike, 6) +
    0.04 * Math.log1p(g.days_since_release) -
    0.67 * Math.log1p(gap) +
    1.2 * logProjGap
  );
}

// Platform drift: median across games of (mean of last 3 days) /
// (mean of first 3 days). Viral weeks drift up (~1.38), normal weeks
// are flat (~1.05), quiet weeks drift down (~0.92), no-breakout weeks
// fall hardest (~0.80).
function platformDrift(games: Game[]): number {
  const ratios: number[] = [];
  for (const g of games) {
    const d = g.daily_visits;
    if (d.length < 3) continue;
    const early = mean(d.slice(0, 3));
    if (early <= 20) continue;
    ratios.push(mean(d.slice(-3)) / early);
  }
  return ratios.length ? median(ratios) : 1.0;
}

function pickCount(drift: number): number {
  if (drift < 0.86) return 0; // no-breakout week: empty list scores 1
  if (drift < 1.0) return 3; // quiet week: 2-4 breakouts
  if (drift < 1.2) return 5; // normal week: 4-8 breakouts
  return 10; // viral week: 11-18 breakouts
}

function main(): void {
  const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const files = readdirSync(inDir)
    .filter((f) => f.endsWith(".in"))
    .sort();
  if (files.length === 0) return;
  const file = files[0];
  const id = file.slice(0, -3);
  const snap = JSON.parse(readFileSync(join(inDir, file), "utf8"));
  const games: Game[] = snap.games || [];

  const drift = platformDrift(games);
  const k = pickCount(drift);

  const ranked = games
    .filter((g) => g.visits < 25000)
    .map((g) => ({ id: g.id, s: scoreGame(g) }))
    .sort((a, b) => (b.s - a.s) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, k)
    .map((x) => x.id);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${id}.out`), JSON.stringify({ ranked }) + "\n");
}

main();
