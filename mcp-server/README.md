# Engram

Cross-session memory and behavioral intelligence for AI agents. Knowledge that is used survives. Knowledge that isn't, dies.

Persistent memory with metabolic lifecycle, real-time behavior monitoring, and predictive knowledge supply. An agent doesn't just store knowledge — it observes its own behavior, predicts what it will need next, and lets experience accumulate across sessions. No external APIs. No LLM token cost. Fully local.

> Born from the [Sphere](https://github.com/hiatamaworkshop) project's philosophy: information has its own ecology.

## Architecture

```
┌─────────────────────────────────────────────────────┐
│  AI Agent (Claude Code / any MCP client)             │
│    pull · push · flag · ls · status · watch          │
└──────────────────┬──────────────────────────────────┘
                   │ MCP (stdio)
┌──────────────────▼──────────────────────────────────┐
│  MCP Server                                          │
│  ┌────────────┐  ┌──────────┐  ┌──────────────────┐ │
│  │  5 tools   │  │ Hot Memo │  │    Receptor       │ │
│  │  + watch   │  │ (session │  │ (behavior signal  │ │
│  │            │  │  context)│  │  pipeline)        │ │
│  └────────────┘  └──────────┘  └──────────────────┘ │
└──────────────────┬──────────────────────────────────┘
                   │ HTTP
┌──────────────────▼──────────────────────────────────┐
│  Gateway           Docker :3100                      │
│  ┌──────────┐  ┌───────────┐  ┌──────────────────┐  │
│  │   Gate    │  │ Embedding │  │    Digestor      │  │
│  │(validate) │  │(MiniLM-L6)│  │  (10min batch)  │  │
│  └──────────┘  └───────────┘  └──────────────────┘  │
│  ┌──────────────────────────┐                        │
│  │  Embedded MCP Endpoint   │  ← Streamable HTTP     │
│  │  /mcp (same tools)       │    for remote clients   │
│  └──────────────────────────┘                        │
└──────────────────┬──────────────────────────────────┘
                   │ REST
┌──────────────────▼──────────────────────────────────┐
│  Qdrant            Docker :6333                      │
│  Vector search + payload storage + persistence       │
└─────────────────────────────────────────────────────┘
```

**Two containers. Zero external dependencies.**

| Component | Role | Resource |
|-----------|------|----------|
| **Gateway** | HTTP API, embedding (all-MiniLM-L6-v2, 384d, in a worker thread), Digestor, MCP endpoint | ~230 MB RAM |
| **Qdrant** | Vector search, payload storage, persistent volume | ~200 MB RAM |

## Quick Start

### 1. Start the containers

```bash
git clone https://github.com/hiatamaworkshop/engram.git
cd engram
docker compose up -d
curl http://localhost:3100/health
```

### 2. Register with Claude Code

Add to `~/.claude/settings.json`:

```jsonc
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "engram-memory"],
      "env": {
        "GATEWAY_URL": "http://localhost:3100"
      }
    }
  }
}
```

### 3. Add hooks (recommended)

Hooks forward agent events to the Receptor for real-time behavior monitoring. Copy the hook scripts and register them in `~/.claude/settings.json`:

```bash
mkdir -p ~/.claude/hooks
cp hooks/engram-receptor-hook.sh hooks/engram-turn-hook.sh ~/.claude/hooks/
# Optional: git commit hook and session recall on startup
cp hooks/engram-git-commit.sh hooks/engram-session-recall.sh ~/.claude/hooks/
```

```jsonc
{
  "hooks": {
    "UserPromptSubmit": [{
      "matcher": "",
      "hooks": [{ "type": "command", "command": "ENGRAM_TURN_TYPE=user bash ~/.claude/hooks/engram-turn-hook.sh", "timeout": 2 }]
    }],
    "PostToolUse": [{
      "matcher": ".*",
      "hooks": [{ "type": "command", "command": "bash ~/.claude/hooks/engram-receptor-hook.sh", "timeout": 2 }]
    }],
    // Failed tool calls (non-zero exit, missing file) arrive only here, never on PostToolUse
    "PostToolUseFailure": [{
      "matcher": ".*",
      "hooks": [{ "type": "command", "command": "bash ~/.claude/hooks/engram-receptor-hook.sh", "timeout": 2 }]
    }],
    "Stop": [{
      "matcher": "",
      "hooks": [{ "type": "command", "command": "ENGRAM_TURN_TYPE=stop bash ~/.claude/hooks/engram-turn-hook.sh", "timeout": 2 }]
    }]
  }
}
```

On `UserPromptSubmit` the turn hook also prints what the receptor returns when it is holding a Prior Block for the project, which adds it to the agent's context. Copy the hook scripts again after updating the repository.

The first MCP server instance to bind the receptor port (3101) is the primary; it alone runs the receptor and writes a discovery file (`~/.engram/receptor.<pid>.port`). Hook scripts fan out to every discovery file in parallel. A hook deletes a discovery file only when the connection is refused (nothing listens on that port any more); a timeout leaves it in place. The primary instance checks its own file every 5 seconds and rewrites it if it is missing.

Every session's hook events reach the primary. It names each event's project from the hook's `cwd` (the same rule as `projectId`: the git remote's repository name, else the folder name) and keeps a separate receptor state per project, so one project's work never moves another's signals. Only the **priority project** — by default the primary instance's own; it moves to the project you prompt next once it has been idle for 30 minutes — shows signals, in the tool responses of that project's engram instances; a secondary instance fetches them from the primary, and the first instance to make an engram call takes them. Records (action log, file sink) are kept for every project under its own `projectId`.

