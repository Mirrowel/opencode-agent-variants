/**
 * Surgical editor for OpenCode agent visibility flags (`hidden`, `disable`).
 * The unified parent-mode picker writes both flags here - OpenCode-native
 * flags belong in opencode.json, not the sidecar.
 *
 * The flags are read from every config layer OpenCode loads (the value that
 * wins is the highest layer's), and written into the layer that defines the
 * agent, so a project-defined agent is edited in the project. Unsetting a
 * flag a lower layer sets writes an explicit false on top instead of deleting
 * the key, which would only uncover the lower value. Edits are surgical
 * (comments and formatting stay, see jsonc-edit.ts); a file with JSONC errors
 * is refused, never rewritten.
 */
import { existsSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { defaultConfigDir } from "./config.js"
import { existingLayers, globalConfigDir, layerDefining, opencodeConfigLayers, type FileLayer, type HostGeneration, type LayerContext, type Pointer } from "./config-layers.js"
import { applyOpsToData, editConfigFile, getAtPath, parseJsoncObject, rollingBackup, type EditOp } from "./jsonc-edit.js"

/** v1 spells the agent table `agent` and its switch `disable`; v2 `agents` and `disabled`. */
const SPELLING: Record<HostGeneration, { table: string; remove: string }> = {
  v1: { table: "agent", remove: "disable" },
  v2: { table: "agents", remove: "disabled" },
}

export type AgentConfigFlags = { hidden?: boolean; disable?: boolean }

/** The global file flag edits fall back to: the first existing one, else opencode.json (created). */
export function globalConfigWriteTarget(configDir = defaultConfigDir()): string {
  for (const name of ["opencode.jsonc", "opencode.json", "config.json"]) {
    if (existsSync(join(configDir, name))) return join(configDir, name)
  }
  return join(configDir, "opencode.json")
}

type FlagContext = Partial<LayerContext>

function configLayers(ctx: FlagContext, host: HostGeneration): FileLayer[] {
  return existingLayers(opencodeConfigLayers({ directory: ctx.directory ?? process.cwd(), worktree: ctx.worktree, env: ctx.env }, host))
}

function readLayer(path: string): Record<string, unknown> | undefined {
  try {
    return parseJsoncObject(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

/** The effective flags of one agent: the highest layer's value for each. */
export function readAgentFlags(agent: string, ctx: FlagContext = {}, host: HostGeneration = "v1"): AgentConfigFlags {
  const { table, remove } = SPELLING[host]
  const layers = configLayers(ctx, host).map((layer) => readLayer(layer.path))
  const hiddenAt = layerDefining(layers, [table, agent, "hidden"])
  const removeAt = layerDefining(layers, [table, agent, remove])
  return {
    hidden: hiddenAt < 0 ? undefined : getAtPath(layers[hiddenAt], [table, agent, "hidden"]) === true,
    disable: removeAt < 0 ? undefined : getAtPath(layers[removeAt], [table, agent, remove]) === true,
  }
}

/** The file flag edits go to: the highest layer that defines the agent, else the global file. */
export function flagWriteTarget(agent: string, ctx: FlagContext = {}, host: HostGeneration = "v1"): string {
  const { table } = SPELLING[host]
  const layers = configLayers(ctx, host)
  const owner = layerDefining(
    layers.map((layer) => readLayer(layer.path)),
    [table, agent],
  )
  return owner >= 0 ? layers[owner].path : globalConfigWriteTarget(globalConfigDir(host, ctx.env))
}

/**
 * Writes one agent's visibility flags into the layer that defines the agent.
 * `true` sets the key; `false` deletes it there, or writes an explicit false
 * when a lower layer sets it; `undefined` leaves it unchanged. An agent entry
 * left without keys goes away, and so does an empty table.
 * Returns an error string on failure, undefined on success.
 */
export function writeAgentFlags(agent: string, flags: AgentConfigFlags, ctx: FlagContext = {}, host: HostGeneration = "v1"): string | undefined {
  const { table, remove } = SPELLING[host]
  const layers = configLayers(ctx, host)
  const target = flagWriteTarget(agent, ctx, host)
  const below = layers.slice(0, Math.max(0, layers.findIndex((layer) => layer.path === target))).map((layer) => readLayer(layer.path))
  const ops: EditOp[] = []
  for (const [flag, field] of [
    ["hidden", "hidden"],
    ["disable", remove],
  ] as const) {
    const want = flags[flag]
    if (want === undefined) continue
    const pointer: Pointer = [table, agent, field]
    const setBelow = below.some((data) => data && getAtPath(data, pointer) !== undefined)
    ops.push(want || setBelow ? { op: "set", path: pointer.map((segment) => segment as string | number), value: want } : { op: "delete", path: pointer.map((segment) => segment as string | number) })
  }
  if (ops.length === 0) return undefined
  const before = existsSync(target) ? readFileSync(target, "utf8") : ""
  const raw = parseJsoncObject(before) ?? {}
  const next = applyOpsToData(raw, ops)
  const entry = getAtPath(next, [table, agent])
  if (entry && typeof entry === "object" && Object.keys(entry).length === 0) {
    ops.push({ op: "delete", path: [table, agent] })
    const tableValue = getAtPath(applyOpsToData(raw, ops), [table])
    if (tableValue && typeof tableValue === "object" && Object.keys(tableValue).length === 0) ops.push({ op: "delete", path: [table] })
  }
  const result = editConfigFile(target, ops, { reason: "agent-variants flags", backup: existsSync(target) ? rollingBackup(".av-flag-backup") : undefined })
  return result.ok || result.error === "no changes were produced" ? undefined : `${basename(target)}: ${result.error}`
}
