# LogLog Time-Tracking Skill

Review recent Claude Code and Antigravity (`agy`) work sessions, deduplicate
against existing LogLog entries, map repositories to contracts and tasks, and
safely log time via the LogLog `/api/v1` API.

## Requirements

- **Node.js 18+** (uses built-in `fetch` and `node:*` modules; zero external
  dependencies, no `npm install` required).

The skill lives in `~/.agents/skills/loglog/` and is automatically discovered
by both Antigravity and Claude Code (via `~/.claude/skills -> ~/.agents/skills`).

## One-Time Setup

1. Create a personal access token (PAT) in LogLog under
   **Account → Access tokens** (`/account/access-tokens`). Tokens start with
   `llg_pat_`.
2. Add your LogLog instance from your own terminal (never paste permanent PATs
   into an agent chat):

```bash
~/.agents/skills/loglog/scripts/add-instance.js
```

The script prompts for an instance name (e.g. `production`), base URL, and PAT,
verifies the token against `GET /api/v1/me`, and writes it to gitignored
`instances.json` with `chmod 600` permissions.

3. Create your local config from the example and edit it to map your
   repositories to LogLog contracts (see [Configuring `config.json`](#configuring-configjson)):

```bash
cp ~/.agents/skills/loglog/config.example.json ~/.agents/skills/loglog/config.json
```

`config.json` is gitignored so your client and project names stay private. If
it is missing, the scanner falls back to built-in defaults with no repo
mappings.

### Instance Resolution Order

`scripts/loglog.js` resolves which LogLog instance to use in this order:

1. `--instance <name>` flag (looks up `<name>` in `instances.json`)
2. `LOGLOG_URL` + `LOGLOG_PAT` environment variables (when both are set)
3. `LOGLOG_INSTANCE` environment variable (looks up in `instances.json`)
4. `default` instance in `instances.json`

## Using the Skill with an Agent

Once an instance is configured, ask Antigravity or Claude Code naturally, for
example:

- *"Log my time since Monday."*
- *"Review my sessions from this week and suggest LogLog time entries."*
- *"Check my logged hours in LogLog for November."*

The agent will:

1. Read your LogLog identity, open contracts/tasks, and existing entries for the
   date range so nothing is double-logged.
2. Scan recent Claude Code (and Antigravity) sessions, cluster active intervals,
   and map repos using `config.json`.
3. Present a day-grouped confirmation table (`Project | Hours | Task | Description`)
   with daily subtotals, skipped entries, and excluded personal sessions.
4. Wait for your explicit approval before creating, editing, or deleting any
   LogLog entries.

## Configuring `config.json`

Edit your local `config.json` (copied from
[`config.example.json`](config.example.json)) to tune duration estimation and
repository mappings:

```json
{
  "idleGapMinutes": 25,
  "durationScale": 1.0,
  "roundIncrementHours": 0.25,
  "ignorePaths": [
    "~/dotfiles"
  ],
  "repoMappings": [
    {
      "pathContains": "/repos/acme-website/",
      "contractName": "Acme Corp — Website Redesign",
      "defaultTask": "Development"
    }
  ]
}
```

`contractName` should match how LogLog lists the contract
(`<client name> — <contract name>`), and `defaultTask` should match an open task
title on that contract (or `null`).

| Field | Default | Purpose |
| :--- | :--- | :--- |
| `idleGapMinutes` | `25` | Split a session into separate active windows when idle longer than this |
| `durationScale` | `1.0` | Multiplier applied to active minutes before rounding (e.g. `1.33` for +33%) |
| `roundIncrementHours` | `0.25` | Round suggested durations to this increment in hours |
| `ignorePaths` | `[]` | Workspace paths excluded as personal/workstation sessions |
| `repoMappings` | `[]` | Substring match (`pathContains`) mapping a repo path to `contractName` and optional `defaultTask` |

## Direct CLI Usage

### LogLog API CLI (`scripts/loglog.js`)

All commands accept `--instance <name>` and `--json`.

```bash
# Verify authentication
./scripts/loglog.js me

# List open contracts and their open tasks
./scripts/loglog.js contracts --with-tasks

# List tasks for a single contract
./scripts/loglog.js tasks <contractId> [--include-closed]

# List your time entries in a date range
./scripts/loglog.js entries --mine --from 2026-11-01 --to 2026-11-30

# Create a single time entry
./scripts/loglog.js create \
  --contract <contractId> \
  --task <taskId> \
  --date 2026-11-25 \
  --hours 1.5 \
  --notes "Implement API endpoints"

# Create multiple entries from a JSON array file
./scripts/loglog.js create-batch /tmp/entries.json

# Edit or delete an existing entry
./scripts/loglog.js edit <entryId> --hours 2.0 --notes "Updated notes"
./scripts/loglog.js delete <entryId>
```

### Session Scanner (`scripts/scan-sessions.js`)

```bash
# Scan Claude Code sessions since a date
./scripts/scan-sessions.js --since 2026-11-24

# Custom end date, duration scale, idle gap, or JSON output
./scripts/scan-sessions.js --since 2026-11-18 --until 2026-11-25 --scale 1.33 --idle-gap 25 --json

# Optionally include exported Antigravity ListConversations JSON
./scripts/scan-sessions.js --since 2026-11-24 --agy-json /tmp/agy-convs.json
```

## Good to Know (API Limitations)

- **Tasks are read-only via `/api/v1`:** LogLog has no `POST /tasks` endpoint.
  Create new tasks in the LogLog web UI (`/contracts/<contractId>/tasks`) before
  logging against them, or omit `--task` / pass `taskId: null`.
- **Quarter-hour increments:** `hours` must be a positive multiple of `0.25`.
- **Invoiced periods are locked:** Logging or editing entries in a month that
  already has a `draft` or `sent` invoice returns `409 Conflict`.

## Directory Layout

```text
~/.agents/skills/loglog/
├── README.md                 # This file (setup & usage guide)
├── SKILL.md                  # Agent workflow instructions & API rules
├── config.example.json       # Example duration defaults, ignore paths & repo mappings
├── config.json               # Your local config (gitignored, copied from the example)
├── .gitignore                # Ignores instances.json and config.json
├── instances.json            # Local PAT store (chmod 600, created by add-instance.js)
└── scripts/
    ├── add-instance.js       # Interactive PAT setup and verification
    ├── loglog.js             # LogLog /api/v1 CLI
    └── scan-sessions.js      # Claude Code / Antigravity session scanner
```