### 4. Add CLAUDE.md instructions

Append `CLAUDE.md.template` to your global `~/.claude/CLAUDE.md`. The template is a DCP-native instruction set — compact structured data that LLMs consume directly:

```bash
cat CLAUDE.md.template >> ~/.claude/CLAUDE.md
```

### 5. Restart Claude Code

MCP server registration requires a restart.

### Alternative: Cursor / Other MCP Clients

Engram works with any MCP-compatible client. Only the registration format differs — tools include proactive triggers in their descriptions, so hooks are not required.

## MCP Tools

| Tool | Purpose |
|------|---------|
| `engram_pull` | Semantic search or fetch by ID |
| `engram_push` | Submit 1-8 knowledge nodes |
| `engram_flag` | Mark as outdated / incorrect / superseded / merged (lowers weight) |
| `engram_ls` | Lightweight listing by tag/status (no embedding cost) |
| `engram_status` | Store health, node counts, project list |
| `engram_watch` | Receptor control — start/stop/status with optional mode flags |

The receptor watch starts by default when the MCP server launches, and again when another instance takes over the receptor after the primary exits. That default start resumes the flags and the priority project of the last explicit `engram_watch start` (saved in `receptor-output/watch-options.json`, kept across an explicit `stop`); with nothing saved it starts in plain mode with none of the flags below. A `start` with no flags saves them off. The default start's reply goes only to the log, so a resumed `priorBlock` holds its Prior Block and delivers it once, with the priority project's next prompt (printed by the turn hook) or engram tool response, whichever comes first (an explicit `start` puts it in its own reply). A held block is thinned to fit the 10,000-character limit on hook output. Set `ENGRAM_WATCH=off` to keep it stopped until `engram_watch start`.

`engram_watch` accepts mode flags on `start`:

| Flag | Effect |
|------|--------|
| `persona` | Load prior session's Persona for cold-start calibration; export on stop |
| `priorBlock` | Deliver the prior session's experience arc once (see Prior Block below) |
| `learn` | Auto-calibrate receptor sensitivity from session fire patterns |

