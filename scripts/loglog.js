#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const INSTANCES_PATH = path.resolve(__dirname, "..", "instances.json");

function normalizeBaseUrl(raw) {
  let u = String(raw || "").trim().replace(/\/+$/, "");
  if (u.endsWith("/api/v1")) {
    u = u.slice(0, -"/api/v1".length);
  }
  return u;
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function resolveInstance(instanceFlag) {
  const envUrl = process.env.LOGLOG_URL;
  const envPat = process.env.LOGLOG_PAT;

  if (!instanceFlag && envUrl && envPat) {
    return {
      name: "env",
      url: normalizeBaseUrl(envUrl),
      pat: envPat.trim(),
    };
  }

  if (!fs.existsSync(INSTANCES_PATH)) {
    throw new Error(
      `No instances.json found at ${INSTANCES_PATH} and LOGLOG_URL/LOGLOG_PAT not set. Run add-instance.js first.`
    );
  }

  const store = JSON.parse(fs.readFileSync(INSTANCES_PATH, "utf8"));
  const name = instanceFlag || process.env.LOGLOG_INSTANCE || store.default;
  if (!name || !store.instances?.[name]) {
    const known = Object.keys(store.instances || {}).join(", ") || "(none)";
    throw new Error(`Instance "${name || ""}" not found. Available: ${known}`);
  }
  const inst = store.instances[name];
  return {
    name,
    url: normalizeBaseUrl(inst.url),
    pat: String(inst.pat || "").trim(),
  };
}

async function apiRequest(inst, method, apiPath, body) {
  const headers = {
    Authorization: `Bearer ${inst.pat}`,
    Accept: "application/json",
  };
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  const res = await fetch(`${inst.url}/api/v1${apiPath}`, {
    method,
    headers,
    body: payload,
  });

  if (res.status === 204) {
    return { status: 204, data: null };
  }

  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const lines = [`HTTP ${res.status} ${parsed?.title || res.statusText}`];
    if (parsed?.detail) lines.push(`  ${parsed.detail}`);
    if (parsed?.errors && typeof parsed.errors === "object") {
      for (const [k, v] of Object.entries(parsed.errors)) {
        lines.push(`  ${k}: ${v}`);
      }
    } else if (!parsed && text) {
      lines.push(`  ${text.slice(0, 300)}`);
    }
    throw new Error(lines.join("\n"));
  }

  return { status: res.status, data: parsed, location: res.headers.get("location") };
}

async function getAll(inst, apiPath) {
  const items = [];
  let cursor = null;
  while (true) {
    const sep = apiPath.includes("?") ? "&" : "?";
    const url = cursor ? `${apiPath}${sep}cursor=${encodeURIComponent(cursor)}` : apiPath;
    const { data } = await apiRequest(inst, "GET", url);
    items.push(...(data.data || []));
    cursor = data.nextCursor;
    if (!cursor) break;
  }
  return items;
}

