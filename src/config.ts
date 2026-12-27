import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { z } from "zod"
import { applyOpsToData, editConfigFile, parseJsonc, parseJsoncObject, rollingBackup, type EditOp } from "./jsonc-edit.js"
import {
  diffLayers,
  getIn,
  mergeLayers,
  pluginFileLayers,
  sameDir,
  setIn,
  deleteIn,
  xdgConfigDir,
  type FileLayer,
  type HostGeneration,
  type LayerChange,
  type LayerContext,
  type LayerKind,
  type Pointer,
} from "./config-layers.js"

export const BUILTIN_AGENT_DESCRIPTIONS: Record<string, string> = {
  build: "The default agent. Executes tools based on configured permissions.",
  plan: "Plan mode. Disallows all edit tools.",
  general: "General-purpose agent for researching complex questions and executing multi-step tasks. Use this agent to execute multiple units of work in parallel.",
  explore: "Fast agent specialized for exploring codebases. Use this when you need to quickly find files by patterns (eg. \"src/components/**/*.tsx\"), search code for keywords (eg. \"API endpoints\"), or answer questions about the codebase (eg. \"how do API endpoints work?\"). When calling this agent, specify the desired thoroughness level: \"quick\" for basic searches, \"medium\" for moderate exploration, or \"very thorough\" for comprehensive analysis across multiple locations and naming conventions.",
  scout: "Docs and dependency-source specialist. Use this when you need to inspect external documentation, clone dependency repositories into the managed cache, and research library implementation details without modifying the user's workspace.",
}

export const BUILTIN_AGENT_MODES: Record<string, AgentMode> = {
  build: "primary",
  plan: "primary",
  general: "subagent",
  explore: "subagent",
  scout: "subagent",
}

