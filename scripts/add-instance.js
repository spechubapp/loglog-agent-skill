#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const { stdin: input, stdout: output } = require("node:process");

const INSTANCES_PATH = path.resolve(__dirname, "..", "instances.json");

function normalizeBaseUrl(raw) {
  let u = raw.trim().replace(/\/+$/, "");
  if (u.endsWith("/api/v1")) {
    u = u.slice(0, -"/api/v1".length);
  }
  return u;
}

async function verifyToken(baseUrl, pat) {
  const res = await fetch(`${baseUrl}/api/v1/me`, {
    headers: {
      Authorization: `Bearer ${pat}`,
      Accept: "application/json",
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok) {
    const detail = body?.detail || body?.title || text || res.statusText;
    throw new Error(`HTTP ${res.status}: ${detail}`);
  }
  return body;
}

function loadInstances() {
  if (!fs.existsSync(INSTANCES_PATH)) {
    return { default: null, instances: {} };
  }
  return JSON.parse(fs.readFileSync(INSTANCES_PATH, "utf8"));
}

function saveInstances(data) {
  fs.writeFileSync(INSTANCES_PATH, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
  });
  fs.chmodSync(INSTANCES_PATH, 0o600);
}

async function main() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log("=== Add LogLog Instance ===");
    const name = (await rl.question("Instance name (e.g. production, local): ")).trim();
    if (!name) {
      throw new Error("Instance name is required.");
    }

    const rawUrl = await rl.question("Base URL (e.g. https://loglog.example.com): ");
    const url = normalizeBaseUrl(rawUrl);
    if (!/^https?:\/\/.+/.test(url)) {
      throw new Error("Base URL must start with http:// or https://");
    }

    const pat = (await rl.question("Personal access token (llg_pat_...): ")).trim();
    if (!pat) {
      throw new Error("Personal access token is required.");
    }

    console.log(`Verifying token against ${url}/api/v1/me ...`);
    const me = await verifyToken(url, pat);
    console.log(`Authenticated as ${me.name} <${me.email}> (${me.role})`);

    const store = loadInstances();
    store.instances[name] = { url, pat };

    if (!store.default || store.default === name) {
      store.default = name;
    } else {
      const ans = (
        await rl.question(`Set "${name}" as default instance? (currently "${store.default}") [y/N]: `)
      ).trim().toLowerCase();
      if (ans === "y" || ans === "yes") {
        store.default = name;
      }
    }

    saveInstances(store);
    console.log(`Saved instance "${name}" to ${INSTANCES_PATH} (chmod 600).`);
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
