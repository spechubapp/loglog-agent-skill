---
name: loglog
description: >
  Review recent Claude Code and Antigravity sessions, match work to LogLog
  contracts and tasks, and log, list, edit, or delete time entries via the
  LogLog /api/v1 API. Use when the user asks to log time, track time, review
  sessions for time entries, check logged hours, or manage entries in LogLog.
---

# LogLog Time Tracking

Helps review recent work sessions (Claude Code and Antigravity), deduplicate
against existing LogLog entries, and safely create time entries via the LogLog
`/api/v1` JSON API.

## Setup and Credentials

Requires **Node.js 18+** (built-in `fetch`, zero external dependencies — no `npm install` needed).

Named instances are stored in gitignored `instances.json` (`chmod 600`) inside
this skill directory. Scripts resolve the instance in this order:

1. `--instance <name>` flag (looks up `<name>` in `instances.json`)
2. `LOGLOG_URL` + `LOGLOG_PAT` environment variables (when both are set)
3. `LOGLOG_INSTANCE` environment variable (looks up in `instances.json`)
4. `default` instance in `instances.json`

**Never ask the user to paste a PAT in chat** (unless they explicitly offer a
disposable token). To add or update an instance, ask the user to run this in
their own terminal:

```bash
~/.agents/skills/loglog/scripts/add-instance.js
```

Tokens are created in LogLog under **Account → Access tokens**
(`/account/access-tokens`) and begin with `llg_pat_`.

## Regular Time-Logging Workflow

Follow these steps whenever the user asks to review sessions and log time:

### 1. Inspect Current LogLog State (Read-Only)

Run the read-only CLI commands to load the user's identity, open contracts and
tasks, and existing entries for the date range (default: since the day after the
user's most recent logged entry, or the requested `--since` date):

```bash
~/.agents/skills/loglog/scripts/loglog.js me
~/.agents/skills/loglog/scripts/loglog.js contracts --with-tasks
~/.agents/skills/loglog/scripts/loglog.js entries --mine --from YYYY-MM-DD --to YYYY-MM-DD
```

Note any dates/contracts that already have entries so you never double-log them.

### 2. Scan Work Sessions

Scan Claude Code sessions (`~/.claude/projects/*/*.jsonl`):

```bash
~/.agents/skills/loglog/scripts/scan-sessions.js --since YYYY-MM-DD [--until YYYY-MM-DD] [--scale 1.0]
```

When running inside **Antigravity (`agy`)**, also check recent Antigravity
conversations via `ConversationService/ListConversations` (if a
conversations-listing tool or skill is available; export its JSON and pass it
with `--agy-json <file>`). For any conversation spanning more than ~30 minutes or
multiple days, inspect its transcript (`transcript.jsonl`) for actual active
`USER_INPUT` / tool timestamps rather than using `updateTime - createTime`, and
merge overlapping intervals with Claude Code sessions so parallel work (e.g., an
`agy` code review running alongside a Claude Code session) is never
double-counted.

### 3. Map Repos to Contracts and Tasks

- Use `config.json` (`repoMappings`, `ignorePaths`, `idleGapMinutes`,
  `durationScale`, `roundIncrementHours`) together with the live
  `contracts --with-tasks` output to assign each entry's `contractId` and
  `taskId`. If `config.json` does not exist, suggest the user copy
  `config.example.json` to `config.json` and add their own repo mappings.
- Separate workstation/personal sessions (e.g., `dotfiles`, home-dir Wi-Fi or
  Bluetooth troubleshooting) into a brief **Excluded** note rather than
  proposing them as billable/project entries.
- **Missing tasks:** The LogLog `/api/v1` API is **read-only for tasks** (it has
  no `POST /tasks` endpoint). If a desired task does not exist on a contract,
  flag it explicitly and link to `/contracts/<contractId>/tasks` so the user can
  create it in the web UI first (or confirm logging with `taskId: null`).

### 4. Present Confirmation Table (Mandatory Before Any Write)

**Never run `create`, `create-batch`, `edit`, or `delete` without explicit user
approval.** Before writing, present all proposed entries in a Markdown table
grouped by day, with:

- Columns: `Project | Hours | Task | Description`
- Day headers, visual borders between days, a **Subtotal** row per day, and a
  **Total** row with per-contract breakdown.
- A brief list of skipped entries (already logged in LogLog) and excluded
  personal/workstation sessions.

### 5. Create and Verify

Once the user approves:

1. Write the approved payloads to a temporary JSON file (array of
   `TimeEntryCreate` objects) and run:
   ```bash
   ~/.agents/skills/loglog/scripts/loglog.js create-batch /tmp/loglog-entries.json
   ```
   (Or `./scripts/loglog.js create ...` for a single entry.)
2. Verify every entry returns `201 Created`, then read back the range:
   ```bash
   ~/.agents/skills/loglog/scripts/loglog.js entries --mine --from YYYY-MM-DD --to YYYY-MM-DD
   ```
   Confirm the total count and hours per contract match the approved plan, then
   remove the temporary batch JSON file.

## CLI Reference (`scripts/loglog.js`)

All commands accept `--instance <name>` and `--json`.

| Command | Endpoint | Purpose |
| :--- | :--- | :--- |
| `me` | `GET /api/v1/me` | Show authenticated user and role |
| `contracts [--include-closed] [--with-tasks]` | `GET /api/v1/contracts` | List contracts (and open tasks with `--with-tasks`) |
| `tasks <contractId> [--include-closed]` | `GET /api/v1/contracts/{id}/tasks` | List tasks for a contract |
| `entries [--from] [--to] [--contract] [--task] [--user] [--mine]` | `GET /api/v1/time-entries` | List time entries (paginated automatically) |
| `create --contract <id> [--task <id>] --date YYYY-MM-DD --hours N [--notes "..."]` | `POST /api/v1/time-entries` | Create one time entry |
| `create-batch <file.json>` | `POST /api/v1/time-entries` | Validate and create multiple entries sequentially |
| `edit <id> [--contract] [--task <id\|null>] [--date] [--hours] [--notes]` | `PATCH /api/v1/time-entries/{id}` | Edit an existing time entry |
| `delete <id>` | `DELETE /api/v1/time-entries/{id}` | Delete a time entry |

## API Constraints (`/api/v1`)

- **Strict JSON (`additionalProperties: false`)**: Only `contractId`, `taskId`,
  `date`, `hours`, and `notes` are accepted on `TimeEntryCreate` /
  `TimeEntryEdit`.
- **`hours`**: JSON number `> 0`, in `0.25` increments.
- **`date`**: `YYYY-MM-DD`. Returns `409 Conflict` if the contract already has a
  `draft` or `sent` invoice for that month.
- **`notes`**: String (omit or pass `""` if empty; never pass `null`).
- **`taskId`**: Open task UUID belonging to `contractId`, or `null` / omitted.
- **Tasks are read-only**: New tasks must be created in the LogLog web UI.
