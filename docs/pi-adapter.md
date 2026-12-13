# Pi agent

Fitz pins `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` 1.0.0 behind the
`@fitz/agent-core` runtime contract.
Desktop agent runs use Pi by default. Set `FITZ_AGENT_RUNTIME=direct` only when a raw completion
path is needed for diagnostics. Pi receives the selected Fitz route as an OpenAI-compatible model,
so model lifecycle and routing remain owned by Fitz while Pi owns the coding-agent loop.

## One place: `packages/agent-pi`

All Fitz-owned Pi code lives in `packages/agent-pi`. Its main components are:

- `PiAgentRuntime` (`pi-agent-runtime.ts`) — the `@fitz/agent-core` runtime adapter. It builds the
  SDK session (restricted tool allowlist, Fitz system instructions, extension loading, and tool
  approval gating), translates Pi events into the Fitz run protocol, forwards
  steering messages, and propagates cancellation and failures.
- `PiDelegationPolicy` (`pi-delegation-policy.ts`) — internal per-run delegation state for required
  local/Fast-worker fan-out, Smart concurrent-peer admission, delegated tool budgets, retry
  enforcement, and pre-fan-out output suppression. The runtime's approval paths share this one
  policy instance.
- `PiPackageService` (`pi-packages.ts`) — the registry-backed extension manager. Fitz owns the
  extension layout: `{agentDir}/extensions/registry.json` plus one directory per enabled package.
  Upstream Pi's `npm/` + `settings.json` layout and auto-discovery are disabled (`noExtensions`), so
  the registry is the single source of truth for user-installed packages. The pinned
  `pi-web-access` dependency is excluded because Fitz loads it as a shipped core capability.
- `PI_SDK_VERSION` — the pinned SDK version, for diagnostics.

`apps/host` is only a thin wiring layer: it constructs `PiAgentRuntime` with the resolved runtime
paths and the store-backed tool approval gate. `apps/host` has no Pi logic of its own.

Worker capacity comes from the runtime allocation policy and the loaded engine's reported capacity.
It is never persisted in a recipe. Workers are not named or assigned persistent roles. For each
`subagent` call, the main agent selects a role identifier;
the host resolves it from the global versioned SQLite role registry and creates the child with that
definition's system instructions, access mode, tool-call budget, output limit, and output contract.
The exact role definition is snapshotted in the durable child request. Pi enforces that snapshot's
tool budget, and delegated children are not given the delegation tool.

## Sessions and the store

Pi sessions themselves are in-memory by design (`SessionManager.inMemory`): the canonical record of
every conversation is the host SQLite store (`transcript_entries`), not Pi's on-disk session store.
`Fitz` therefore is the single source of truth for conversation history.

Each run uses an in-memory Pi session rooted at the selected project's folder and enables Pi's read,
bash, edit, write, grep, find, and ls tools, the Fitz-core web suite (`web_search`, `source_check`,
`fetch_content`, and `get_search_content`), and user registry extension tools. The web implementation
is a pinned application dependency loaded from `@fitz/agent-pi`; it is not installed, disabled,
updated, or removed through the Plugins extension registry. Tool definitions and streamed tool calls
pass through the Fitz OpenAI gateway to the selected engine. Pi tool lifecycle events return through
the native run protocol. Cancellation propagates to `AgentSession.abort()`, and the session is
disposed after completion or failure.

Tool discovery stays dormant while a run has 20 or fewer registered tools. Above that threshold,
the model initially sees only Pi's seven native tools, `web_search`, required planning/delegation
controls, model-only extension controls, and Pi's official `tool_search`, loaded explicitly through
`createToolSearchExtension()`. Optional direct tools use `exposure: "deferred"`; Pi ranks their local
metadata with BM25 and activates matches in the same session for the next model turn. Fitz owns only
the threshold and initial selection. Execution still passes through the ordinary Fitz policy,
approval, and workspace-lease boundaries, and mutating definitions are marked sequential before
discovery can activate them. Explicit per-run tool allowlists bypass discovery and remain exact.
Extension-authored hidden and model-only restrictions are preserved.

Pi's `SessionManager` is authoritative for each run's provider context. Fitz seeds history through
it and uses append-only context edits to omit rejected drafts or withhold provisional answer text,
preserving the raw Pi history for diagnostics. These in-memory records do not replace the host's
canonical SQLite transcript. Deferred-tool activation is local to the run and is selected afresh
on the next run. Pi Durable is not part of this adapter.

The current session's history is injected automatically by the context manager. Core agent tools
are intentionally session-local; earlier conversations remain available through the owner-scoped
workspace and HTTP query surfaces rather than through an agent tool.

## Data locations

All mutable Fitz data derives from one data root (`FITZ_DATA_ROOT`, default
`%LOCALAPPDATA%\Fitz Harness` on Windows): the database lives at `{root}/database/fitz.db`, Pi packages
at `{root}/pi`, logs at `{root}/logs`, and cache at `{root}/cache`. Narrow overrides
(`FITZ_PI_AGENT_DIR`, `FITZ_LOGS_DIR`, `FITZ_CACHE_DIR`) remain available for packaging and tests.

Development uses a repo-contained root: `pnpm dev` sets `FITZ_DATA_ROOT=<repo>/data`, keeping the
packaged app's per-user data untouched. The legacy `data/fitz-ninfer.db` store was migrated into the
unified layout once; that migration tooling has since been removed.

The Plugins workspace searches the public npm `pi-package` catalog and lets administrators install,
update, enable, disable, or remove extensions and skills. Fitz-core packages are excluded from that
catalog and installed list. The Built-in tab inventories Fitz-owned tools, including dormant
threshold-gated tools, without presenting Pi-native backend overrides such as Bash as duplicate
capabilities. Extension tools join the normal tool allowlist and remain subject to Fitz Full access,
Ask first, and Read only enforcement.

`FITZ_AGENT_CWD` can force a fixed working folder, and `FITZ_AGENT_BASE_URL` can override the local
gateway URL. Normal desktop use needs neither override.
