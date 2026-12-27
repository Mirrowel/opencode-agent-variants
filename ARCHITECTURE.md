# Architecture

## Pattern Overview

**Overall:** OpenCode plugin with server-side hook routing and TUI wizard UI

**Key Characteristics:**
- Dual-host support: one package serves both OpenCode v1 and v2 — `dist/server.js` and `dist/tui.js` each default-export `{ id, server/tui (v1 factory), setup (v2 setup) }`; v1's loader reads only the legacy key, v2's loader reads only `setup`, and both ignore the excess key
- v1 TUI self-wiring: the v1 server plugin mirrors its own registration into a same-level `tui.json` when a matching TUI entry is absent, correcting stale mirrors and duplicates so the wizard command loads; it stands down entirely when Config Studio is registered anywhere
- Dual-entry plugin architecture: server hooks for runtime routing + TUI for configuration
- Sidecar config file (`agent-variants.jsonc`) separate from OpenCode's own config
- Layered sidecar: read wherever OpenCode reads its own config for the opened folder (the global file, then the project's own files on top, in v2's file order on both hosts) and combined with v2's overlay rule: objects key by key, `options` and the settings blocks whole, lists replaced, removal by `disable`
- Markerless route correlation by default: child sessions are matched through OpenCode task metadata (`sessionId`) and task call IDs with fail-closed semantics (no fingerprint heuristics); legacy prompt markers are an opt-in debug fallback (v1 only — v2 routing is structural and needs no correlation)
- Hot-reload boundary: runtime fields (model, prompt, temperature) apply per-call; structural fields (description, color, name) require restart on v1 — on v2, a sidecar directory watcher triggers `ctx.agent.reload()`, so structural changes apply live
- Conditional profile overlays: named profiles patch hot-reload fields only, activated automatically by the primary session's model (last-match-wins) or manually pinned via `routing.activeProfile`; overlays stack on top of the global default per task call with no restart
- Two-phase model validation: shape (`provider/model` format) checks run synchronously at startup; provider/model existence checks run asynchronously once OpenCode's merged provider catalog is available, with diagnostic toasts delivered through a retry-capable queue
- Automatic config backups with patch-chain reversal on every save
- Internal-only routing metadata: route state stays in memory and task `state.metadata`; legacy markers and residual artifacts are stripped from model-visible output; stored task parts are auto-repaired when needed, but a repair only ever rewrites a completed snapshot — a running or unknown-status part is never reverted
- Base-only parent disable: a sidecar `disable_base` flag (or a config-hidden parent that has at least one enabled variant) marks the parent `hidden` and keeps it registered so variants stay callable; the flag does not remove the parent from the task list (opencode 1.19.6's task tool ignores `hidden`, which only affects the TUI switcher and "Agent not found" hints), so the before-hook is what enforces the disable: fresh direct calls fail with the enabled-variant list, resumes may only continue tasks that ran the base, and variant copies strip any inherited `hidden`; with `default_variant` set, a call typed as the base resolves to that variant instead, for direct calls and (once the task id is validated) for resumes
- Continuation task-id validation: `task_id` (v1) and `sessionID` (v2) resumes are validated before routing — an unresolvable id is a hard error carrying a typo-corrected id (tiered fuzzy/prefix-aligned match) and the session's recent subagent list instead of silently degrading to a fresh task, and a session owned by a different parent is rejected too (v2 core's bare bogus-id error is pre-empted)
- Variant-key resume matching: a guarded continuation may flip the parent agent only when the variant key matches (`explore-seek` <-> `general-seek`); cross-key resumes are rejected with the counterpart alias, a base resume of a variant child offers the requested parent's same-key variant, and children without reachable metadata fail open

## Layers

**Server Plugin (Hook Layer):**
- Purpose: Intercepts OpenCode lifecycle hooks to inject agent variants into the task tool and route model/parameter overrides
- Location: `src/index.ts`
- Contains: Plugin factory, route assembly, metadata/optional-marker session correlation, task-id validation with typo/prefix suggestions, variant-key resume matching, base-only disable rejection, request patching, chat history sanitization
- Depends on: `src/config.ts` for config loading, validation, and model resolution
- Used by: OpenCode runtime via `src/server.ts` entry point