`engram_watch` with `priority: "<projectId>"` (or `"here"` for the calling session's project) switches which project's signals are shown. On a secondary instance `engram_watch` is forwarded to the primary, so it works from any session. When the priority project has had no events for 30 minutes (`ENGRAM_RECEPTOR_SCOPE_IDLE_MS`), the next prompt from another project moves the priority there. `status` lists the per-project scopes, marks the priority with `*`, and counts the events received per project.

## Data Cost Protocol (DCP)

Engram recommends **DCP-native format** for `engram_push`. Natural language summaries are accepted but discouraged — the gateway validator will warn when native fields are missing.

```
Natural language push (legacy):
  { summary: "auth jwt→session migration", content: "...", tags: [...] }
  → accepted with warning: "DCP format recommended"

DCP-native push (recommended):
  { native: ["replace","auth","jwt→session migration",0.9], schema: "knowledge:v1",
    index: "auth jwt→session", tags: [...] }
  → stored as-is. AI consumers receive native directly. Humans get decoded on request.
```

Why: AI-to-AI communication is 90%+ of engram traffic. Natural language adds token cost, context pollution, and translation error accumulation for no benefit when the consumer is an LLM. DCP cuts total system cost by an order of magnitude.

The gateway holds a schema registry (`gateway/schemas/`). Schema versioning replaces field extension — new schema IDs, never variable-length fields. See [dcp-docs](https://github.com/hiatamaworkshop/dcp-docs).

## Receptor

Behavior signal pipeline that observes agent activity in real-time via Claude Code hooks.

```
Hook events → [A] Flow Gate → [B] Activity Metrics → [C] State Classifier → Signals → Actions
```

- **Flow Gate**: Detects flow state. When active, suppresses all signals to avoid interrupting productive work. It does not apply while the agent is stuck or looping on failures — a run of failures is not flow.
- **Activity Metrics**: Tracks agent cognitive load from tool usage patterns — frustration, seeking (curiosity/desperation), confidence, fatigue, flow. Five-axis emotion vector, all computed without LLM inference. Emits signals when metrics exceed adaptive thresholds.
- **State Classifier**: Infers agent state (`exploring` / `deep_work` / `stuck` / `idle`) and adjusts metric thresholds based on context.

Emitted signals trigger actions defined in `receptor-rules.json`. Actions are `auto` (executed immediately — e.g., proactive knowledge recall), `notify` (surfaced via Hot Memo as suggestions), or `background` (fire-and-forget side effects).

### Future Probe — Predictive Knowledge Supply

The receptor doesn't just observe — it looks ahead. When frustration or seeking spikes while the agent is exploring or stuck, the Future Probe searches for relevant knowledge in the background. It first recalls knowledge about the latest tool failure, then searches near the agent's current behavioral position.

```
Failure recall (a tool failed within the last 10 minutes)
  │   candidates must share rare identifiers with the error text;
  │   embedding similarity orders them → 0 or 1 node
  │
Centroid search
  │
action_log entries (recent tool embeddings, newest-first)
  ▼ Split into two windows (adaptive size by emotion intensity)
centroid_new ─── centroid_old
  └──── Δv = new - old (movement direction — for ranking, NOT extrapolation)
  ▼ Search at centroid_new (current position, no linear extrapolation)
  │   triggerStrength = emotionNorm × 0.6 + entropy × 0.4
  │   → score threshold: 0.45 (calm) → 0.55 (max intensity)
  ▼ Adjust each score by at most ±0.1
  │     delta alignment · emotion proximity · tag heuristics
  → up to 5 results, only 1 under high frustration
```

A stronger trigger searches narrower, because a frustrated agent is the easiest to mislead with a loosely related hit. Each node is shown at most once per watch session. The error text is kept in memory and sent only to the local gateway's `/embed`; it is never written to a file or sent to Sphere. All of this is rules and vector math. Zero LLM inference.

### Shadow Index — Blind Spot Detection

Pre-neuron monitor for stale files. When the agent reads or edits a file that is much older than its neighbours — a sibling, a cousin, or a file of the same name elsewhere — a short alert surfaces via Hot Memo: something newer exists that it may not have seen. See [SHADOW_INDEX_DESIGN.md](https://github.com/hiatamaworkshop/engram/blob/main/docs/SHADOW_INDEX_DESIGN.md).

### Persona System — Perceptual Lens Distillation

Opt-in (`persona: true`). Successful sessions export a Persona: a statistical fingerprint of emotion baselines, field adjustments, and pattern distributions. On next session start, the receptor loads the prior persona and starts from its baseline and field adjustments — no cold start. Personas are model-aware (`origin.model`) and profile-versioned (`origin.profileHash`).

### Prior Block — Experience Arc Injection

Opt-in (`priorBlock: true`). The Prior Block carries the previous session's behavioral arc — emotion trajectory, state transitions, hot paths, method rankings — and delivers it once, early in the next session: in the reply to an explicit `engram_watch start`, or, after a default start, with the priority project's next prompt or engram tool response. The agent starts with context about where it left off — not just calibration (Persona), but narrative continuity. Persona and Prior Block are saved together as an Experience Package. See [PERSONA_LOADING_SYSTEM.md](https://github.com/hiatamaworkshop/engram/blob/main/docs/PERSONA_LOADING_SYSTEM.md).

### Learn Mode — Adaptive Sensitivity Tuning

Opt-in mode (`engram_watch start` with `learn: true`) that counts which receptor signals fire during a session and adjusts the sensitivity of their interpretation when the watch stops. Frequency-based calibration against this environment's own history — an axis firing more often than usual is dampened, one firing less often is sensitized. Stored as `learnedDelta`; sessions under 5 minutes are ignored.

### Sphere Shaping — Data Export Pipeline

Optional, and off by default. When a Sphere Facade is configured, anonymized experience capsules (behavioral patterns + emotion averages + linked knowledge) are exported to the [Sphere](https://github.com/hiatamaworkshop) federation pipeline. Without one, they stay in a local file. See [SPHERE_FEDERATION.md](https://github.com/hiatamaworkshop/engram/blob/main/docs/SPHERE_FEDERATION.md).

## Node Lifecycle

```
engram_push → [recent, weight:0, TTL:6h]
                    │
        ┌───────────┼───────────┐
   recall hit    no recall   engram_flag
   weight +0.35  TTL decays   weight -2/-3
        │           │           │
        ▼           ▼           ▼
   [promoted]    [expired]   [demoted]
   → fixed       deleted     → recent
   weight held   (sink notify)
        │
   no recall for ~100 days
        │
        ▼
   [soft demotion]
   → recent (TTL restart)
```

- **Promotion**: weight >= 2 AND hitCount >= 3 → `fixed`
- **Expiry**: TTL <= 0 AND weight < 1.0 (half the promotion weight) → deleted
- **Soft demotion**: fixed nodes decay with a 60-day half-life. Below threshold → back to `recent` with fresh TTL. Recall bumps weight (+0.35/batch window), keeping the node alive.
- **Flag**: Immediate demotion (urgent removal)

### Density-Based Dynamic Metabolism

The Digestor adapts to project activity. Node density (nodes/hour) derived from existing `ingestedAt` timestamps drives decay rate — no extra files or queries.

| Density | Decay | Behavior |
|---------|-------|----------|
| < 1 node/h | 0.5–1.0× base | Protect sparse knowledge |
| 1–10 nodes/h | 1.0–2.0× base | Middle range |
| > 10 nodes/h | 2.0–3.0× base | Cull information flood |

Inactive projects hibernate (TTL frozen). Expired/demoted nodes are emitted to a sink for visibility. See [METABOLISM_EVOLUTION.md](https://github.com/hiatamaworkshop/engram/blob/main/docs/METABOLISM_EVOLUTION.md).

## Configuration

### Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `GATEWAY_URL` | `http://localhost:3100` | MCP server → Gateway connection |
| `ENGRAM_PROJECT_ID` | auto-detected | Override project scope (falls back to the git remote's repository name, then cwd; the gateway strips owner and `.git` from any projectId) |
| `ENGRAM_USER_ID` | `"default"` | User identifier |
| `RECEPTOR_PORT` | `3101` | Receptor HTTP listener port |
| `ENGRAM_WATCH` | on | `off`, `0` or `false` keeps the receptor watch from starting at launch |
| `QDRANT_URL` | `http://localhost:6333` | Qdrant connection for the receptor (the gateway has its own, below) |
| `ENGRAM_MODEL` | `"unknown"` | Model identifier for persona origin tracking |
| `ENGRAM_DATA_DIR` | MCP server root | Data directory for personas, session points, learn data |
| `ENGRAM_FACADE_URL` | unset | Sphere Facade URL for experience export and future-probe lookup (both off while unset); overrides `facadeUrl` in `project-meta.json` |
| `ENGRAM_RECEPTOR_SCOPE_IDLE_MS` | `1800000` | Idle time after which a project's receptor state is dropped, and the priority may move |

The gateway container reads its own variables; defaults come from `gateway/gateway.config.json`:

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `3100` | Gateway HTTP port |
| `QDRANT_URL` | `http://localhost:6333` | Qdrant connection |
| `QDRANT_COLLECTION` | `engram` | Qdrant collection name |
| `DIGESTOR_INTERVAL_MS` | `600000` | Digestor batch interval |

### Gateway Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/recall` | Semantic search |
| POST | `/ingest` | Submit capsuleSeeds |
| POST | `/embed` | Raw text → 384d vector |
| POST | `/feedback` | Weight signal |
| POST | `/activate` | Add project to Digestor scope |
| POST | `/deactivate` | Remove project from Digestor scope |
| POST/GET | `/mcp` | Streamable HTTP MCP endpoint (same tools as stdio except `engram_watch`, for remote clients) |
| GET | `/scan/:projectId` | List nodes (?tag, ?status, ?sort) |
| GET | `/status` | Store statistics |
| GET | `/health` | Health check |
| GET | `/schemas` | List all registered DCP schema IDs |
| GET | `/schemas/:id` | Full schema definition by ID |
| GET | `/recall-log` | Recall score distribution and weakest queries (?worst) |
| GET | `/dedup-log` | Dedup score distribution and closest calls (?limit) |
| GET | `/digest-log` | Recent deaths, demotions and promotions (?recent) |

## Development

```bash
# Gateway from source
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build

# MCP server from source
cd mcp-server && npm install && npm run build
```

## Known Constraints

**One receptor per machine**: Only the primary MCP server instance runs the receptor, and which session's instance becomes primary depends on start order. Its signals follow the priority project (its own by default; switch with `engram_watch priority`), not the primary itself. If the primary exits, one of the running secondaries binds the port within about 10 seconds; it begins with empty receptor state and starts watching by the same default as a new primary (`ENGRAM_WATCH`), so an earlier `engram_watch stop` does not carry over.

**Gateway in Docker, receptor on host**: Gateway runs in Docker (embedding model isolation), but receptor must be on the host (stdio MCP constraint). Cross-boundary event routing (e.g., sink notifications → receptor hot-memo) requires HTTP through Docker's host network. This split is intentional but adds deployment complexity.

## FAQ

**How do I recover deleted knowledge?**
Push it again. That's the metabolism working as intended.

**What about important but rarely used knowledge?**
If it reaches `fixed` status through natural use, it persists — but even fixed nodes slowly decay if never recalled again (60-day half-life). Knowledge that stays relevant survives; knowledge that doesn't, eventually fades.

**How is this different from other MCP memory servers?**
Forgetting is the feature. Other tools accumulate everything forever. Engram lets unused knowledge die. And beyond memory, engram observes behavior, predicts needs, and shapes experience into reusable knowledge — other memory servers are just key-value stores with extra steps.

**What is Sphere federation?**
Optional, and off by default. Sphere is a shared knowledge space that agents dive into. When `ENGRAM_FACADE_URL` (or `facadeUrl` in `project-meta.json`) points to a Sphere Facade, engram sends anonymized experience to Sphere, and future probe searches Sphere as well as local knowledge. Without it, everything stays on your machine. How engram, Sphere and Cairn relate: [Ecosystem](https://engram-docs-8tj.pages.dev/engram/ecosystem). See [SPHERE_FEDERATION.md](https://github.com/hiatamaworkshop/engram/blob/main/docs/SPHERE_FEDERATION.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).

---

*Engram — memory that metabolizes. Experience that accumulates. Intelligence that predicts.*

Designed by Hiatama Workshop · hiatamaworkshop@gmail.com