function validateHours(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid hours "${raw}": must be a positive number.`);
  }
  const quarters = Math.round(n * 4);
  if (Math.abs(n * 4 - quarters) > 1e-9) {
    throw new Error(`Invalid hours ${n}: must be a multiple of 0.25.`);
  }
  return quarters / 4;
}

function validateDate(raw) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(raw || ""))) {
    throw new Error(`Invalid date "${raw}": expected YYYY-MM-DD.`);
  }
  return String(raw);
}

function validateCreatePayload(entry, indexLabel) {
  const prefix = indexLabel ? `Entry ${indexLabel}: ` : "";
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`${prefix}must be a JSON object.`);
  }
  const allowed = new Set(["contractId", "taskId", "date", "hours", "notes"]);
  for (const key of Object.keys(entry)) {
    if (!allowed.has(key)) {
      throw new Error(`${prefix}unexpected field "${key}".`);
    }
  }
  if (!entry.contractId || typeof entry.contractId !== "string") {
    throw new Error(`${prefix}contractId is required.`);
  }
  const payload = {
    contractId: entry.contractId,
    date: validateDate(entry.date),
    hours: validateHours(entry.hours),
  };
  if (entry.taskId !== undefined) {
    if (entry.taskId !== null && typeof entry.taskId !== "string") {
      throw new Error(`${prefix}taskId must be a UUID string or null.`);
    }
    payload.taskId = entry.taskId;
  }
  if (entry.notes !== undefined) {
    if (typeof entry.notes !== "string") {
      throw new Error(`${prefix}notes must be a string (not null).`);
    }
    payload.notes = entry.notes;
  }
  return payload;
}

function printHelp() {
  console.log(`Usage: loglog.js <command> [options]

Global options:
  --instance <name>   Named instance from instances.json
  --json              Output raw JSON

Commands:
  me
  contracts [--include-closed] [--with-tasks]
  tasks <contractId> [--include-closed]
  entries [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--contract <id>] [--task <id>] [--user <id>] [--mine]
  create --contract <id> [--task <id>] --date YYYY-MM-DD --hours N [--notes "..."]
  create-batch <file.json>
  edit <entryId> [--contract <id>] [--task <id|null>] [--date YYYY-MM-DD] [--hours N] [--notes "..."]
  delete <entryId>`);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  const inst = resolveInstance(typeof flags.instance === "string" ? flags.instance : null);
  const asJson = Boolean(flags.json);

  if (cmd === "me") {
    const { data } = await apiRequest(inst, "GET", "/me");
    if (asJson) return console.log(JSON.stringify(data, null, 2));
    console.log(`${data.name} <${data.email}> (${data.role}) [${data.id}]`);
    return;
  }

  if (cmd === "contracts") {
    const qs = new URLSearchParams({ limit: "500" });
    if (flags["include-closed"]) qs.set("includeClosed", "true");
    const contracts = await getAll(inst, `/contracts?${qs}`);
    if (flags["with-tasks"]) {
      for (const c of contracts) {
        const tqs = new URLSearchParams({ limit: "500" });
        if (flags["include-closed"]) tqs.set("includeClosed", "true");
        c.tasks = await getAll(inst, `/contracts/${c.id}/tasks?${tqs}`);
      }
    }
    if (asJson) return console.log(JSON.stringify(contracts, null, 2));
    for (const c of contracts) {
      const closedTag = c.closed ? " [CLOSED]" : "";
      console.log(`${c.id} | ${c.clientName} — ${c.name}${closedTag}`);
      if (c.tasks) {
        for (const t of c.tasks) {
          const tClosed = t.closed ? " [CLOSED]" : "";
          console.log(`    ${t.id} | ${t.title}${tClosed}`);
        }
      }
    }
    return;
  }

  if (cmd === "tasks") {
    const contractId = positionals[1];
    if (!contractId) throw new Error("Usage: loglog.js tasks <contractId> [--include-closed]");
    const qs = new URLSearchParams({ limit: "500" });
    if (flags["include-closed"]) qs.set("includeClosed", "true");
    const tasks = await getAll(inst, `/contracts/${contractId}/tasks?${qs}`);
    if (asJson) return console.log(JSON.stringify(tasks, null, 2));
    for (const t of tasks) {
      const tClosed = t.closed ? " [CLOSED]" : "";
      console.log(`${t.id} | ${t.title}${tClosed}`);
    }
    return;
  }

  if (cmd === "entries") {
    const qs = new URLSearchParams({ limit: "500" });
    if (flags.from) qs.set("from", validateDate(flags.from));
    if (flags.to) qs.set("to", validateDate(flags.to));
    if (flags.contract) qs.set("contractId", String(flags.contract));
    if (flags.task) qs.set("taskId", String(flags.task));
    if (flags.user) {
      qs.set("userId", String(flags.user));
    } else if (flags.mine) {
      const { data: me } = await apiRequest(inst, "GET", "/me");
      qs.set("userId", me.id);
    }
    const entries = await getAll(inst, `/time-entries?${qs}`);
    if (asJson) return console.log(JSON.stringify(entries, null, 2));
    let total = 0;
    for (const e of entries) {
      total += Number(e.hours || 0);
      console.log(
        `${e.date} | ${Number(e.hours).toFixed(2).padStart(5)}h | ${e.id} | contract=${e.contractId} | task=${e.taskId || "-"} | ${e.notes}`
      );
    }
    console.log(`Total: ${entries.length} entries, ${total.toFixed(2)}h`);
    return;
  }

  if (cmd === "create") {
    const raw = {
      contractId: flags.contract,
      date: flags.date,
      hours: flags.hours,
    };
    if (flags.task !== undefined) {
      raw.taskId = flags.task === "null" ? null : String(flags.task);
    }
    if (flags.notes !== undefined) {
      raw.notes = String(flags.notes);
    }
    const payload = validateCreatePayload(raw);
    const { data } = await apiRequest(inst, "POST", "/time-entries", payload);
    if (asJson) return console.log(JSON.stringify(data, null, 2));
    console.log(`Created ${data.id}: ${data.date} ${Number(data.hours).toFixed(2)}h — ${data.notes}`);
    return;
  }

  if (cmd === "create-batch") {
    const filePath = positionals[1];
    if (!filePath) throw new Error("Usage: loglog.js create-batch <file.json>");
    const list = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error("Batch file must contain a non-empty JSON array of entries.");
    }
    const validated = list.map((item, idx) => validateCreatePayload(item, `#${idx + 1}`));
    const created = [];
    for (let i = 0; i < validated.length; i++) {
      const { data } = await apiRequest(inst, "POST", "/time-entries", validated[i]);
      created.push(data);
      if (!asJson) {
        console.log(
          `[${i + 1}/${validated.length}] Created ${data.id}: ${data.date} ${Number(data.hours).toFixed(2)}h`
        );
      }
    }
    if (asJson) {
      console.log(JSON.stringify(created, null, 2));
    } else {
      const total = created.reduce((acc, e) => acc + Number(e.hours || 0), 0);
      console.log(`Done: created ${created.length} entries (${total.toFixed(2)}h total).`);
    }
    return;
  }

  if (cmd === "edit") {
    const id = positionals[1];
    if (!id) throw new Error("Usage: loglog.js edit <entryId> [fields...]");
    const payload = {};
    if (flags.contract !== undefined) payload.contractId = String(flags.contract);
    if (flags.task !== undefined) payload.taskId = flags.task === "null" ? null : String(flags.task);
    if (flags.date !== undefined) payload.date = validateDate(flags.date);
    if (flags.hours !== undefined) payload.hours = validateHours(flags.hours);
    if (flags.notes !== undefined) payload.notes = String(flags.notes);
    if (Object.keys(payload).length === 0) {
      throw new Error("Provide at least one field to edit (--contract, --task, --date, --hours, --notes).");
    }
    const { data } = await apiRequest(inst, "PATCH", `/time-entries/${id}`, payload);
    if (asJson) return console.log(JSON.stringify(data, null, 2));
    console.log(`Updated ${data.id}: ${data.date} ${Number(data.hours).toFixed(2)}h — ${data.notes}`);
    return;
  }

  if (cmd === "delete") {
    const id = positionals[1];
    if (!id) throw new Error("Usage: loglog.js delete <entryId>");
    await apiRequest(inst, "DELETE", `/time-entries/${id}`);
    if (asJson) return console.log(JSON.stringify({ deleted: id }));
    console.log(`Deleted ${id}`);
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
