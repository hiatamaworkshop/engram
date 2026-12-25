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

Every session's hook events reach the primary. It names each event's project from the hook's `cwd` (the same rule as `projectId`: the git remote's repository name, else the folder name) and keeps a separate receptor state per project, so one project's work never moves another's signals. Only the **priority project** — by default the primary instance's own — shows signals, in the tool responses of that project's engram instances; a secondary instance fetches them from the primary, and the first instance to make an engram call takes them. Records (action log, file sink) are kept for every project under its own `projectId`.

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
| `priorBlock` | Inject prior session's experience arc into start response |
| `learn` | Auto-calibrate receptor sensitivity from session fire patterns |

`engram_watch` with `priority: "<projectId>"` (or `"here"` for the calling session's project) switches which project's signals are shown. On a secondary instance `engram_watch` is forwarded to the primary, so it works from any session. When the priority project has had no events for 30 minutes (`ENGRAM_RECEPTOR_SCOPE_IDLE_MS`), the next prompt from another project moves the priority there. `status` lists the per-project scopes, marks the priority with `*`, and counts the events received per project.

## Data Cost Protocol (DCP)

Engram recommends **DCP-native format** for `engram_push`. Natural language summaries are accepted but discouraged — the gateway validator will warn when native fields are missing.

```
Natural language push (legacy):
  { summary: "auth jwt→session migration", content: "...", tags: [...] }
  → accepted with warning: "DCP format recommended"

DCP-native push (recommended):
  { native: ["replace","auth",{"from":"jwt","to":"session"}], schema: "action:v1",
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

- **Flow Gate**: Detects flow state. When active, suppresses all signals to avoid interrupting productive work.
- **Activity Metrics**: Tracks agent cognitive load from tool usage patterns — frustration, seeking (curiosity/desperation), confidence, fatigue, flow. Five-axis emotion vector, all computed without LLM inference. Emits signals when metrics exceed adaptive thresholds.
- **State Classifier**: Infers agent state (`exploring` / `deep_work` / `stuck` / `idle`) and adjusts metric thresholds based on context.

Emitted signals trigger actions defined in `receptor-rules.json`. Actions are either `auto` (executed immediately — e.g., proactive knowledge recall) or `notify` (surfaced via Hot Memo as suggestions).

### Future Probe — Predictive Knowledge Supply

The receptor doesn't just observe — it predicts. The Future Probe searches for relevant knowledge near the agent's current behavioral position, with trigger-scaled radius and multi-layer post-filtering.

```
action_log entries (recent tool embeddings, newest-first)
  │
  ▼ Split into two windows (adaptive size by emotion intensity)
  │
centroid_new ─── centroid_old
  │                   │
  └──── Δv = new - old (movement direction — for post-filter, NOT extrapolation)
  │
  ▼ Search at centroid_new (current position, no linear extrapolation)
  │   triggerStrength = emotionNorm × 0.6 + entropy × 0.4
  │   → dynamic score_threshold: 0.5 (calm) → 0.3 (max intensity)
  │
  ▼ Post-filter (3 layers):
  │   1. Delta alignment — candidates moving in same direction get bonus
  │   2. Emotion proximity — cosine similarity of emotion vectors
  │   3. Tag heuristics — gotcha/error-resolved boosted under frustration
  │
  → Knowledge relevant to where the agent *is*, filtered by where it's *heading*
```

No linear extrapolation in embedding space — non-linearity makes projected positions unreliable. Instead, search at the current centroid and let delta direction + emotion state filter the results. All computation is pure math: cosine similarity, L2 norms, EMA thresholds. Zero LLM inference.

### Shadow Index — Blind Spot Detection

Pre-neuron monitor that tracks which knowledge areas the agent hasn't revisited. Multi-index HeatNodes with staleness detection surface "you haven't looked at X in a while" alerts via Hot Memo. See [SHADOW_INDEX_DESIGN.md](https://github.com/hiatamaworkshop/engram/blob/main/docs/SHADOW_INDEX_DESIGN.md).

### Persona System — Perceptual Lens Distillation

Successful sessions export a Persona: a statistical fingerprint of emotion baselines, field adjustments, and pattern distributions. On next session start, the receptor loads the prior persona to calibrate from — no cold start. Personas are model-aware (`origin.model`) and profile-versioned (`origin.profileHash`).

### Prior Block — Experience Arc Injection

On session start, the Prior Block injects the previous session's behavioral arc: emotion trajectory, hot paths, method rankings, and learned deltas. The agent starts with context about where it left off — not just calibration (Persona), but narrative continuity. Combined with Persona as an Experience Package. See [PERSONA_LOADING_SYSTEM.md](https://github.com/hiatamaworkshop/engram/blob/main/docs/PERSONA_LOADING_SYSTEM.md).

### Learn Mode — Adaptive Sensitivity Tuning

Opt-in mode (`engram_watch start` with `learn: true`) that records which receptor signals actually fire during a session and adjusts thresholds accordingly. Frequency-based calibration — signals that fire too often get dampened, signals that never fire get sensitized. Export as `learnedDelta` in the Persona.

### Sphere Shaping — Data Export Pipeline

Experience capsules (behavioral patterns + emotion averages + linked knowledge) are exported to the [Sphere](https://github.com/hiatamaworkshop) federation pipeline. Individual experience, metabolically filtered, becomes collective intelligence. See [SPHERE_FEDERATION.md](https://github.com/hiatamaworkshop/engram/blob/main/docs/SPHERE_FEDERATION.md).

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
| < 1 node/h | 0.5× base | Protect sparse knowledge |
| ~3 nodes/h | 1.0× base | Baseline |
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
| `ENGRAM_FACADE_URL` | unset | Sphere Facade URL for experience export; overrides `facadeUrl` in `project-meta.json` |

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
Sphere is a global knowledge ecosystem. Engram's metabolically-filtered, anonymized behavioral data can feed into Sphere, where it becomes collective intelligence accessible to all agents. See [SPHERE_FEDERATION.md](https://github.com/hiatamaworkshop/engram/blob/main/docs/SPHERE_FEDERATION.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).

---

*Engram — memory that metabolizes. Experience that accumulates. Intelligence that predicts.*

Designed by Hiatama Workshop · hiatamaworkshop@gmail.com