const Color = z.union([
  z.string().regex(/^#[0-9a-fA-F]{6}$/),
  z.enum(["primary", "secondary", "accent", "success", "warning", "error", "info"]),
])

export const PATCH_FIELDS = [
  "model",
  "variant",
  "temperature",
  "top_p",
  "prompt",
  "prompt_prepend",
  "prompt_append",
  "description",
  "description_prepend",
  "description_append",
  "options",
  "color",
] as const
export const HOT_RELOAD_FIELDS = [
  "model",
  "variant",
  "temperature",
  "top_p",
  "prompt",
  "prompt_prepend",
  "prompt_append",
  "options",
] as const
export const RESTART_FIELDS = PATCH_FIELDS.filter((field) => !HOT_RELOAD_FIELDS.includes(field as HotReloadField))

const FieldFlags = z.record(z.string(), z.boolean())

const Patch = z.object({
  model: z.string().optional(),
  variant: z.string().optional(),
  temperature: z.number().finite().optional(),
  top_p: z.number().finite().optional(),
  prompt: z.string().optional(),
  prompt_prepend: z.string().optional(),
  prompt_append: z.string().optional(),
  description: z.string().optional(),
  description_prepend: z.string().optional(),
  description_append: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  color: Color.optional(),
  disable: z.boolean().optional(),
})

const ParentPatch = Patch.extend({
  propagate: FieldFlags.optional(),
})

const Variant = Patch.extend({
  inherit: FieldFlags.optional(),
  name: z.string().min(1).optional(),
})

const ModelShortcut = z.object({
  model: z.string().min(1),
  label: z.string().min(1).optional(),
  variant: z.string().optional(),
  temperature: z.number().finite().optional(),
  top_p: z.number().finite().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  /** Switches the shortcut off without deleting it; a higher layer can switch it back on. */
  disable: z.boolean().optional(),
})

const UiSettings = z.object({
  width: z.enum(["medium", "large", "xlarge"]).default("large"),
  height: z.enum(["compact", "normal", "tall", "max"]).default("normal"),
  height_percent: z.number().int().min(25).max(100).optional(),
}).default({ width: "large", height: "normal" })

const RoutingSettings = z.object({
  prompt_markers: z.boolean().default(false),
  /** Manually pinned profile name; wins over automatic model matching. */
  activeProfile: z.string().optional(),
}).default({ prompt_markers: false })

/**
 * Unknown-task-id rejection tuning. `typoDistance` is the OUTER fuzzy
 * bound: matches within min(2, typoDistance) edits are proposed
 * confidently, matches within typoDistance edits are proposed as fuzzy
 * (verify-by-title). 0 disables id matching entirely. `suggestLimit` caps
 * the recent subagent-session list in the same message; 0 disables it.
 */
const TaskValidationSettings = z.object({
  typoDistance: z.number().int().min(0).max(8).default(3),
  suggestLimit: z.number().int().min(0).max(50).default(10),
}).default({ typoDistance: 3, suggestLimit: 10 })

/**
 * Profile patches may only override hot-reload fields: a profile activates
 * mid-session (manual switch or primary-model match), so structural changes
 * (description/color/disable/add/delete) are global-default-only.
 */
const ProfilePatch = z
  .object({
    model: z.string().optional(),
    variant: z.string().optional(),
    temperature: z.number().finite().optional(),
    top_p: z.number().finite().optional(),
    prompt: z.string().optional(),
    prompt_prepend: z.string().optional(),
    prompt_append: z.string().optional(),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const ProfileMatch = z.object({
  /** Primary model in provider/model form. */
  model: z.string().min(1),
  /** Variant filter: string, non-empty array, or omitted for wildcard. */
  variant: z.union([z.string(), z.array(z.string().min(1)).min(1)]).optional(),
})

const ProfileAgentEntry = z.object({
  parent: ProfilePatch.default({}),
  variants: z.record(z.string(), ProfilePatch).default({}),
})

const Profile = z.object({
  match: ProfileMatch.optional(),
  agents: z.record(z.string(), ProfileAgentEntry).default({}),
  /** Switches the profile off without deleting it: it never activates and a manual pin to it is ignored. */
  disable: z.boolean().optional(),
})

export const SidecarConfig = z.object({
  debug: z.boolean().default(false),
  routing: RoutingSettings,
  taskValidation: TaskValidationSettings,
  ui: UiSettings,
  models: z.record(z.string(), ModelShortcut).default({}),
  profiles: z.record(z.string(), Profile).default({}),
  agents: z.record(
     z.string(),
     z.object({
      disable: z.boolean().optional(),
      /**
       * Disable the BASE agent only: the parent is marked `hidden` and fresh
       * direct calls are rejected ("use a variant"), while every variant
       * stays fully callable. The task list still shows the parent (opencode
       * 1.19.6 ignores `hidden` there); the before-hook enforces the disable.
       * Full `disable` still removes the entire family.
       */
      disable_base: z.boolean().optional(),
      /**
       * Fallback variant KEY for a base-disabled parent: fresh direct calls
       * to the hidden base are REWRITTEN to this variant's alias (as if the
       * model had called it directly) instead of being rejected. Only
       * meaningful together with disable_base (or unified config hiding) -
       * on an enabled parent it is inert.
       */
      default_variant: z.string().optional(),
      parent: ParentPatch.default({}),
      variants: z.record(z.string(), Variant).default({}),
    }),
  ).default({}),
})

const BackupOperation = z.object({
  op: z.enum(["add", "remove", "replace"]),
  path: z.array(z.union([z.string(), z.number()])),
  value: z.unknown().optional(),
})

const PatchBackupEntry = z.object({
  type: z.literal("patch"),
  id: z.string(),
  timestamp: z.string(),
  before_hash: z.string(),
  after_hash: z.string(),
  changed_paths: z.array(z.string()),
  reverse_patch: z.array(BackupOperation),
})

const FullBackupEntry = z.object({
  type: z.literal("full"),
  id: z.string(),
  timestamp: z.string(),
  hash: z.string(),
  label: z.string().optional(),
  config: SidecarConfig,
})

export const BackupJournal = z.object({
  version: z.literal(1).default(1),
  patch_limit: z.number().int().min(1).default(50),
  patches: z.array(PatchBackupEntry).default([]),
  full: z.array(FullBackupEntry).default([]),
})

export type PatchField = (typeof PATCH_FIELDS)[number]
export type HotReloadField = (typeof HOT_RELOAD_FIELDS)[number]
export type AgentPatch = z.infer<typeof Patch>
export type ParentPatch = z.infer<typeof ParentPatch>
export type VariantConfig = z.infer<typeof Variant>
export type ModelShortcut = z.infer<typeof ModelShortcut>
export type UiSettings = z.infer<typeof UiSettings>
export type ProfilePatch = z.infer<typeof ProfilePatch>
export type ProfileMatch = z.infer<typeof ProfileMatch>
export type ProfileAgentEntry = z.infer<typeof ProfileAgentEntry>
export type Profile = z.infer<typeof Profile>
export type ActiveProfile = { name: string; source: "manual" | "auto" }

/** Fields a profile may override (enforced by the ProfilePatch schema too). */
export const PROFILE_FIELDS = HOT_RELOAD_FIELDS

export function profileMatchesModel(match: ProfileMatch | undefined, providerID: string, modelID: string, variant?: string): boolean {
  if (!match) return false
  const slash = match.model.indexOf("/")
  if (slash <= 0) return false
  const provider = match.model.slice(0, slash)
  const model = match.model.slice(slash + 1)
  if (provider !== providerID || model !== modelID) return false
  if (match.variant === undefined) return true
  const effective = variant && variant !== "default" ? variant : "default"
  if (typeof match.variant === "string") return match.variant === effective
  return match.variant.includes(effective)
}

/** The highest-priority layer's manual profile pin, when it names a profile that is not switched off. */
export function pinnedProfile(config: SidecarConfig): ActiveProfile | undefined {
  const manual = config.routing.activeProfile
  if (manual === undefined) return undefined
  const pinned = config.profiles[manual]
  if (!pinned || pinned.disable === true) return undefined
  return { name: manual, source: "manual" }
}

/**
 * Resolves the active profile for a primary model. Ordered evaluation with
 * last-match-wins (documented semantics); a manual activeProfile pin wins
 * over automatic matching. A profile switched off with `disable` never
 * activates. Returns undefined when nothing applies.
 */
export function resolveActiveProfile(config: SidecarConfig, primary?: { providerID: string; modelID: string; variant?: string }): ActiveProfile | undefined {
  const manual = pinnedProfile(config)
  if (config.routing.activeProfile !== undefined) return manual
  if (!primary) return undefined
  let hit: ActiveProfile | undefined
  for (const [name, profile] of Object.entries(config.profiles)) {
    if (profile.disable === true) continue
    if (profileMatchesModel(profile.match, primary.providerID, primary.modelID, primary.variant)) hit = { name, source: "auto" }
  }
  return hit
}

/**
 * Overlays a profile patch on top of a base patch: profile fields replace the
 * global-default value; unset profile fields fall through to the default.
 */
export function overlayProfilePatch(base: AgentPatch, profile: ProfilePatch | undefined): AgentPatch {
  if (!profile) return base
  const next: AgentPatch = { ...base }
  for (const field of PROFILE_FIELDS) {
    const value = (profile as Record<string, unknown>)[field]
    if (value !== undefined) {
      ;(next as Record<string, unknown>)[field] = value
    }
  }
  return next
}

// ---------------------------------------------------------------------------
// Profile lens helpers (editing context). The lens decides which layer the
// editors write to: the global default (the sidecar's agents tree) or a named
// profile overlay (hot fields only). Reads merge profile-on-top-of-global for
// display; writes create the profile containers on demand and prune them when
// empty so sidecars stay clean.
// ---------------------------------------------------------------------------

export function profileVariantPatch(config: SidecarConfig, profile: string, agent: string, key: string): ProfilePatch | undefined {
  return config.profiles[profile]?.agents[agent]?.variants[key]
}

export function profileParentPatch(config: SidecarConfig, profile: string, agent: string): ProfilePatch | undefined {
  return config.profiles[profile]?.agents[agent]?.parent
}

/** Which layer a field value comes from in the current lens (display hint). */
export function profileFieldSource(config: SidecarConfig, profile: string, agent: string, field: string, variantKey?: string): "profile" | "global" {
  const patch = variantKey === undefined ? profileParentPatch(config, profile, agent) : profileVariantPatch(config, profile, agent, variantKey)
  return patch !== undefined && (patch as Record<string, unknown>)[field] !== undefined ? "profile" : "global"
}

/**
 * Sets (or clears, when value is undefined/"") a profile parent/variant field.
 * Mirrors the global editor's semantics: changing the model drops a pinned
 * variant override; clearing a field removes the override so the value falls
 * back to the global default. Empty containers are pruned.
 */
export function setProfileFieldIn(
  config: SidecarConfig,
  profile: string,
  agent: string,
  target: { kind: "parent" } | { kind: "variant"; key: string },
  field: string,
  value: unknown,
): SidecarConfig {
  const next = structuredClone(config)
  next.profiles[profile] ??= { agents: {} }
  const entry = (next.profiles[profile]!.agents[agent] ??= { parent: {}, variants: {} })
  const record = (target.kind === "parent" ? (entry.parent ??= {}) : (entry.variants[target.key] ??= {})) as Record<string, unknown>
  if (field === "model" && record["model"] !== value) delete record["variant"]
  if (value === undefined || value === "") delete record[field]
  else record[field] = value
  if (target.kind === "variant" && Object.keys(record).length === 0) delete entry.variants[target.key]
  if (Object.keys(entry.parent).length === 0 && Object.keys(entry.variants).length === 0) delete next.profiles[profile]!.agents[agent]
  return next
}
export type SidecarConfig = z.infer<typeof SidecarConfig>
export type BackupOperation = z.infer<typeof BackupOperation>
export type PatchBackupEntry = z.infer<typeof PatchBackupEntry>
export type FullBackupEntry = z.infer<typeof FullBackupEntry>
export type BackupJournal = z.infer<typeof BackupJournal>
export type DiagnosticLevel = "error" | "warning" | "info"
export type Diagnostic = {
  level: DiagnosticLevel
  message: string
  agent?: string
  variant?: string
  alias?: string
}
export type ModelCatalog = {
  providers: Set<string>
  providersWithModelList: Set<string>
  refs: Set<string>
  variants: Map<string, Set<string>>
}
export type TemplateContext = {
  parent: string
  alias?: string
  variant_key?: string
  model?: string
  model_label?: string
  routed_agent?: string
}
export type AgentMode = "primary" | "subagent" | "all"
export type SelectionPreset = {
  key: string
  title: string
  summary: string
  text: string
}

export const SELECTION_PRESETS: SelectionPreset[] = [
  {
    key: "basic",
    title: "Basic / high-volume",
    summary: "File finding, lookup, extraction, and routine data work",
    text: "Use {alias} for basic exploration and data-gathering tasks such as finding files, locating symbols, listing matches, extracting facts, or other bounded high-volume work. Prefer {parent} or a stronger variant for complex reasoning, implementation, or high-stakes conclusions. If the user explicitly asks for {alias}, call this exact subagent instead of {parent}.",
  },
  {
    key: "flash",
    title: "Flash / fast-capable",
    summary: "Fast work that still needs sound judgment - lighter than light, not dumb",
    text: "Use {alias} for fast routine work that still needs sound judgment - quick exploration, straightforward questions, and high-volume lookups where a basic tier would be too shallow but the strongest models are overkill. It trades some depth for speed without going dumb. Prefer {parent} or a stronger variant for deep or high-stakes work. If the user explicitly asks for {alias}, call this exact subagent instead of {parent}.",
  },
  {
    key: "light",
    title: "Light / balanced",
    summary: "Balanced work needing real judgment - weaker sibling of the main model",
    text: "Use {alias} for balanced work that needs real judgment and care - standard implementation, multi-step tasks, and decisions where correctness matters more than speed, at lower cost and turnaround than the strongest tier. If the user explicitly asks for {alias}, call this exact subagent instead of {parent}.",
  },
  {
    key: "heavy",
    title: "Heavy / strongest",
    summary: "Hard, deep, high-stakes, or strongest-model pass",
    text: "Use {alias} for difficult investigations, high-stakes checks, deep reasoning, or when the user asks for a heavy/stronger pass. Do not substitute {parent} when {alias} is requested.",
  },
  {
    key: "verification",
    title: "Verification / second opinion",
    summary: "Independent review after another subagent worked",
    text: "Use {alias} as an independent verification or second-opinion subagent, especially in parallel with {parent} or after another agent has produced an answer.",
  },
  {
    key: "parallel",
    title: "Parallel comparison",
    summary: "Run alongside sibling agents and compare results",
    text: "Use {alias} when the user asks for parallel subagent calls, comparison, or cross-checking. It is intended to be called alongside sibling agents, not replaced by {parent}.",
  },
  {
    key: "strict-review",
    title: "Strict review / adversarial",
    summary: "Skeptical bug, risk, and assumption checking",
    text: "Use {alias} for a skeptical review that looks for bugs, hidden risks, weak assumptions, and behavioral regressions. Prefer it when the user asks for a strict or adversarial pass.",
  },
  {
    key: "conservative",
    title: "Conservative / minimal-change",
    summary: "Small, safe, compatibility-preserving pass",
    text: "Use {alias} when the user wants a cautious, minimal-change pass that preserves existing behavior and avoids unnecessary refactors.",
  },
  {
    key: "creative",
    title: "Creative / alternatives",
    summary: "Alternative approaches and broader solution search",
    text: "Use {alias} when the user wants alternatives, design space exploration, or a more creative pass before committing to one solution.",
  },
  {
    key: "synthesis",
    title: "Synthesis / summarizer",
    summary: "Combine findings from multiple agents into a concise view",
    text: "Use {alias} to synthesize, reconcile, or summarize findings from multiple agents or large investigations into a clear final view.",
  },
]

export function isHotReloadField(field: string): field is HotReloadField {
  return HOT_RELOAD_FIELDS.includes(field as HotReloadField)
}

export function isPatchField(field: string): field is PatchField {
  return PATCH_FIELDS.includes(field as PatchField)
}

export function patchValue(patch: Partial<Record<PatchField, unknown>> | undefined, field: PatchField) {
  return patch?.[field]
}

export function patchHasValue(patch: Partial<Record<PatchField, unknown>> | undefined, field: PatchField) {
  return patchValue(patch, field) !== undefined
}

export function propagationEnabled(parent: { propagate?: Partial<Record<PatchField, boolean>> } | undefined, field: PatchField) {
  return parent?.propagate?.[field] === true
}

export function inheritanceEnabled(variant: { inherit?: Partial<Record<PatchField, boolean>> } | undefined, field: PatchField) {
  return variant?.inherit?.[field] !== false
}

export function inheritedPatch(parent: ParentPatch, variant: VariantConfig): AgentPatch {
  return Object.fromEntries(
    PATCH_FIELDS
      .filter((field) => propagationEnabled(parent, field) && inheritanceEnabled(variant, field) && patchHasValue(parent, field))
      .map((field) => [field, parent[field]]),
  ) as AgentPatch
}

export function mergePatches(parent: AgentPatch, variant: VariantConfig): AgentPatch {
  return Object.fromEntries(
    PATCH_FIELDS.flatMap((field) => {
      const value = patchHasValue(variant, field) ? variant[field] : parent[field]
      return value === undefined ? [] : [[field, value]]
    }),
  ) as AgentPatch
}

export function effectiveVariantPatch(parent: ParentPatch, variant: VariantConfig): AgentPatch {
  return mergePatches(inheritedPatch(parent, variant), variant)
}

/** The global config folder as OpenCode resolves it (`$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`). Agent Variants keeps its log and backup journal here. */
export function defaultConfigDir() {
  return xdgConfigDir(process.env)
}

/** The unified "task-list & calling" modes for an AV parent. One picker in
 * every TUI (AV standalone, CS integrated, CS own-menu via AV's native TUI)
 * edits this mode; the underlying flags split across their native homes:
 * hidden/disable in opencode.json, disable_base/default_variant sidecar. */
export type ParentTuiMode = "normal" | "just-hide" | "hide-disable" | "hide-disable-fallback" | "full-disable"

/** Resolves whether a parent's base is disabled under the drift rules:
 * explicit disable_base, or hidden with disable_base ABSENT (the legacy
 * unified-hiding state, treated as hide-&disable until the startup self-heal
 * pins it). Explicit `disable_base: false` = deliberate just-hide. */
export function baseDisabledUnderDrift(input: { hidden?: unknown; disable_base?: unknown }): boolean {
  return input.disable_base === true || (input.disable_base === undefined && input.hidden === true)
}

/** Computes the unified mode from the effective flag state. */
export function parentTuiMode(input: {
  hidden?: unknown
  disable?: unknown
  entry?: { disable?: unknown; disable_base?: unknown; default_variant?: unknown } | null
}): ParentTuiMode {
  if (input.disable === true || input.entry?.disable === true) return "full-disable"
  const baseDisabled = baseDisabledUnderDrift({ hidden: input.hidden, disable_base: input.entry?.disable_base })
  if (baseDisabled) return input.entry?.default_variant !== undefined ? "hide-disable-fallback" : "hide-disable"
  if (input.hidden === true) return "just-hide"
  return "normal"
}

export const PARENT_MODE_LABELS: Record<ParentTuiMode, string> = {
  normal: "Normal - visible & callable",
  "just-hide": "Just hidden - hidden but callable when named",
  "hide-disable": "Hidden & disabled - variants must be used",
  "hide-disable-fallback": "Hidden & disabled + fallback - direct calls reroute",
  "full-disable": "Fully disabled - agent & variants removed",
}

/** One drift correction applied at startup: legacy hidden-without-disable_base
 * entries get disable_base pinned to true (journaled sidecar self-heal) so
 * the two-flag state converges on disk. */
export type ParentFlagHeal = { agent: string }

/** Self-heals legacy drift in a loaded sidecar: for every parent hidden in
 * the config with enabled variants but NO disable_base key, pin
 * disable_base=true. Mutates the sidecar in place and returns the healed
 * agents (caller persists + diagnoses). */
export function healSidecarBaseFlags(
  sidecar: SidecarConfig,
  parents: Array<{ name: string; hidden: boolean; hasEnabledVariant: boolean }>,
): ParentFlagHeal[] {
  const healed: ParentFlagHeal[] = []
  for (const parent of parents) {
    const entry = sidecar.agents[parent.name] as { disable?: unknown; disable_base?: unknown; variants?: Record<string, unknown> } | undefined
    if (!entry || entry.disable === true) continue
    if (!parent.hidden || !parent.hasEnabledVariant) continue
    if (entry.disable_base !== undefined) continue
    entry.disable_base = true
    healed.push({ agent: parent.name })
  }
  return healed
}


export function defaultSidecarPath(configDir = defaultConfigDir()) {
  return join(configDir, SIDECAR_NAME)
}

export function debugLogPath(configDir = defaultConfigDir()) {
  return join(configDir, "agent-variants.debug.log")
}

export function backupJournalPath(configDir = defaultConfigDir()) {
  return join(configDir, "agent-variants.backup.json")
}

export function emptyConfig(): SidecarConfig {
  return { debug: false, routing: { prompt_markers: false }, taskValidation: { typoDistance: 3, suggestLimit: 10 }, ui: { width: "large", height: "normal" }, models: {}, profiles: {}, agents: {} }
}

export function loadSidecar(filePath = defaultSidecarPath()) {
  if (!existsSync(filePath)) return emptyConfig()
  const report = parseJsonc(readFileSync(filePath, "utf8"))
  if (report.errors.length > 0) throw new Error(`${filePath} is not valid JSONC: ${report.errors[0]}`)
  return SidecarConfig.parse(report.data)
}

// ---------------------------------------------------------------------------
// Layered sidecar. The file is read wherever OpenCode reads its own config,
// lowest priority first (config-layers.ts owns that lookup), and the layers
// combine with v2's overlay rule: agents, variants, presets and profiles
// inherit field by field; `options` and the settings blocks are replaced
// whole; a list is replaced; removal is a `disable` flag in the higher layer.
// ---------------------------------------------------------------------------

export const SIDECAR_NAME = "agent-variants.jsonc"

/** Keys whose object the higher layer takes whole instead of merging key by key. */
export const SIDECAR_WHOLE_KEYS: ReadonlySet<string> = new Set(["options", "propagate", "inherit", "match", "routing", "taskValidation", "ui"])

export type SidecarLayer = FileLayer & { raw: Record<string, unknown> }

export type SidecarSource = {
  host: HostGeneration
  /** Every candidate file, lowest priority first, existing or not. */
  layers: FileLayer[]
  /** The files that exist and parse, in the same order. */
  loaded: SidecarLayer[]
  /** Per-file problems; a bad file is left out rather than failing the load. */
  diagnostics: Diagnostic[]
  /** The layers combined and validated, defaults filled once. */
  config: SidecarConfig
}

function parseSidecarFile(file: FileLayer, diagnostics: Diagnostic[]): SidecarLayer | undefined {
  let raw: unknown
  try {
    const report = parseJsonc(readFileSync(file.path, "utf8"))
    if (report.errors.length > 0) throw new Error(report.errors[0])
    raw = report.data
  } catch (error) {
    diagnostics.push({ level: "error", message: `Sidecar file ${file.path} could not be read and was left out: ${error instanceof Error ? error.message : String(error)}` })
    return undefined
  }
  if (!isPlainObject(raw)) {
    diagnostics.push({ level: "error", message: `Sidecar file ${file.path} is not a JSON object and was left out.` })
    return undefined
  }
  const checked = SidecarConfig.safeParse(raw)
  if (!checked.success) {
    const issue = checked.error.issues[0]
    diagnostics.push({ level: "error", message: `Sidecar file ${file.path} is invalid and was left out: ${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid value"}` })
    return undefined
  }
  return { ...file, raw: raw as Record<string, unknown> }
}

/** Reads every sidecar layer for a context and combines them. */
export function loadSidecarSource(ctx: LayerContext, host: HostGeneration): SidecarSource {
  const layers = pluginFileLayers(SIDECAR_NAME, ctx, host)
  const diagnostics: Diagnostic[] = []
  const loaded: SidecarLayer[] = []
  for (const file of layers) {
    if (!existsSync(file.path)) continue
    const layer = parseSidecarFile(file, diagnostics)
    if (layer) loaded.push(layer)
  }
  const merged = mergeLayers<Record<string, unknown>>(loaded.map((layer) => layer.raw), { wholeKeys: SIDECAR_WHOLE_KEYS })
  let config: SidecarConfig
  try {
    config = SidecarConfig.parse(merged)
  } catch (error) {
    const issue = error instanceof z.ZodError ? error.issues[0] : undefined
    diagnostics.push({ level: "error", message: `The sidecar layers do not combine into a valid config and were all ignored: ${issue?.path.join(".") || "(root)"}: ${issue?.message ?? String(error)}` })
    config = emptyConfig()
  }
  return { host, layers, loaded, diagnostics, config }
}

/** The combined sidecar for a context. A bad file leaves a diagnostic and is left out; nothing throws. */
export function loadSidecarLayers(ctx: LayerContext, host: HostGeneration): SidecarConfig {
  return loadSidecarSource(ctx, host).config
}

/** The combined sidecar, or an empty one: for runtime paths that must keep working on a bad file. */
export function safeLoadSidecarLayers(ctx: LayerContext, host: HostGeneration): SidecarConfig {
  try {
    return loadSidecarLayers(ctx, host)
  } catch {
    return emptyConfig()
  }
}

/** The file Save writes to by default: the project's own when it has one (the closest), else the global file. */
export function defaultSidecarTarget(source: SidecarSource): FileLayer {
  const own = [...source.loaded].reverse().find((layer) => layer.kind === "project" || layer.kind === "opencode-dir")
  return own ?? source.layers[0]
}

/** True when a path addresses an entry a layer can only switch off: a parent, a variant, a profile or a model preset. */
function isDisableableEntry(path: Pointer): boolean {
  const [a, _b, c, d] = path
  return (path.length === 2 && (a === "agents" || a === "profiles" || a === "models")) || (path.length === 4 && a === "agents" && c === "variants")
}

/** A change inside a whole-key block is written as that whole block. */
function widenToWholeKey(change: LayerChange, edited: unknown): LayerChange {
  const index = change.path.findIndex((segment) => SIDECAR_WHOLE_KEYS.has(String(segment)))
  if (index < 0 || change.op !== "set") return change
  const path = change.path.slice(0, index + 1)
  return { op: "set", path, value: getIn(edited, path) }
}

export type SidecarSaveReport = {
  path: string
  changed: boolean
  created: boolean
  /** Changes that were not written because they would remove something a lower layer defines. */
  skipped: LayerChange[]
}

/**
 * Writes what changed between `baseline` and `edited` into ONE layer file,
 * leaving every other layer alone, and edits that file surgically (its
 * comments and formatting stay). A whole-key block is written whole; an
 * entry (parent, variant, profile, preset) a lower layer also defines is
 * never deleted, it gets `disable: true` here instead so it cannot reappear
 * from below. Other removals of inherited values are reported in `skipped`,
 * not written. A target file with JSONC errors is refused (the file is left
 * as it is).
 */
export function saveSidecarEdits(options: { source: SidecarSource; target: FileLayer; baseline: unknown; edited: unknown; backup?: boolean }): SidecarSaveReport {
  const { target } = options
  // Without the as-loaded baseline every value would look new and the whole
  // config would land in one file, so this refuses instead of guessing.
  if (!isPlainObject(options.baseline)) throw new Error("saveSidecarEdits needs the baseline: the combined config as it was loaded")
  const existed = existsSync(target.path)
  const previousText = existed ? readFileSync(target.path, "utf8") : ""
  const report = parseJsonc(previousText)
  // An empty file is a new document, not a broken one.
  if (previousText.trim() && report.errors.length > 0) throw new Error(`${target.path} has JSONC parse errors (${report.errors[0]}); fix the file before saving into it`)
  const raw = (isPlainObject(report.data) ? report.data : {}) as Record<string, unknown>
  const order = new Map(options.source.layers.map((layer, index) => [layer.path, index]))
  const targetRank = order.get(target.path) ?? 0
  const lower = options.source.loaded.filter((layer) => (order.get(layer.path) ?? 0) < targetRank)
  const skipped: LayerChange[] = []
  const ops: EditOp[] = []
  for (const change of diffLayers(options.baseline, options.edited).map((item) => widenToWholeKey(item, options.edited))) {
    if (change.op === "set") {
      ops.push({ op: "set", path: change.path.map((segment) => segment as string | number), value: change.value })
      continue
    }
    const path = change.path.map((segment) => segment as string | number)
    if (isDisableableEntry(change.path)) {
      // An entry a lower layer also defines is switched off here, never
      // deleted: deleting would only uncover the lower copy. One this file
      // defines alone is really deleted.
      if (lower.some((layer) => getIn(layer.raw, change.path) !== undefined)) ops.push({ op: "set", path: [...path, "disable"], value: true })
      else if (getIn(raw, change.path) !== undefined) ops.push({ op: "delete", path })
      continue
    }
    if (getIn(raw, change.path) !== undefined) ops.push({ op: "delete", path })
    else skipped.push(change)
  }
  if (ops.length === 0) return { path: target.path, changed: false, created: false, skipped }
  const next = applyOpsToData(raw, ops)
  const checked = SidecarConfig.safeParse(next)
  if (!checked.success) {
    const issue = checked.error.issues[0]
    throw new Error(`The edit would leave ${target.path} invalid: ${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "invalid value"}`)
  }
  const result = editConfigFile(target.path, ops, { reason: "agent-variants", backup: options.backup === false ? undefined : rollingBackup(".bak") })
  if (!result.ok) throw new Error(`${target.path}: ${result.error}`)
  if (existed && isGlobalSidecar(target.path)) {
    try {
      writePatchBackup(SidecarConfig.parse(raw), checked.data, backupJournalPath())
    } catch {
      // The file is written; a journal problem must not fail the save.
    }
  }
  return { path: target.path, changed: true, created: !existed, skipped }
}

function isGlobalSidecar(path: string): boolean {
  return sameDir(dirname(path), defaultConfigDir())
}

/** Writes one value into the layer that owns `under` (the highest layer defining it; the global file when none does). Returns an error message, or undefined on success. */
export function writeSidecarValue(source: SidecarSource, under: Pointer, pointer: Pointer, value: unknown): string | undefined {
  let owner: SidecarLayer | undefined
  for (const layer of [...source.loaded].reverse()) {
    if (getIn(layer.raw, under) !== undefined) {
      owner = layer
      break
    }
  }
  const target = owner ?? source.layers[0]
  try {
    const before = existsSync(target.path) ? readFileSync(target.path, "utf8") : ""
    const raw = parseJsoncObject(before) ?? {}
    SidecarConfig.parse(setIn(raw, pointer, value))
    const result = editConfigFile(target.path, [{ op: "set", path: pointer.map((segment) => segment as string | number), value }], { reason: "agent-variants" })
    return result.ok || result.error === "no changes were produced" ? undefined : `${target.path}: ${result.error}`
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export function emptyBackupJournal(): BackupJournal {
  return { version: 1, patch_limit: 50, patches: [], full: [] }
}

export function loadBackupJournal(filePath = backupJournalPath()) {
  if (!existsSync(filePath)) return emptyBackupJournal()
  return BackupJournal.parse(JSON.parse(readFileSync(filePath, "utf8")))
}

export function saveBackupJournal(journal: BackupJournal, filePath = backupJournalPath()) {
  const parsed = BackupJournal.parse(journal)
  mkdirSync(dirname(filePath), { recursive: true })
  const temp = `${filePath}.tmp`
  writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`)
  renameSync(temp, filePath)
}

export function hashConfig(config: SidecarConfig) {
  return createHash("sha256").update(stableStringify(SidecarConfig.parse(config))).digest("hex")
}

export function createFullBackup(config: SidecarConfig, input?: { label?: string; filePath?: string }) {
  const journal = loadBackupJournal(input?.filePath)
  journal.full.unshift({
    type: "full",
    id: new Date().toISOString(),
    timestamp: new Date().toISOString(),
    hash: hashConfig(config),
    label: input?.label,
    config: SidecarConfig.parse(config),
  })
  saveBackupJournal(journal, input?.filePath)
  return journal
}

export function deleteFullBackup(id: string, filePath = backupJournalPath()) {
  const journal = loadBackupJournal(filePath)
  journal.full = journal.full.filter((entry) => entry.id !== id)
  saveBackupJournal(journal, filePath)
  return journal
}

export function deleteAllFullBackups(filePath = backupJournalPath()) {
  const journal = loadBackupJournal(filePath)
  journal.full = []
  saveBackupJournal(journal, filePath)
  return journal
}

export function reconstructPatchBackup(index: number, current: SidecarConfig, journal = loadBackupJournal()) {
  let config = SidecarConfig.parse(current)
  for (const [entryIndex, entry] of journal.patches.entries()) {
    const currentHash = hashConfig(config)
    if (currentHash !== entry.after_hash) {
      return { ok: false as const, message: `Hash mismatch at patch ${entryIndex + 1}. Current config is ${currentHash.slice(0, 8)}, expected ${entry.after_hash.slice(0, 8)}.` }
    }
    config = applyBackupOperations(config, entry.reverse_patch)
    const restoredHash = hashConfig(config)
    if (restoredHash !== entry.before_hash) {
      return { ok: false as const, message: `Patch ${entryIndex + 1} restored ${restoredHash.slice(0, 8)}, expected ${entry.before_hash.slice(0, 8)}.` }
    }
    if (entryIndex === index) return { ok: true as const, config, consumed: entryIndex + 1 }
  }
  return { ok: false as const, message: "Patch backup was not found." }
}

export function restorePatchBackup(index: number, config: SidecarConfig, input?: { journal?: BackupJournal; filePath?: string }) {
  const journal = input?.journal ?? loadBackupJournal(input?.filePath)
  const restored = reconstructPatchBackup(index, config, journal)
  if (!restored.ok) return restored
  journal.patches = journal.patches.slice(restored.consumed)
  saveBackupJournal(journal, input?.filePath)
  return restored
}

export function saveSidecar(config: SidecarConfig, filePath = defaultSidecarPath(), options?: { backup?: boolean }) {
  const parsed = SidecarConfig.parse(config)
  const previous = existsSync(filePath) ? loadSidecar(filePath) : undefined
  if (previous && stableStringify(previous) === stableStringify(parsed)) return { changed: false }
  mkdirSync(dirname(filePath), { recursive: true })
  if (previous && options?.backup !== false) writePatchBackup(previous, parsed, backupJournalPath(dirname(filePath)))
  const temp = `${filePath}.tmp`
  writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`)
  renameSync(temp, filePath)
  return { changed: true }
}

function writePatchBackup(previous: SidecarConfig, next: SidecarConfig, filePath: string) {
  const reverse = diffReverse(previous, next)
  if (reverse.operations.length === 0) return
  const journal = loadBackupJournal(filePath)
  const now = new Date().toISOString()
  journal.patches.unshift({
    type: "patch",
    id: now,
    timestamp: now,
    before_hash: hashConfig(previous),
    after_hash: hashConfig(next),
    changed_paths: reverse.changed_paths,
    reverse_patch: reverse.operations,
  })
  journal.patches = journal.patches.slice(0, journal.patch_limit)
  saveBackupJournal(journal, filePath)
}

function diffReverse(previous: unknown, next: unknown, path: BackupOperation["path"] = []): { operations: BackupOperation[]; changed_paths: string[] } {
  if (stableStringify(previous) === stableStringify(next)) return { operations: [], changed_paths: [] }
  if (!isPlainObject(previous) || !isPlainObject(next)) {
    return {
      operations: [{ op: previous === undefined ? "remove" : next === undefined ? "add" : "replace", path, value: previous }],
      changed_paths: [formatPath(path)],
    }
  }
  return [...new Set([...Object.keys(previous), ...Object.keys(next)])]
    .map((key) => diffReverse(previous[key], next[key], [...path, key]))
    .reduce(
      (acc, item) => ({ operations: [...acc.operations, ...item.operations], changed_paths: [...acc.changed_paths, ...item.changed_paths] }),
      { operations: [] as BackupOperation[], changed_paths: [] as string[] },
    )
}

function applyBackupOperations(config: SidecarConfig, operations: BackupOperation[]) {
  const result = structuredClone(config) as Record<string, unknown>
  for (const operation of operations) applyBackupOperation(result, operation)
  return SidecarConfig.parse(result)
}

function applyBackupOperation(target: Record<string, unknown>, operation: BackupOperation) {
  const parent = operation.path.slice(0, -1).reduce((cursor, segment) => {
    if (!isPlainObject(cursor[segment])) cursor[segment] = {}
    return cursor[segment] as Record<string | number, unknown>
  }, target as Record<string | number, unknown>)
  const key = operation.path.at(-1)
  if (key === undefined) return
  if (operation.op === "remove") {
    delete parent[key]
    return
  }
  parent[key] = operation.value
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function isPlainObject(value: unknown): value is Record<string | number, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function formatPath(path: BackupOperation["path"]) {
  return path.length === 0 ? "<root>" : path.join(".")
}

export function renderTemplate(input: string | undefined, context?: TemplateContext) {
  if (!input || !context) return input
  const values: Record<string, string> = {
    parent: context.parent,
    alias: context.alias ?? "",
    variant_key: context.variant_key ?? "",
    model: context.model ?? "",
    model_label: context.model_label ?? context.model ?? "",
    routed_agent: context.routed_agent ?? context.parent,
  }
  return input.replace(/\{(parent|alias|variant_key|model|model_label|routed_agent)\}/g, (_, key: string) => values[key] ?? "")
}

export function applyTextPatch(
  base: string | undefined,
  patch: Pick<AgentPatch, "description" | "description_prepend" | "description_append">,
  context?: TemplateContext,
) {
  const text = patch.description ?? base ?? ""
  return [patch.description_prepend, text, patch.description_append]
    .map((item) => renderTemplate(item, context))
    .filter((item) => item && item.length > 0)
    .join(" ")
    .trim()
}

export function applyPromptPatch(
  base: string | undefined,
  patch: Pick<AgentPatch, "prompt" | "prompt_prepend" | "prompt_append">,
  context?: TemplateContext,
) {
  const text = patch.prompt ?? base ?? ""
  return [patch.prompt_prepend, text, patch.prompt_append]
    .map((item) => renderTemplate(item, context))
    .filter((item) => item && item.length > 0)
    .join("\n\n")
    .trim()
}

export function resolveModel(input: string | undefined, config: SidecarConfig) {
  if (!input) return
  const shortcut = config.models[input]
  return shortcut && shortcut.disable !== true ? shortcut.model : input
}

/** A model shortcut by name, unless it is switched off. */
export function enabledModelShortcut(config: SidecarConfig, name: string | undefined) {
  const shortcut = name ? config.models[name] : undefined
  return shortcut && shortcut.disable !== true ? shortcut : undefined
}

export function applyModelPresetPatch(patch: AgentPatch, config: SidecarConfig): AgentPatch {
  const preset = enabledModelShortcut(config, patch.model)
  if (!preset) return patch
  return Object.fromEntries(
    PATCH_FIELDS.flatMap((field) => {
      const value = patchHasValue(patch, field)
        ? patch[field]
        : field === "model"
          ? patch.model
          : preset[field as keyof ModelShortcut]
      return value === undefined ? [] : [[field, value]]
    }),
  ) as AgentPatch
}

export function modelLabel(input: string | undefined, config: SidecarConfig) {
  if (!input) return "the configured model"
  const shortcut = enabledModelShortcut(config, input)
  return shortcut?.label ?? shortcut?.model ?? input
}

export function splitModelRef(model: string | undefined) {
  if (!model) return
  const [providerID, ...modelParts] = model.split("/")
  if (!providerID || modelParts.length === 0) return
  return { providerID, modelID: modelParts.join("/") }
}

export function variantName(parent: string, key: string, variant: Pick<VariantConfig, "name">) {
  return variant.name?.trim() || `${parent}-${key}`
}

function presetByKey(key: string | undefined) {
  return SELECTION_PRESETS.find((preset) => preset.key === key)
}

function normalizePresetText(input: string) {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
}

function hasAnyToken(input: string, tokens: string[]) {
  const padded = ` ${normalizePresetText(input)} `
  return tokens.some((token) => padded.includes(` ${normalizePresetText(token)} `))
}

function hasAnyPhrase(input: string, phrases: string[]) {
  const normalized = normalizePresetText(input)
  return phrases.some((phrase) => normalized.includes(normalizePresetText(phrase)))
}

function modelSelectionSource(model: string | undefined, config: SidecarConfig) {
  const resolved = resolveModel(model, config)
  const rawModelID = splitModelRef(model)?.modelID
  const resolvedModelID = splitModelRef(resolved)?.modelID
  const shortcut = enabledModelShortcut(config, model)
  return [shortcut ? model : undefined, rawModelID, resolvedModelID, shortcut?.label].filter(Boolean).join(" ")
}

export function inferredSelectionPreset(parent: string, key: string, variant: Pick<VariantConfig, "name" | "model" | "variant">, config: SidecarConfig) {
  const explicitSource = [key, variant.name].filter(Boolean).join(" ")
  const modelSource = modelSelectionSource(variant.model, config)
  const modelVariant = variant.variant ?? ""

  if (hasAnyToken(explicitSource, ["verify", "verification", "review", "check", "audit", "critic", "second", "judge"]) || hasAnyPhrase(explicitSource, ["second opinion"])) return presetByKey("verification")
  if (hasAnyToken(explicitSource, ["parallel", "compare", "crosscheck", "dual", "multi"]) || hasAnyPhrase(explicitSource, ["cross check", "side by side"])) return presetByKey("parallel")
  if (hasAnyToken(explicitSource, ["strict", "adversarial", "skeptic", "skeptical", "risk", "regression"])) return presetByKey("strict-review")
  if (hasAnyToken(explicitSource, ["conservative", "safe", "minimal", "compat", "compatibility", "lowrisk"]) || hasAnyPhrase(explicitSource, ["low risk", "minimal change"])) return presetByKey("conservative")
  if (hasAnyToken(explicitSource, ["creative", "alternative", "alternatives", "brainstorm", "broad", "design"])) return presetByKey("creative")
  if (hasAnyToken(explicitSource, ["synthesis", "synthesize", "summary", "summarize", "reconcile", "combine"])) return presetByKey("synthesis")

  // Canonical tier names are explicit user intent and override capability inference.
  if (hasAnyToken(explicitSource, ["heavy"])) return presetByKey("heavy")
  if (hasAnyToken(explicitSource, ["basic"])) return presetByKey("basic")
  if (hasAnyToken(explicitSource, ["light"])) return presetByKey("light")
  if (hasAnyToken(explicitSource, ["flash"])) return presetByKey("flash")

  // Model capability inference. Tier philosophy:
  // - light  = weaker sibling of the MAIN model family (mini, terra, sonnet, "-light" names)
  // - flash  = distinct fast/secondary model, speed-optimized but not dumb (flash-class + speed words)
  // - basic  = genuinely small/low-capability lines (nano, luna, haiku, lite)
  // - heavy  = flagship lines (sol, opus, fable, max/reasoning)
  const modelLooksBasic = hasAnyToken(modelSource, ["luna", "nano", "micro", "tiny", "haiku", "lite"])
  if (modelLooksBasic) return presetByKey("basic")

  const modelLooksFlash = hasAnyToken(modelSource, ["flash", "fast", "quick", "small", "cheap", "budget", "economy", "low"])
  if (modelLooksFlash) return presetByKey("flash")

  const modelLooksLight = hasAnyToken(modelSource, ["terra", "mini", "sonnet", "light"])
  if (modelLooksLight) return presetByKey("light")

  if (hasAnyToken(modelSource, ["sol", "heavy", "deep", "strong", "strongest", "pro", "max", "opus", "fable", "xhigh"]) || hasAnyPhrase(modelSource, ["gpt 5 6", "gpt 5 5", "gpt 5", "gpt5", "reasoning"])) return presetByKey("heavy")

  if (hasAnyToken(modelVariant, ["nano", "micro", "tiny"])) return presetByKey("basic")
  if (hasAnyToken(modelVariant, ["low", "fast", "lite", "light", "economy", "small", "mini"])) return presetByKey("flash")
  if (hasAnyToken(modelVariant, ["high", "xhigh", "max", "pro", "reasoning", "thinking"])) return presetByKey("heavy")

  const explicitHeavy = hasAnyToken(explicitSource, ["heavy", "deep", "strong", "strongest", "pro", "max", "opus", "fable", "reason", "reasoning", "thinking"])
  const explicitBasic = hasAnyToken(explicitSource, ["entry", "utility", "lookup", "finder", "find", "file", "files", "locate", "extract", "extraction", "retrieval", "data", "clerical", "volume", "luna", "nano", "micro", "tiny", "haiku", "lite"])
  const explicitFlash = hasAnyToken(explicitSource, ["fast", "flash", "quick", "small", "cheap", "budget", "economy"])
  const explicitLight = hasAnyToken(explicitSource, ["light", "mini", "terra", "sonnet"])
  if (explicitHeavy) return presetByKey("heavy")
  if (explicitBasic) return presetByKey("basic")
  if (explicitFlash) return presetByKey("flash")
  if (explicitLight) return presetByKey("light")
}

export function selectionPresetText(parent: string, key: string, variant: VariantConfig, config: SidecarConfig, presetKey?: string) {
  const preset = presetByKey(presetKey) ?? inferredSelectionPreset(parent, key, variant, config)
  if (!preset) return `Use {alias} when this configured variant is a better fit than {parent}. If the user explicitly asks for {alias}, call this exact subagent.`
  return preset.text
}

export function generatedVariantBase(parent: string, key: string, variant: VariantConfig, config: SidecarConfig, presetKey?: string) {
  const alias = variantName(parent, key, variant)
  return `Variant agent ${alias}. Runs the ${parent} workflow using ${modelLabel(variant.model, config)}. ${selectionPresetText(parent, key, variant, config, presetKey)}`
}

export function templateContext(parent: string, key: string | undefined, variant: Pick<VariantConfig, "name" | "model">, config: SidecarConfig) {
  const model = resolveModel(variant.model, config)
  const alias = key ? variantName(parent, key, variant) : parent
  return {
    parent,
    alias,
    variant_key: key,
    model,
    model_label: modelLabel(variant.model, config),
    routed_agent: parent,
  } satisfies TemplateContext
}

export function generatedVariantDescription(parent: string, key: string, variant: VariantConfig, config: SidecarConfig) {
  const context = templateContext(parent, key, variant, config)
  const base = variant.description ?? generatedVariantBase(parent, key, variant, config)
  return [variant.description_prepend, base, variant.description_append]
    .map((item) => renderTemplate(item, context))
    .filter((item) => item && item.length > 0)
    .join(" ")
    .trim()
}

export function generatedParentDescription(baseDescription: string | undefined, parent: string, aliases: string[]) {
  const base = baseDescription?.trim() || BUILTIN_AGENT_DESCRIPTIONS[parent] || ""
  if (aliases.length === 0) return base
  const suffix = `Variants of this agent: ${aliases.join(", ")}. If the user explicitly asks for one of them, call that variant instead of ${parent}.`
  if (base.includes(suffix)) return base
  return [base, suffix].filter(Boolean).join(" ")
}

export function modelCatalogFromProviders(providers: unknown): ModelCatalog {
  const catalog: ModelCatalog = { providers: new Set(), providersWithModelList: new Set(), refs: new Set(), variants: new Map() }
  const source = (() => {
    if (Array.isArray(providers)) return providers
    if (providers && typeof providers === "object") {
      const record = providers as Record<string, unknown>
      if (Array.isArray(record.providers)) return record.providers
      if (Array.isArray(record.all)) return record.all
    }
    return Object.entries((providers ?? {}) as Record<string, unknown>).map(([id, value]) => ({ id, ...(value as object) }))
  })()
  const list = source
  for (const provider of list as Array<Record<string, unknown>>) {
    const providerID = typeof provider.id === "string" ? provider.id : undefined
    if (!providerID) continue
    catalog.providers.add(providerID)
    const models = provider.models as Record<string, { id?: string; variants?: Record<string, unknown> }> | undefined
    if (!models || Object.keys(models).length === 0) continue
    catalog.providersWithModelList.add(providerID)
    for (const [key, value] of Object.entries(models)) {
      const refs = [`${providerID}/${key}`, typeof value.id === "string" ? `${providerID}/${value.id}` : undefined].filter((ref): ref is string => !!ref)
      for (const ref of refs) {
        catalog.refs.add(ref)
        if (value.variants && Object.keys(value.variants).length > 0) catalog.variants.set(ref, new Set(Object.keys(value.variants)))
      }
    }
  }
  return catalog
}

export function validateModelShape(modelInput: string | undefined, config: SidecarConfig) {
  const model = resolveModel(modelInput, config)
  if (!model) return
  const split = splitModelRef(model)
  if (!split) return `Model "${model}" must use provider/model format.`
}

export function validateModel(modelInput: string | undefined, config: SidecarConfig, catalog: ModelCatalog) {
  const shapeIssue = validateModelShape(modelInput, config)
  if (shapeIssue) return shapeIssue
  const model = resolveModel(modelInput, config)
  if (!model) return
  const split = splitModelRef(model)
  if (!split) return
  if (!catalog.providers.has(split.providerID)) return `Provider "${split.providerID}" is not configured for model "${model}".`
  if (catalog.providersWithModelList.has(split.providerID) && !catalog.refs.has(model)) return `Model "${model}" was not found in provider "${split.providerID}".`
}

export function validateModelVariant(modelInput: string | undefined, variant: string | undefined, config: SidecarConfig, catalog: ModelCatalog) {
  if (!variant) return
  const model = resolveModel(modelInput, config)
  if (!model) return
  const variants = catalog.variants.get(model)
  if (variants && variants.size > 0 && !variants.has(variant)) return `Variant "${variant}" was not found for model "${model}".`
}

export function isSubagentCapableMode(mode: AgentMode | undefined) {
  return mode !== "primary"
}

function unknownFlagKeys(flags: Record<string, boolean> | undefined) {
  if (!flags) return []
  return Object.keys(flags).filter((key) => !isPatchField(key))
}

function aliasIssue(alias: string) {
  if (alias.trim().length === 0) return "Alias is empty after trimming."
  if (alias !== alias.trim()) return `Alias "${alias}" has leading or trailing whitespace.`
  if (/\s/.test(alias)) return `Alias "${alias}" contains whitespace.`
  if (/[\u0000-\u001f\u007f]/.test(alias)) return `Alias "${alias}" contains control characters.`
}

function validatePatchModel(label: string, patch: AgentPatch, config: SidecarConfig, catalog: ModelCatalog) {
  return [
    validateModel(patch.model, config, catalog),
    validateModelVariant(patch.model, patch.variant, config, catalog),
  ].filter((item): item is string => !!item).map((issue) => `${label}: ${issue}`)
}

export function diagnoseConfig(config: SidecarConfig, input: { agents: string[]; providers: unknown; pluginEntries?: unknown[]; agentModes?: Record<string, AgentMode> }) {
  const diagnostics: Diagnostic[] = []
  const catalog = modelCatalogFromProviders(input.providers)
  const knownAgents = new Set([...Object.keys(BUILTIN_AGENT_DESCRIPTIONS), ...input.agents])
  const generated = new Map<string, { agent: string; variant: string }>()

  if (!input.pluginEntries?.some((entry) => String(Array.isArray(entry) ? entry[0] : entry).includes("agent-variants"))) {
    diagnostics.push({ level: "warning", message: "Agent Variants plugin was not found in loaded plugin entries." })
  }

  diagnostics.push({ level: "info", message: `Debug mode is ${config.debug ? "enabled" : "disabled"}.` })

  for (const [key, preset] of Object.entries(config.models)) {
    if (preset.disable === true) diagnostics.push({ level: "info", message: `Model preset "${key}" is disabled; variants naming it run on the preset name itself until it is enabled again.` })
    for (const issue of validatePatchModel(`Model preset "${key}"`, preset, config, catalog)) {
      diagnostics.push({ level: "warning", message: issue })
    }
  }

  // Profile diagnostics.
  const manualProfile = config.routing.activeProfile
  if (manualProfile !== undefined && !config.profiles[manualProfile]) {
    diagnostics.push({ level: "error", message: `routing.activeProfile "${manualProfile}" does not match any profile; automatic model matching is suppressed until the pin is cleared.` })
  } else if (manualProfile !== undefined && config.profiles[manualProfile]?.disable === true) {
    diagnostics.push({ level: "error", message: `routing.activeProfile "${manualProfile}" is disabled; no profile is active and automatic model matching is suppressed until the pin is cleared or the profile is enabled.` })
  }
  const seenMatches = new Map<string, string>()
  for (const [name, profile] of Object.entries(config.profiles)) {
    if (profile.disable === true) diagnostics.push({ level: "info", message: `Profile "${name}" is disabled and never activates.` })
    if (profile.match) {
      const key = `${profile.match.model}|${typeof profile.match.variant === "string" ? profile.match.variant : Array.isArray(profile.match.variant) ? [...profile.match.variant].sort().join(",") : "*"}`
      const previous = seenMatches.get(key)
      if (previous) {
        diagnostics.push({ level: "info", message: `Profiles "${previous}" and "${name}" match the same primary model/variant; the later profile ("${name}") wins (ordered, last-match-wins).` })
      } else {
        seenMatches.set(key, name)
      }
      const shapeIssue = validateModelShape(profile.match.model, config)
      if (shapeIssue) diagnostics.push({ level: "warning", message: `Profile "${name}" match model is invalid: ${shapeIssue}` })
    }
    for (const [agent, agentEntry] of Object.entries(profile.agents)) {
      if (!knownAgents.has(agent)) diagnostics.push({ level: "warning", agent, message: `Profile "${name}" patches agent "${agent}" which is not a known built-in or configured agent.` })
      for (const issue of validatePatchModel(`Profile "${name}" parent "${agent}"`, applyModelPresetPatch(overlayProfilePatch({}, agentEntry.parent), config), config, catalog)) {
        diagnostics.push({ level: "warning", agent, message: issue })
      }
      for (const [key, variantPatch] of Object.entries(agentEntry.variants)) {
        for (const issue of validatePatchModel(`Profile "${name}" variant "${agent}/${key}"`, applyModelPresetPatch(overlayProfilePatch({}, variantPatch), config), config, catalog)) {
          diagnostics.push({ level: "warning", agent, variant: key, message: issue })
        }
        if (!config.agents[agent]?.variants[key]) {
          diagnostics.push({ level: "warning", agent, variant: key, message: `Profile "${name}" overrides variant "${key}" of agent "${agent}", but that variant does not exist in the global default config.` })
        }
      }
    }
  }

  try {
    const journal = loadBackupJournal()
    diagnostics.push({ level: "info", message: `Backup journal has ${journal.patches.length} patch restore point(s) and ${journal.full.length} full backup(s).` })
    if (journal.patches.length > 0) {
      const restored = reconstructPatchBackup(0, config, journal)
      if (!restored.ok) diagnostics.push({ level: "warning", message: `Backup journal hash check failed: ${restored.message}` })
    }
  } catch (err) {
    diagnostics.push({ level: "warning", message: `Backup journal could not be read: ${err instanceof Error ? err.message : String(err)}` })
  }

  for (const [agent, entry] of Object.entries(config.agents)) {
    if (!knownAgents.has(agent)) diagnostics.push({ level: "warning", agent, message: `Parent agent "${agent}" is not a known built-in or configured agent.` })
    if (!isSubagentCapableMode(input.agentModes?.[agent])) diagnostics.push({ level: "warning", agent, message: `Parent agent "${agent}" is primary-only and will not be callable by the task tool.` })
    if (entry.disable) diagnostics.push({ level: "info", agent, message: `Parent "${agent}" is disabled in sidecar config.` })
    if (!entry.disable && entry.disable_base) {
      const enabledVariants = Object.entries(entry.variants).filter(([, variant]) => variant.disable !== true)
      if (enabledVariants.length === 0) {
        diagnostics.push({ level: "warning", agent, message: `Parent "${agent}" has the base disabled but no enabled variants - the agent is unreachable. Disable it fully or enable a variant.` })
      } else {
        const names = enabledVariants.map(([key, variant]) => variantName(agent, key, variant)).join(", ")
        if (entry.default_variant !== undefined) {
          const hit = enabledVariants.find(([key]) => key === entry.default_variant)
          if (hit) {
            diagnostics.push({ level: "info", agent, message: `Parent "${agent}" base is disabled - variants only (${names}). Direct calls are rerouted to "${variantName(agent, hit[0], hit[1])}" instead of rejected.` })
          } else {
            diagnostics.push({ level: "warning", agent, message: `Parent "${agent}" default_variant "${entry.default_variant}" does not match an enabled variant - direct calls fall back to the reject-with-list behavior.` })
          }
        } else {
          diagnostics.push({ level: "info", agent, message: `Parent "${agent}" base is disabled - variants only (${names}). Direct calls are rejected with the variant list.` })
        }
      }
    }
    if (!entry.disable && !entry.disable_base && entry.default_variant !== undefined) {
      diagnostics.push({ level: "info", agent, message: `Parent "${agent}" has default_variant set but the base is enabled - the fallback is inert until the base is disabled.` })
    }
    for (const key of unknownFlagKeys(entry.parent.propagate)) {
      diagnostics.push({ level: "warning", agent, message: `Parent "${agent}" has unknown propagate key "${key}".` })
    }
    for (const issue of validatePatchModel(`Parent "${agent}"`, applyModelPresetPatch(entry.parent, config), config, catalog)) {
      diagnostics.push({ level: "warning", agent, message: issue })
    }
    for (const [key, variant] of Object.entries(entry.variants)) {
      const alias = variantName(agent, key, variant)
      const issue = aliasIssue(alias)
      if (issue) diagnostics.push({ level: "warning", agent, variant: key, alias, message: issue })
      for (const inheritKey of unknownFlagKeys(variant.inherit)) {
        diagnostics.push({ level: "warning", agent, variant: key, alias, message: `Variant "${alias}" has unknown inherit key "${inheritKey}".` })
      }
      if (!isSubagentCapableMode(input.agentModes?.[agent])) diagnostics.push({ level: "warning", agent, variant: key, alias, message: `Variant "${alias}" inherits a primary-only parent and will not be callable by the task tool.` })
      for (const modelIssue of validatePatchModel(`Variant "${alias}"`, applyModelPresetPatch(effectiveVariantPatch(entry.parent, variant), config), config, catalog)) {
        diagnostics.push({ level: "warning", agent, variant: key, alias, message: `Variant "${alias}" disabled at runtime: ${modelIssue}` })
      }
      if (alias === agent) diagnostics.push({ level: "error", agent, variant: key, alias, message: `Variant "${alias}" uses the same name as its parent.` })
      const existing = generated.get(alias)
      if (existing) diagnostics.push({ level: "error", agent, variant: key, alias, message: `Variant alias "${alias}" duplicates ${existing.agent}.${existing.variant}.` })
      if (!existing) generated.set(alias, { agent, variant: key })
      if (knownAgents.has(alias) && alias !== agent) diagnostics.push({ level: "error", agent, variant: key, alias, message: `Variant alias "${alias}" conflicts with an existing agent.` })
    }
  }
  return diagnostics
}

export function fingerprint(input: { parentSessionID: string; agent: string; prompt: string; description?: string }) {
  return createHash("sha256")
    .update(input.parentSessionID)
    .update("\0")
    .update(input.agent)
    .update("\0")
    .update(input.description ?? "")
    .update("\0")
    .update(input.prompt)
    .digest("hex")
}

export function hasPromptPatch(patch: AgentPatch) {
  return patch.prompt !== undefined || patch.prompt_prepend !== undefined || patch.prompt_append !== undefined
}

export function hasRequestPatch(patch: AgentPatch) {
  return patch.model !== undefined || patch.temperature !== undefined || patch.top_p !== undefined || patch.options !== undefined
}

// --- unknown-task-id suggestions ---------------------------------------------------

/** A subagent session of the calling session, for typo correction lists. */
export type TaskCandidate = {
  id: string
  title?: string
  agent?: string
  /** The variant alias that actually ran (task metadata or model inference),
   * e.g. "general-seek" - displayed instead of the parent agent. */
  variant?: string
  /** The session's last-used model ("provider/model"), shown when the
   * variant cannot be determined. */
  model?: string
  updated?: number
  created?: number
}

/** Bounded Levenshtein distance: returns the distance only when it is <= max,
 * otherwise undefined. Early-exits per row, so long ids stay cheap. */
export function levenshteinWithin(a: string, b: string, max: number): number | undefined {
  if (Math.abs(a.length - b.length) > max) return undefined
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const value = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost)
      current.push(value)
      if (value < rowMin) rowMin = value
    }
    if (rowMin > max) return undefined
    previous = current
  }
  const distance = previous[b.length]
  return distance <= max ? distance : undefined
}

function describeCandidateAge(candidate: TaskCandidate): string {
  const timestamp = candidate.updated ?? candidate.created
  if (typeof timestamp !== "number") return ""
  const delta = Math.max(0, Date.now() - timestamp)
  const minutes = Math.round(delta / 60000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

/** Strips AV's trailing " (@alias variant)" title annotation, returning the
 * clean title and the alias (when the complete annotation is present). */
function splitTitleAnnotation(title: string): { title: string; alias?: string } {
  const parsed = parseVariantAnnotation(title)
  if (!parsed) return { title }
  return { title: stripVariantNotes(title), alias: parsed.alias }
}

/** One annotation token in any historical form:
 *   legacy  " (@general-light variant)"
 *   terse   " (@general-light)"
 *   switch  " (@general-light ← general-seek)"
 * Aliases may contain spaces (custom variant names); a token always opens
 * with "(@", so ordinary parentheticals never match. */
const ANNOTATION_TOKEN = /\(@\s*([^()@←]*?)\s*(?:\s+variant)?\s*(?:\s*←\s*([^()@←]*?))?\s*\)/g

/** OpenCode's own task-title suffix - task.ts appends " (@<agent> subagent)"
 * on agent-switch resumes, always AFTER our note. Grammatically it matches
 * the terse form (aliases allow spaces), so it must be excluded explicitly:
 * a single-word agent followed by the literal " subagent" is never ours. */
const NATIVE_TITLE_SUFFIX = /^[^\s]+ subagent$/

/** True when the parsed token is OpenCode's native title suffix, not a
 * variant annotation. Such tokens are never alias evidence; stripVariantNotes
 * still removes them for clean display (OpenCode re-appends on every
 * agent-switch resume, so nothing is lost). */
function isNativeTitleSuffix(alias: string): boolean {
  return NATIVE_TITLE_SUFFIX.test(alias)
}

export type VariantAnnotation = { alias: string; switchedFrom?: string }

/** Extracts the variant annotation from a text - the LAST VALID token wins
 * (with parroted stacks the newest append is ours). Reads every historical
 * form; OpenCode's native " (@agent subagent)" title suffix is never
 * evidence; titles may carry none. */
export function parseVariantAnnotation(text: string | undefined): VariantAnnotation | undefined {
  if (typeof text !== "string") return undefined
  let last: VariantAnnotation | undefined
  for (const match of text.matchAll(ANNOTATION_TOKEN)) {
    const alias = (match[1] ?? "").trim()
    if (alias === "" || isNativeTitleSuffix(alias)) continue
    const switchedFrom = (match[2] ?? "").trim()
    last = switchedFrom === "" ? { alias } : { alias, switchedFrom }
  }
  return last
}

/** Removes EVERY annotation token (all forms, any position). Models learn
 * the suffix from our appends and parrot it themselves; the writer strips
 * the whole stack and appends one canonical token, so titles can never grow
 * "(@x) (@x variant) (@x variant)" loops. */
export function stripVariantNotes(text: string | undefined): string {
  if (typeof text !== "string") return ""
  return text
    .replace(ANNOTATION_TOKEN, "")
    .replace(/\s{2,}/g, " ")
    .trim()
}

/** The canonical annotation the hooks append - terse by design (the legacy
 * "variant" wording taught models to parrot it). */
export function formatVariantNote(alias: string, switchedFrom?: string): string {
  return switchedFrom === undefined || switchedFrom === "" ? `(@${alias})` : `(@${alias} ← ${switchedFrom})`
}

/** Teaching line appended to cross-variant resume rejections: the explicit
 * opt-in that unlocks a deliberate switch. The tag rides the DESCRIPTION
 * (schema'd, so it survives the tool-call validation layer that strips
 * unknown args before any hook runs) and is never consumed - its replay is
 * the model's own evidence. */
export const SWITCH_TAG_RE = /\[switch\]/i
export const SWITCH_VARIANT_HINT = ` To switch variants deliberately, retry with "[switch]" in the description.`

/** Word-boundary truncation: never cuts mid-token, and drops a dangling
 * incomplete "(@..." fragment when the cut lands inside an annotation. */
function truncateTitleWordBoundary(title: string, maxLength = 40): string {
  if (title.length <= maxLength) return title
  let cut = title.slice(0, maxLength - 1)
  const lastSpace = cut.lastIndexOf(" ")
  if (lastSpace > 24) cut = cut.slice(0, lastSpace)
  cut = cut.replace(/\s*\(@[^)]*$/, "").replace(/\s+$/, "")
  return cut.length > 0 ? `${cut}…` : `${title.slice(0, maxLength - 1)}…`
}

/** Renders one candidate row. The variant column comes from the attribution
 * ladder (metadata > validated title annotation > truthful model inference);
 * the local title parse is the final fallback and is validated against the
 * live route map when provided - an unknown token never displays. */
function describeCandidate(candidate: TaskCandidate, validAliases?: Set<string>): string {
  const parts: string[] = []
  if (candidate.title) {
    const { title, alias } = splitTitleAnnotation(candidate.title)
    const shown = title.length > 40 ? truncateTitleWordBoundary(title) : title
    if (shown) parts.push(`"${shown}"`)
    // The alias embeds the parent name (explore-seek), so the parent agent
    // is dropped when the variant is known - never both.
    const validated = alias !== undefined && (validAliases === undefined || validAliases.has(alias)) ? alias : undefined
    const variant = candidate.variant ?? validated
    if (variant) {
      parts.push(variant)
    } else if (candidate.agent) {
      parts.push(candidate.model ? `${candidate.agent} (last model: ${candidate.model})` : candidate.agent)
    }
  } else if (candidate.variant) {
    parts.push(candidate.variant)
  } else if (candidate.agent) {
    parts.push(candidate.model ? `${candidate.agent} (last model: ${candidate.model})` : candidate.agent)
  }
  const age = describeCandidateAge(candidate)
  if (age) parts.push(age)
  return parts.length > 0 ? ` (${parts.join(" - ")})` : ""
}

/**
 * Builds the enriched unknown-task-id rejection. Prefix-aligned matches
 * (either id is a prefix of the other - pure truncation or tail extension,
 * no substitutions) are confident within the whole configured distance:
 * the shared prefix carries the identity, so a clipped tail is strong
 * evidence, not a fuzzy guess. Remaining matches tier by edit distance:
 * within min(2, typoDistance) edits -> confident; within typoDistance ->
 * hedged "verify the title"; both fail -> explicit "no close match" note.
 * The recent-session list (newest first, capped at suggestLimit) is always
 * appended when candidates exist. Both features can be disabled with 0.
 */
export function buildUnknownTaskIdMessage(
  bogusId: string,
  candidates: TaskCandidate[],
  options: { typoDistance: number; suggestLimit: number; variantsHint?: boolean; validAliases?: Set<string> },
): string {
  const lines: string[] = [`Unknown task id "${bogusId}" - no such session.`]
  const sorted = [...candidates].sort(
    (a, b) => (b.updated ?? b.created ?? 0) - (a.updated ?? a.created ?? 0),
  )
  if (options.typoDistance > 0 && sorted.length > 0) {
    const confidentBound = Math.min(2, options.typoDistance)
    let truncated: TaskCandidate | undefined
    let confident: { candidate: TaskCandidate; distance: number } | undefined
    let fuzzy: { candidate: TaskCandidate; distance: number } | undefined
    for (const candidate of sorted) {
      const delta = Math.abs(bogusId.length - candidate.id.length)
      if (delta > 0 && delta <= options.typoDistance && candidate.id.startsWith(bogusId)) {
        // bogus is a strict prefix of the real id: the model truncated it.
        truncated = truncated ?? candidate
        continue
      }
      if (delta > 0 && delta <= options.typoDistance && bogusId.startsWith(candidate.id)) {
        // real id is a strict prefix of bogus: hallucinated tail junk.
        if (!confident || delta < confident.distance) confident = { candidate, distance: delta }
        continue
      }
      const distance = levenshteinWithin(bogusId, candidate.id, options.typoDistance)
      if (distance === undefined) continue
      if (distance <= confidentBound) {
        if (!confident || distance < confident.distance) confident = { candidate, distance }
      } else if (!fuzzy || distance < fuzzy.distance) {
        fuzzy = { candidate, distance }
      }
    }
    if (truncated) {
      lines.push(`id looks truncated - full id: ${truncated.id}${describeCandidate(truncated, options.validAliases)} - retry with that exact id.`)
    } else if (confident) {
      lines.push(`Closest match: ${confident.candidate.id}${describeCandidate(confident.candidate, options.validAliases)} - retry with that exact id.`)
    } else if (fuzzy) {
      lines.push(`Possible match (fuzzy): ${fuzzy.candidate.id}${describeCandidate(fuzzy.candidate, options.validAliases)} - verify the title before resuming with it.`)
    } else {
      lines.push("No close match found among this session's subagent sessions.")
    }
  }
  if (options.suggestLimit > 0 && sorted.length > 0) {
    lines.push("Recent subagent sessions (newest first):")
    for (const candidate of sorted.slice(0, options.suggestLimit)) {
      lines.push(`  ${candidate.id}${describeCandidate(candidate, options.validAliases)}`)
    }
  }
  lines.push(`Or start a new task without task_id${options.variantsHint ? " (or use one of its variants)" : ""}.`)
  return lines.join("\n")
}
