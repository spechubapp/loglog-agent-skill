#!/usr/bin/env node
"use strict";

/**
 * Scan Claude Code (and optional Antigravity) sessions to estimate time entries.
 * Zero-dependency Node.js 18+ script.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SKILL_DIR = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(SKILL_DIR, "config.json");
const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");

const SKIP_TYPES = new Set([
  "system",
  "file-history-snapshot",
  "cost-state",
  "ai-title",
  "agent-name",
  "last-prompt",
  "permission-mode",
  "continued-in",
  "session-owner",
  "tools-used",
]);

const SKIP_PROMPT_PREFIXES = [
  "<command-name>",
  "<local-command",
  "<task-notification>",
  "This session is being continued",
  "[Request interrupted by user",
];

const DAYS_OF_WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function loadConfig() {
  const defaults = {
    idleGapMinutes: 25,
    durationScale: 1.0,
    roundIncrementHours: 0.25,
    ignorePaths: [],
    repoMappings: [],
  };
  if (fs.existsSync(CONFIG_PATH)) {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return { ...defaults, ...parsed };
  }
  return defaults;
}

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) {
    throw new Error(`Invalid date "${s}" (expected YYYY-MM-DD)`);
  }
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatDate(dt) {
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

function formatHHMM(dt) {
  return `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
}

function formatDateTime(dt) {
  return `${formatDate(dt)} ${formatHHMM(dt)}`;
}

function dayOfWeek(dateStr) {
  const dt = parseDate(dateStr);
  return DAYS_OF_WEEK[dt.getDay()];
}

function mergeIntervals(intervals) {
  if (!intervals.length) return [];
  const ordered = [...intervals].sort((a, b) => a[0] - b[0]);
  const merged = [[ordered[0][0], ordered[0][1]]];
  for (let i = 1; i < ordered.length; i++) {
    const [start, end] = ordered[i];
    const last = merged[merged.length - 1];
    if (start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function pointsToIntervals(pointsMs, maxGapMin) {
  if (!pointsMs.length) return [];
  const pts = [...pointsMs].sort((a, b) => a - b);
  const ivs = [];
  let start = pts[0];
  let end = pts[0];
  const gapMs = maxGapMin * 60 * 1000;
  const minMs = 60 * 1000;
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i];
    if (p - end > gapMs) {
      ivs.push([start, Math.max(end, start + minMs)]);
      start = p;
    }
    end = p;
  }
  ivs.push([start, Math.max(end, start + minMs)]);
  return ivs;
}

function roundHours(minutes, scale, increment) {
  const scaledHours = (minutes / 60.0) * scale;
  const steps = Math.round(scaledHours / increment);
  return Math.max(increment, Number((steps * increment).toFixed(6)));
}

function matchRepoMapping(cwd, config) {
  if (!cwd) return null;
  for (const m of config.repoMappings || []) {
    if (m.pathContains && cwd.includes(m.pathContains)) {
      return m;
    }
  }
  return null;
}

function isIgnored(cwd, config) {
  if (!cwd) return true;
  const normCwd = path.normalize(cwd);
  const normHome = path.normalize(os.homedir());
  if (normCwd === normHome) return true;
  for (const p of config.ignorePaths || []) {
    const normP = path.normalize(expandHome(p));
    if (normCwd === normP || normCwd.startsWith(normP + path.sep)) {
      return true;
    }
  }
  return false;
}

function walkJsonlFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "subagents") continue;
      walkJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
  return out;
}

function scanClaude(sinceMs, untilMs, idleGapMin) {
  // Map<`${day}\0${cwd}`, { day, cwd, intervals, prompts, branches }>
  const byDayCwd = new Map();
  if (!fs.existsSync(CLAUDE_PROJECTS_DIR)) return byDayCwd;

  const files = walkJsonlFiles(CLAUDE_PROJECTS_DIR);
  for (const fp of files) {
    let stat;
    try {
      stat = fs.statSync(fp);
    } catch {
      continue;
    }
    if (stat.mtimeMs < sinceMs) continue;

    let cwd = null;
    let branch = null;
    const ptsByDay = new Map();
    const promptsByDay = new Map();

    let content;
    try {
      content = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }

    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      if (!cwd && d.cwd) cwd = d.cwd;
      if (!branch && d.gitBranch) branch = d.gitBranch;
      if (SKIP_TYPES.has(d.type)) continue;
      const ts = d.timestamp;
      if (!ts) continue;

      const dtMs = Date.parse(ts);
      if (Number.isNaN(dtMs)) continue;
      if (dtMs < sinceMs || dtMs >= untilMs) continue;

      const dt = new Date(dtMs);
      const day = formatDate(dt);
      if (!ptsByDay.has(day)) ptsByDay.set(day, []);
      ptsByDay.get(day).push(dtMs);

      if (d.type === "user" && !d.isMeta) {
        let msgContent = d.message?.content ?? "";
        if (Array.isArray(msgContent)) {
          msgContent = msgContent
            .filter((c) => c && typeof c === "object" && c.type === "text")
            .map((c) => c.text || "")
            .join(" ");
        }
        const text = String(msgContent).replace(/\s+/g, " ").trim();
        if (text && !SKIP_PROMPT_PREFIXES.some((p) => text.startsWith(p))) {
          if (!promptsByDay.has(day)) promptsByDay.set(day, []);
          promptsByDay.get(day).push([formatHHMM(dt), text.slice(0, 160)]);
        }
      }
    }

    const labelCwd = cwd || path.basename(path.dirname(fp));
    for (const [day, pts] of ptsByDay.entries()) {
      const key = `${day}\0${labelCwd}`;
      if (!byDayCwd.has(key)) {
        byDayCwd.set(key, {
          day,
          cwd: labelCwd,
          intervals: [],
          prompts: [],
          branches: new Set(),
        });
      }
      const entry = byDayCwd.get(key);
      entry.intervals.push(...pointsToIntervals(pts, idleGapMin));
      if (branch) entry.branches.add(branch);
      const dayPrompts = promptsByDay.get(day);
      if (dayPrompts) entry.prompts.push(...dayPrompts);
    }
  }

  return byDayCwd;
}

function loadAgyConversations(agyJsonPath, sinceMs, untilMs) {
  const raw = fs.readFileSync(agyJsonPath, "utf8");
  const idx = raw.indexOf('{"conversations"');
  let convs;
  if (idx !== -1) {
    convs = JSON.parse(raw.slice(idx)).conversations || [];
  } else {
    const parsed = JSON.parse(raw);
    convs = Array.isArray(parsed) ? parsed : parsed.conversations || [];
  }

  const results = [];
  for (const c of convs) {
    const ctS = c.metadata?.createTime || c.createTime;
    const utS = c.state?.updateTime || c.updateTime || ctS;
    if (!ctS) continue;
    const ctMs = Date.parse(ctS);
    const utMs = Date.parse(utS);
    if (Number.isNaN(ctMs) || Number.isNaN(utMs)) continue;
    if (utMs < sinceMs || ctMs >= untilMs) continue;

    const title = c.annotations?.title || c.title || "";
    const summary = c.state?.summary || c.summary || "";
    if (!title && !summary) continue;

    results.push({
      id: c.id || "",
      createTime: formatDateTime(new Date(ctMs)),
      updateTime: formatDateTime(new Date(utMs)),
      spanMinutes: Math.trunc((utMs - ctMs) / 60000),
      title,
      summary: summary.slice(0, 200),
    });
  }
  results.sort((a, b) => a.createTime.localeCompare(b.createTime));
  return results;
}

function usage() {
  console.log(
    `Usage: scan-sessions.js --since YYYY-MM-DD [options]\n\n` +
      `Options:\n` +
      `  --since YYYY-MM-DD   Start date (inclusive, required)\n` +
      `  --until YYYY-MM-DD   End date (inclusive; default today)\n` +
      `  --idle-gap <min>     Idle gap split in minutes (default from config.json)\n` +
      `  --scale <float>      Duration multiplier (default from config.json)\n` +
      `  --agy-json <path>    Optional file containing ListConversations JSON output\n` +
      `  --json               Emit JSON output\n` +
      `  -h, --help           Show this help`
  );
}

function parseCliArgs(argv, config) {
  const args = {
    since: null,
    until: null,
    idleGap: config.idleGapMinutes,
    scale: config.durationScale,
    agyJson: null,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      usage();
      process.exit(0);
    } else if (a === "--since") {
      args.since = argv[++i];
    } else if (a === "--until") {
      args.until = argv[++i];
    } else if (a === "--idle-gap") {
      args.idleGap = Number(argv[++i]);
    } else if (a === "--scale") {
      args.scale = Number(argv[++i]);
    } else if (a === "--agy-json") {
      args.agyJson = argv[++i];
    } else if (a === "--json") {
      args.json = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }

  if (!args.since) {
    throw new Error("--since YYYY-MM-DD is required.");
  }
  if (!Number.isFinite(args.idleGap) || args.idleGap <= 0) {
    throw new Error("--idle-gap must be a positive number.");
  }
  if (!Number.isFinite(args.scale) || args.scale <= 0) {
    throw new Error("--scale must be a positive number.");
  }
  return args;
}

function main() {
  const config = loadConfig();
  const args = parseCliArgs(process.argv.slice(2), config);

  const sinceDt = parseDate(args.since);
  const now = new Date();
  const untilBase = args.until
    ? parseDate(args.until)
    : new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const untilDt = new Date(
    untilBase.getFullYear(),
    untilBase.getMonth(),
    untilBase.getDate() + 1,
    0,
    0,
    0,
    0
  );

  const byDayCwd = scanClaude(sinceDt.getTime(), untilDt.getTime(), args.idleGap);
  const inc = config.roundIncrementHours;

  const sortedEntries = [...byDayCwd.values()].sort((a, b) =>
    a.day !== b.day ? a.day.localeCompare(b.day) : a.cwd.localeCompare(b.cwd)
  );

  const workRows = [];
  const ignoredRows = [];

  for (const info of sortedEntries) {
    const merged = mergeIntervals(info.intervals);
    const mins = merged.reduce((acc, [s, e]) => acc + (e - s) / 60000, 0);
    const hours = roundHours(mins, args.scale, inc);

    const seenP = new Set();
    const prompts = [];
    const sortedPrompts = [...info.prompts].sort((a, b) =>
      a[0] !== b[0] ? a[0].localeCompare(b[0]) : a[1].localeCompare(b[1])
    );
    for (const [ts, text] of sortedPrompts) {
      const k = `${ts}\0${text}`;
      if (!seenP.has(k)) {
        seenP.add(k);
        prompts.push({ time: ts, text });
      }
    }

    const mapping = matchRepoMapping(info.cwd, config);
    const row = {
      date: info.day,
      cwd: info.cwd,
      contract: mapping ? mapping.contractName : null,
      defaultTask: mapping ? mapping.defaultTask : null,
      branches: [...info.branches].sort(),
      activeMinutes: Math.round(mins * 10) / 10,
      suggestedHours: hours,
      windows: merged.map(([s, e]) => `${formatHHMM(new Date(s))}-${formatHHMM(new Date(e))}`),
      prompts,
    };

    if (isIgnored(info.cwd, config)) {
      ignoredRows.push(row);
    } else {
      workRows.push(row);
    }
  }

  const agyConvs = args.agyJson
    ? loadAgyConversations(args.agyJson, sinceDt.getTime(), untilDt.getTime())
    : [];

  const untilStr = formatDate(untilBase);

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          since: args.since,
          until: untilStr,
          scale: args.scale,
          idleGapMinutes: args.idleGap,
          work: workRows,
          ignored: ignoredRows,
          antigravity: agyConvs,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    `Sessions ${args.since}..${untilStr} ` +
      `(idleGap=${args.idleGap}m, scale=${args.scale}x, round=${inc}h)\n`
  );

  let currentDay = null;
  for (const r of workRows) {
    if (r.date !== currentDay) {
      currentDay = r.date;
      console.log(`=== ${currentDay} (${dayOfWeek(currentDay)}) ===`);
    }
    const contract = r.contract || "(unmapped)";
    console.log(
      `  ${r.cwd} -> ${contract} | ${r.activeMinutes.toFixed(1)}m -> ${r.suggestedHours.toFixed(2)}h | ${r.windows.join(", ")}`
    );
    for (const p of r.prompts.slice(0, 8)) {
      console.log(`    [${p.time}] ${p.text}`);
    }
    if (r.prompts.length > 8) {
      console.log(`    ... (+${r.prompts.length - 8} more prompts)`);
    }
  }

  if (ignoredRows.length) {
    console.log("\n=== Ignored / Workstation Sessions ===");
    for (const r of ignoredRows) {
      const sample = r.prompts[0] ? r.prompts[0].text.slice(0, 80) : "";
      console.log(`  ${r.date} | ${r.cwd} | ${r.activeMinutes.toFixed(1)}m | ${sample}`);
    }
  }

  if (agyConvs.length) {
    console.log(
      "\n=== Antigravity Conversations (inspect multi-hour transcripts before merging) ==="
    );
    for (const c of agyConvs) {
      console.log(
        `  ${c.createTime} -> ${c.updateTime} (${c.spanMinutes}m) | ${c.id} | ${c.title}`
      );
      if (c.summary) {
        console.log(`    ${c.summary}`);
      }
    }
  }
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