**TUI Self-Wiring (v1):**
- Purpose: Ensures the wizard command loads when agent-variants is registered as a server plugin without a matching TUI registration
- Location: `src/selfwire.ts`
- Contains: `ensureTuiRegistration()` mirrors the standalone server registration into `tui.json` at the same config level (global → global, project → project), recognizing any agent-variants checkout (`isAgentVariantsSpec()`), preferring local checkouts over npm installs, removing stale mirrors, and deduping duplicates; writes atomically with timestamped backups under `~/.config/opencode/agent-variants/selfwire-backups`
- Depends on: `src/selfwire-core.ts` (the shared self-wire logic; this layer only names the plugin), `node:url`
- Used by: the v1 plugin factory in `src/index.ts`; skipped entirely when Config Studio is registered anywhere (it embeds the wizard), and never imported by the v2 setup (v2 auto-discovers `./tui` from server-declared plugins)

**OpenCode v2 Server Layer:**
- Purpose: Same routing semantics on OpenCode v2, mapped onto its replayable agent transforms and request hooks
- Location: `src/v2-server.ts` (setup) and `src/v2-types.ts` (hand-written minimal context types — the v2 SDK is beta and v2 modules must not import `@opencode-ai/plugin` at runtime)
- Contains: `assembleV2Agents()` registers every variant alias as a REAL agent (a full copy of its parent — model/variant, composed system prompt for static-system parents, description guidance, inherited permissions/steps/request block); profiles get hidden per-model clones (`av:<alias>@<profile>` / `av:<parent>@<profile>`) selected by a `tool.execute.before` `input.agent` rewrite keyed on the active profile (manual pin, else the root primary session's model via `ctx.session.get` parentID walk); request parameters (temperature/top_p/provider options) are applied per request through the `session.context` hook (v2's `agent.request` is currently inert on the wire) keyed by the executing agent id; `tool.execute.after` stamps `agentVariants` metadata; hidden-base parents are hidden and their fresh direct calls are rejected in the same before-hook with the enabled-variant list, unknown-id continuations are pre-empted with the enriched suggestion message, and variant-key resume matching flips or rejects the parent (`v2ResumeViolation()` / `v2CounterpartAlias()`) before v2 core's bare bogus-id error can surface; a parent-directory file watcher triggers a debounced `ctx.agent.reload()` so sidecar edits apply live
- Depends on: `src/config.ts` (shared pure helpers; v1 parity via `composeVariantPatch` = the v1 `liveRoute` overlay order)
- Used by: `src/server.ts` (v2 `setup` export) and Config Studio's embedded v2 composition

**OpenCode v2 TUI Layer:**
- Purpose: Runs the unchanged wizard on the v2 TUI runtime
- Location: `src/v2-tui.ts` (adapter + setup) and `src/tui-host.ts` (the bounded host-agnostic `TuiHostApi` interface the wizard is typed against — v1 api instances satisfy it structurally)
- Contains: promise-dialog bridging (v1 component-style dialogs over v2's promise dialogs, with esc settling through the enclosing `dialog.replace` onClose), sync kv mirror over v2 storage, reactive keymap layers with signal-based disposal, theme token mapping, live state mirrors (agents from the v2 data store with hidden agents excluded, providers composed from provider+model stores), palette/slash command registration (`group` from the shared category join), and TUI-side startup diagnostics toasts (v2 has no server-side toast API)
- Depends on: `src/config.ts`, `src/palette-category.ts`, `src/wizard.tsx`, `solid-js`
- Used by: `src/tui.tsx` (v2 `setup` export)

**Config & Schema Layer:**
- Purpose: Defines Zod schemas for sidecar config, backup journal, and patches; loads/saves JSONC config; validates model references
- Location: `src/config.ts`
- Contains: Zod schemas (`SidecarConfig` with per-agent `disable` / `disable_base` flags and the `taskValidation` tuning block, `Patch`, `Variant`, `ModelShortcut`, `Profile`, `ProfilePatch`, `BackupJournal`), config I/O, model catalog builder, diagnostics engine (including base-only disable reachability warnings), template rendering, selection presets, profile overlay resolution and lens helpers, and the unknown-task-id suggestion builder (`buildUnknownTaskIdMessage()`, `levenshteinWithin()`)
- Depends on: `zod`, `jsonc-parser` (through `src/jsonc-edit.ts`), `src/config-layers.ts`, `node:crypto`, `node:fs`, `node:path`
- Used by: `src/index.ts`, `src/v2-server.ts`, `src/v2-tui.ts`, `src/tui.tsx`, and `src/wizard.tsx`

**TUI Plugin (Wizard UI):**
- Purpose: Interactive terminal UI for creating, editing, and managing agent variants, model presets, and profiles
- Location: `src/tui.tsx` (thin plugin entry) and `src/wizard.tsx` (wizard library)
- Contains: `tui.tsx` registers the palette/slash command and bootstraps the wizard with standalone save behavior; `wizard.tsx` holds every dialog, flow, and screen (menus, field editors, profile editing lens, backup browser, diagnostics viewer, selection preset picker, parent disable submenu with full vs base-only choice, task-id suggestion settings screen) plus embed-facing exports (`mainMenu`, `WizardHost`, `FieldListDialog`, `THEME_COLORS`, `agentMode`, `generatedAliasSet`); `src/palette-category.ts` provides a process-wide palette category registry so sibling Mirrowel plugins render one combined palette section
- Depends on: `src/config.ts`, `src/palette-category.ts`, `@opencode-ai/plugin/tui`, `@opentui/solid`, `solid-js`
- Used by: OpenCode TUI runtime via the compiled `dist/tui.js` target of the `"tui"` export in `package.json`; the `"wizard"` export (`dist/wizard.js`) is consumed by embedding hosts (e.g. Config Studio) that drive the flows with their own `TuiPluginApi` and stage saves through `WizardHost`

**Build Output:**
- Purpose: Compiled JavaScript and type declarations for distribution
- Location: `dist/`
- Contains: `index.js`, `server.js`, `v2-server.js`, `config.js`, `palette-category.js`, `selfwire.js`, `tui.js`, `wizard.js`, `tui-host.js`, `v2-tui.js`, `v2-types.js` and matching `.d.ts` declarations
- Depends on: TypeScript compilation from `src/`, followed by a Bun/OpenTUI Solid compilation pass for both `src/tui.tsx` and `src/wizard.tsx` (each gets its own reactive bundle); OpenTUI and Solid remain external host-provided runtime imports
- Used by: npm package consumers

## Data Flow

**Config Assembly (Startup):**

1. OpenCode loads plugin via `src/server.ts` — `src/server.ts`
2. `loadSidecarSource()` reads every `agent-variants.jsonc` OpenCode would read for the folder (the global file first, then the project's own root-level and `.opencode` files, `~/.opencode` and `OPENCODE_CONFIG_DIR` on v1) and overlays them — `src/config.ts`, `src/config-layers.ts`
3. The v1 plugin factory calls `ensureTuiRegistration()` to mirror the server registration into the same-level `tui.json` so the wizard command loads (a no-op on v2 and when Config Studio is registered) — `src/selfwire.ts`, `src/index.ts`
4. `assembleAgents()` merges parent patches, variant patches, model presets, and auto-inferred selection-guidance descriptions into `cfg.agent` entries — `src/index.ts`, `src/config.ts`
5. Parent descriptions get a note naming their variants (`Variants of this agent: ... If the user explicitly asks for one of them, call that variant instead of <parent>.`) via `generatedParentDescription()` when variants exist; a parent without a description of its own gets the plugin's copy of the built-in text (`BUILTIN_AGENT_DESCRIPTIONS`) as the base — `src/index.ts`, `src/config.ts`
6. Generated aliases are registered as virtual routes with metadata-based routing (built-ins) or cloned agents (custom agents) — `src/index.ts`
7. Parents with `disable_base`, and config-hidden parents that have at least one enabled variant, are marked `hidden` and collected in `hiddenBaseParents`; variant copies have any inherited `hidden` stripped so the copies stay listed. The base itself stays in the task list too: opencode's task tool lists every non-primary agent regardless of `hidden`, and `hiddenBaseParents` is what makes the before-hook reject or reroute direct calls to the base — `src/index.ts`
8. Shape diagnostics (malformed `provider/model` references, conflicts, alias collisions, disabled entries, base-only disable reachability) are emitted immediately; patches with shape errors have their model fields stripped — `src/index.ts`, `src/config.ts`
9. `refreshMergedCatalog()` asynchronously fetches OpenCode's merged provider catalog via `client.provider.list` (falling back to `client.config.providers`) with retry backoff, then runs existence validation against it — `src/index.ts`
10. `flushDiagnosticQueue()` delivers deferred diagnostics as warning toasts with retry support (toasts can be undeliverable before the TUI is ready) — `src/index.ts`

**Variant Call Routing (Runtime):**

1. `tool.execute.before` hook intercepts `task` tool calls targeting a variant alias — `src/index.ts`
2. Continuation ids are validated before routing: `task_id` (v1) / `sessionID` (v2) must resolve to an existing session owned by the calling session (v1 shape-checks the payload because a missing session can surface as an error envelope without `data`, which reads as truthy); an unresolvable id throws `buildUnknownTaskIdMessage()` — a tiered fuzzy/prefix-aligned match against the calling session's children that proposes a corrected id and appends the recent subagent list — instead of silently degrading to a fresh task, and foreign-parent sessions are rejected too — `src/index.ts`, `src/config.ts`
3. Variant-key resume matching runs for guarded continuations (a resolved variant route or a hidden-base target): the child's recorded variant alias is read from tail-windowed task-part metadata and the parent may only flip when the variant key matches (`explore-seek` <-> `general-seek`); a cross-key resume throws with the recorded alias and its counterpart, a base resume of a variant child offers the requested parent's same-key variant, and a child without reachable metadata fails open — `src/index.ts`
4. `liveRoute()` re-validates the variant against current sidecar config (hot reload): the active profile is resolved from the primary session's current model (or manual pin) and its parent/variant overlays are stacked on the global default before computing the effective patch; shape validation always runs; existence validation runs only when the merged provider catalog is available — `src/index.ts`
5. A pending route is stored by task call ID; when `routing.prompt_markers` is enabled, a legacy HTML marker token is also injected as fallback — `src/index.ts`
6. `subagent_type` is rewritten to the parent agent so OpenCode routes to the correct agent — `src/index.ts`
7. `chat.message` correlates child session → parent task part via `correlateTaskRoute()`, which looks up the route by parent task call ID (`byCall`), pending entry, or metadata alias, with retry-delayed parent-context discovery (`findParentTaskContext()`); correlation is fail-closed — a miss returns an authoritative-miss and does not fall back to prompt heuristics; legacy marker extraction (`takeMarkerRoute`) remains as an opt-in fallback when `routing.prompt_markers` is enabled — `src/index.ts`
8. `applyMessageModel()` sets the provider/model/variant on the response message — `src/index.ts`
9. When no variant route matched but the child is a provable base task call (parent task part exists, no variant alias in metadata), `applyProfileBaseParent()` resolves the active profile and applies its parent model patch to the child message so non-variant children still honor profile overrides — `src/index.ts`
10. `chat.params` hook patches temperature, top_p, and options on API requests — `src/index.ts`
11. `experimental.chat.system.transform` hook patches the system prompt with variant prepend/append — `src/index.ts`
12. `tool.execute.after` hook stores minimal internal metadata (`agentVariants.alias`, `agentVariants.routedAgent`), scrubs all routing artifacts from task output, and clears the route's session bindings so later continuations resolve their own model; OpenCode triggers that hook only when the tool succeeds, so failed and aborted task calls are finalized by the `event` hook instead: a terminal task part whose call is still booked releases the route and runs the same live repair with the call's route, the only alias evidence a failed part has — `src/index.ts`
13. `experimental.chat.messages.transform` strips route markers and routing metadata from replayed chat history before any model sees it; when stored task parts contain residual artifacts, they are repaired via the session message API with read-back verification, and only terminal (completed or error) task parts are ever rewritten (a running or unknown-status part is left untouched and retried) — `src/index.ts`

**Wizard Config Editing:**

1. User invokes `Agent Variants: Configure` command from palette or slash command — `src/tui.tsx`, `src/wizard.tsx`
2. `mainMenu()` loop presents wizard options (add, edit, delete, presets, profiles, diagnostics, etc.); a Profile context row at the top switches the editing lens between the global default and a named profile overlay — `src/wizard.tsx`
3. Config mutations happen in-memory via `structuredClone()` copies; in a profile lens, editors write profile overrides (hot fields only) and structural rows gray out — `src/wizard.tsx`
4. `saveConfig()` writes what changed since the config was loaded into ONE layer file via `saveSidecarEdits()` (the project's own file when it has one, else the global file; the `Config level` row picks another; a whole-key block is written whole, an inherited entry is switched off with `disable` instead of deleted, other removals of inherited values are reported); embedding hosts pass a `WizardHost` with `onSave` to stage the config into a unified change queue instead of writing immediately — `src/tui.tsx`, `src/wizard.tsx`, `src/config.ts`

**Config Backup System:**

1. `saveSidecar()` diffs previous vs. next config and writes a reverse-patch to the backup journal — `src/config.ts`
2. Full snapshots are created manually or before restores — `src/config.ts`
3. Restore walks the patch chain backward, validating hashes at each step — `src/config.ts`

## Config Layers And File Editing

Three source files are identical copies in agent-variants, opencode-config-studio and subagent-explorer (selfwire-core.ts in two of them), marked `EXTRACT-CANDIDATE` in their headers and kept identical by hash: `scripts/shared-manifest.json` lists the copies this repository carries, `scripts/shared-copies-check.mjs` (run by `ci:package`) fails when a copy's bytes differ, and `--update` re-records the listed files only. No repository reads another; a change is made once and copied by hand. Extracting them into a package later means lifting the files unchanged.

- `src/config-layers.ts`: where OpenCode reads config and how layers combine. Folder walk (`walkUp`: nearest first, to the stop folder or the drive root), the global folder (`globalConfigDir`: the folder the host reports, else v2's `OPENCODE_CONFIG_DIR` rule, else the XDG default), the layer lists (`opencodeConfigLayers`, `tuiConfigLayers`, `pluginFileLayers`) and the merge helpers (`mergeLayers` with whole/concat keys, `mergeLikeV1`, plugin-list union, `diffLayers`, `layerDefining`). Verified against the installed opencode 1.19.6 by `tools/config-oracle.mjs`; its results are replayed in `scripts/config-layers-tests.mjs`.
- `src/jsonc-edit.ts`: the JSONC edit engine over `jsonc-parser` (the library OpenCode uses for its own config). `editConfigFile` parses, applies ops surgically (comments, formatting and key order elsewhere stay), verifies the result against the ops replayed on the data, backs up through a hook, writes atomically and reads back. A file with parse errors is refused, never rewritten. This replaced whole-file rewrites through `comment-json`, which on an unparseable file wrote a near-empty document over the user's file.
- `src/selfwire-core.ts`: the v1 TUI self-wire, parametrized by plugin identity (`createSelfwire`); mirrors the server registration into the tui file of the same level, touching only its `plugin` list.

## Key Abstractions

**AgentPatch:**
- Purpose: Represents a set of field overrides (model, variant, temperature, top_p, prompt, description, options, color) applied to a parent or variant
- Location: `src/config.ts` (Zod `Patch` schema)
- Pattern: Immutable data object validated by Zod, applied via `applyPatch()` / `applyConfigPatch()`

**RuntimeRoute:**
- Purpose: Tracks a resolved variant alias with its parent agent, target agent, effective model, patch data, and the active profile (if any) that shaped it at runtime
- Location: `src/index.ts`
- Pattern: In-memory lookup object stored in `virtualRoutes`, `pending`, `bySession`, and `byCall` maps; session bindings are tracked on the route (`boundSessions`) and cleared when the call ends (`tool.execute.after` on success, the `event` hook's terminal task-part update on failure or abort) so post-call messages to a subagent session never inherit a stale route

**HiddenBaseParents:**
- Purpose: The set of sidecar-managed parents whose base is closed to fresh direct calls so only their variants are directly callable
- Location: `src/index.ts` (`__testAssembleAgents()` return) and `src/v2-server.ts` (`V2Assembly.hiddenBaseParents`)
- Pattern: Populated from the agent entry's `disable_base` or from a config-hidden parent that has at least one enabled variant (so an agent can never become unreachable and unmanaged hidden agents are never touched); v1 additionally sets `hidden` on the parent definition and deletes inherited `hidden` from variant copies, while v2 sets `hidden` on the parent clone; on the v1 host (opencode 1.19.6) `hidden` leaves the base listed in the task list, so the before-hook is the only enforcement: it rejects fresh direct calls with the enabled-variant list and permits only resumes whose recorded variant key matches the request (v1 reads the AV alias from tail-windowed task-part metadata, v2 compares the child session's `agent`), offering the requested parent's same-key counterpart and failing open when the child's metadata is unreachable

**TaskCandidate:**
- Purpose: A subagent session of the calling session surfaced in the enriched unknown-task-id rejection
- Location: `src/config.ts` (type `TaskCandidate`; `buildUnknownTaskIdMessage()`, `levenshteinWithin()`); collected by `fetchTaskCandidates()` in `src/index.ts` and `fetchV2TaskCandidates()` in `src/v2-server.ts`
- Pattern: `buildUnknownTaskIdMessage()` tiers candidates — a prefix-aligned id (strict truncation or hallucinated tail) is confident within the whole configured distance, within `min(2, typoDistance)` edits is confident, within `typoDistance` is a hedged "verify the title"; it always appends the newest-first recent-session list capped at `suggestLimit`, and either feature turns off at 0

**SidecarConfig:**
- Purpose: The top-level configuration schema for the plugin, containing agents, model presets, profiles, UI settings, task-id suggestion tuning, and debug flag
- Location: `src/config.ts` (Zod `SidecarConfig` schema)
- Pattern: Zod-validated JSONC config loaded from `~/.config/opencode/agent-variants.jsonc`; a JSON Schema (`schema.json`) is generated from the Zod schema for editor validation/autocomplete

**ModelShortcut:**
- Purpose: Named preset for model, variant, temperature, top_p, and options; referenced by key in patch `model` fields
- Location: `src/config.ts` (Zod `ModelShortcut` schema)
- Pattern: Lookup table in `SidecarConfig.models`; resolved via `resolveModel()` and `applyModelPresetPatch()`

**SelectionPreset:**
- Purpose: Built-in task-list guidance presets that make variants easier for the main model to choose correctly
- Location: `src/config.ts` (`SELECTION_PRESETS`, `inferredSelectionPreset()`, `selectionPresetText()`, `generatedVariantBase()`)
- Pattern: 10 presets (basic, flash, light, heavy, verification, parallel, strict-review, conservative, creative, synthesis) auto-inferred from variant key/name/model/model-variant; model-tier inference distinguishes four capability tiers — basic (genuinely small lines such as GPT nano, GPT-5.6 Luna, Haiku, and `-lite` models), flash (distinct fast/secondary speed-optimized lines such as GLM flash, `-fast`, `-quick`, and low-reasoning variants), light (weaker siblings of the main model family such as GPT mini, GPT-5.6 Terra, and Sonnet), and heavy (flagship lines such as GPT-5.5 and GPT-5.6 Sol, Opus, `-fable`, and max/reasoning variants); literal canonical tier words (`basic`, `flash`, `light`, `heavy`) are explicit overrides, otherwise recognized model capability wins and semantic task names such as `data-entry` are fallback evidence only when the model tier is unknown; specialized purpose presets remain purpose-driven; the wizard can materialize preset text into the Description field or leave it auto-inferred

**Profile:**
- Purpose: Named conditional overlay of hot-reload fields (model, variant, temperature, top_p, prompt, prompt_prepend/append, options) applied on top of the global default, activated by primary-model match or manual pin
- Location: `src/config.ts` (Zod `Profile`, `ProfilePatch`, `ProfileMatch` schemas; `resolveActiveProfile()`, `overlayProfilePatch()`, `profileMatchesModel()`, profile lens helpers `profileParentPatch()` / `profileVariantPatch()` / `profileFieldSource()` / `setProfileFieldIn()`)
- Pattern: `ProfilePatch` is restricted to `HOT_RELOAD_FIELDS` (`PROFILE_FIELDS`); `resolveActiveProfile()` evaluates profiles in declaration order with last-match-wins, with a manual `routing.activeProfile` pin always taking precedence; `overlayProfilePatch()` replaces global-default field values with profile values, leaving unset fields to fall through; variant-level still wins over parent-level exactly like the default layer; the wizard's editing lens (`profileSwitcher()`) reads merged profile-on-top-of-global for display and writes profile overrides, pruning empty containers so sidecars stay clean

**ModelCatalog:**
- Purpose: Snapshot of OpenCode's merged provider/model/variant inventory used for existence validation
- Location: `src/config.ts` (type `ModelCatalog`, builder `modelCatalogFromProviders()`); fetched via `fetchMergedCatalog()` in `src/index.ts`
- Pattern: Built from `client.provider.list` (fallback `client.config.providers`); `undefined` until the async refresh resolves, so callers fall back to shape-only validation

**BackupJournal:**
- Purpose: Tracks config change history with reverse-patch operations and full snapshots for rollback
- Location: `src/config.ts` (Zod `BackupJournal` schema)
- Pattern: Append-only journal stored at `~/.config/opencode/agent-variants.backup.json`

## Entry Points

**Server Plugin:**
- Location: `src/server.ts`
- Triggers: OpenCode plugin loader reads `"server"` export from `package.json`
- Responsibilities: Exports plugin ID (`agent-variants`) and the server hook factory from `src/index.ts`

**TUI Plugin:**
- Location: `src/tui.tsx`
- Triggers: OpenCode TUI loader reads `"tui"` export from `package.json`
- Responsibilities: Registers the `agent-variants.configure` palette command (via the shared `src/palette-category.ts` registry) and bootstraps `mainMenu()` from `src/wizard.tsx` with standalone save behavior

**Wizard Library:**
- Location: `src/wizard.tsx`
- Triggers: Embedding hosts (e.g. Config Studio) import the `"wizard"` export (`dist/wizard.js`) from `package.json`
- Responsibilities: Exposes all dialog flows, field editors, profile lens, backup browser, and diagnostics viewer for reuse; hosts drive them with their own `TuiPluginApi` and intercept Save & exit through `WizardHost`

**Package Main:**
- Location: `dist/server.js` (via `package.json` `"main"`)
- Triggers: `import "@mirrowel/opencode-agent-variants"` or `import "@mirrowel/opencode-agent-variants/server"`
- Responsibilities: Same as server plugin entry, for programmatic use

## Error Handling

**Strategy:** Fail soft with diagnostic warnings

- Malformed model references (shape errors) are stripped from patches at assembly time and the variant is skipped with an immediate warning toast; provider/model existence errors are reported asynchronously after the merged provider catalog is available, and invalid hot-reloaded variants fail before execution once the catalog is ready
- Alias conflicts (duplicate names, parent name collision) skip the variant with an error toast
- Unresolvable `task_id` continuations throw the enriched `Unknown task id "<id>"` message: a tiered fuzzy/prefix-aligned match proposes the corrected id (or reports the full id when the given one looks truncated) and appends the calling session's recent subagent sessions, because v1's task tool would otherwise silently create a fresh session and make a hallucinated id indistinguishable from a resume; continuations whose session belongs to a different parent are rejected too
- Fresh direct calls to a base-disabled parent fail with the enabled-variant list. With `default_variant`, a call typed as the base resolves to that variant instead: the direct call is rewritten and reads as the variant, and a resume resolves the same way once its task id is validated (a child that ran that variant continues as it, a child that ran another variant follows the cross-variant rules, a child with no variant on record continues as the default). A continuation whose recorded variant key differs from the requested variant is rejected with the recorded alias and its same-key counterpart (v1 matches the AV alias in tail-windowed task-part metadata; v2 compares the child session's `agent`), and a base resume of a variant child is redirected to that variant's alias or the requested parent's same-key counterpart
- Hot-reload validation (`liveRoute()`) throws errors that surface as task call failures
- All host client interactions (session lookups, toast delivery, provider catalog fetches) run through `safeClientCall()` with an enforced timeout (3s) and swallowed errors so the plugin never blocks the host
- Debug log writes are wrapped in try/catch to prevent I/O errors from affecting routing
- Config save uses atomic write (temp file + rename) to prevent corruption

## Cross-Cutting Concerns

**Logging:** Debug mode writes to `~/.config/opencode/agent-variants.debug.log` and shows toast notifications only while enabled. Controlled by `sidecar.debug` flag or runtime toggle in wizard, and hot-read by server hooks. User-visible warnings and errors are additionally captured to the same log unconditionally via `alwaysLog()` so anomaly evidence never depends on the debug switch.

**Caching:** OpenCode caches the task list at startup. Structural changes (add/delete/disable variant, description, color, base-only disable) require restart. Runtime fields (model, prompt, temperature, top_p, options) hot-reload per call. Profile overlays apply per task call with no restart.

**Palette Category:** Sibling Mirrowel plugins loaded in the same session share one combined palette section via the process-wide registry in `src/palette-category.ts`. Each plugin declares its label at TUI activation; a delayed reconciler joins all labels (alphabetical, deterministic) and stamps both `category` (v1 command objects) and `group` (v2 keymap commands) on every registered command.

**Storage:** The sidecar is read from every layer: `<global config dir>/agent-variants.jsonc`, then `agent-variants.jsonc` and `.opencode/agent-variants.jsonc` of the opened folder and its ancestors, plus `~/.opencode` and `OPENCODE_CONFIG_DIR` on v1 (the global config dir is `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`). The backup journal (`agent-variants.backup.json`) and the debug log (`agent-variants.debug.log`) live in the global config dir; a project file gets a rolling `.bak` next to it.
