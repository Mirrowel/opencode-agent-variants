import { readFileSync } from "node:fs"
import { __testAssembleAgents, __testInternals } from "../dist/index.js"
import {
  emptyConfig,
  inferredSelectionPreset,
  SELECTION_PRESETS,
  SidecarConfig,
  profileMatchesModel,
  resolveActiveProfile,
  overlayProfilePatch,
  profileVariantPatch,
  profileParentPatch,
  profileFieldSource,
  setProfileFieldIn,
  buildUnknownTaskIdMessage,
  levenshteinWithin,
  parentTuiMode,
  healSidecarBaseFlags,
  baseDisabledUnderDrift,
  applyModelPresetPatch,
  defaultSidecarTarget,
  diagnoseConfig,
  loadSidecarLayers,
  loadSidecarSource,
  pinnedProfile,
  resolveModel,
  saveSidecarEdits,
  SIDECAR_NAME,
  writeSidecarValue,
} from "../dist/config.js"
import { flagWriteTarget, readAgentFlags, writeAgentFlags } from "../dist/configflags.js"
import { currentPaletteCategory, declarePaletteCategory, reconcilePaletteCategories, __resetPaletteRegistry } from "../dist/palette-category.js"
import { applyWizardUiSettings, newWizardLayers, wizardHostOf } from "../dist/wizard.js"
import { isAgentVariantsSpec, isConfigStudioSpec, ensureTuiRegistration } from "../dist/selfwire.js"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep, dirname } from "node:path"
const path = { join, sep }
import { pathToFileURL } from "node:url"
import * as serverEntry from "../dist/server.js"
import * as tuiEntry from "../dist/tui.js"
import { assembleV2Agents, applyContextOverrides, composeVariantPatch, createV2ServerSetup, parentCloneId, resolveExecutionAgent, variantCloneId, v2CounterpartAlias, v2ResumeViolation } from "../dist/v2-server.js"

/**
 * Points every "home" a config lookup honors at the given folder until the
 * returned function runs: HOME and USERPROFILE (os.homedir), OPENCODE_TEST_HOME,
 * and XDG_CONFIG_HOME (the shared config-layers module reads it first, and CI
 * runners set it), which is cleared so no test can reach a real config folder.
 */
function fakeHome(dir) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OPENCODE_TEST_HOME: process.env.OPENCODE_TEST_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  process.env.OPENCODE_TEST_HOME = dir
  delete process.env.XDG_CONFIG_HOME
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function hardDiagnostics(assembled) {
  return assembled.diagnostics.filter((item) => item.level === "error" || /skipped|not found|was not found/i.test(item.message))
}

function assertGenerated(assembled, cfg, alias) {
  assert(cfg.agent[alias], `${alias} should be generated`)
  assert(assembled.virtualRoutes.has(alias), `${alias} should have a runtime route`)
}

function testPaletteCategory() {
  __resetPaletteRegistry()

  // Single plugin declared: own name, applied to its command immediately.
  const avCommand = { category: "" }
  const first = declarePaletteCategory("Agent Variants", avCommand)
  assert(first === "Agent Variants", "lone declaration returns its own name")
  assert(avCommand.category === "Agent Variants", "lone declaration stamps its command")

  // Second plugin declares later: both commands mutate to the identical join.
  const studioCommand = { category: "" }
  const second = declarePaletteCategory("Config Studio", studioCommand)
  assert(second === "Agent Variants & Config Studio", "second declaration returns the join")
  assert(avCommand.category === "Agent Variants & Config Studio", "earlier command mutated to the join")
  assert(studioCommand.category === "Agent Variants & Config Studio", "new command stamped with the join")
  assert(currentPaletteCategory() === "Agent Variants & Config Studio", "live getter matches")

  // Third plugin: deterministic alphabetical three-way join everywhere.
  const soukCommand = { category: "" }
  declarePaletteCategory("Souk", soukCommand)
  const expected = "Agent Variants, Config Studio & Souk"
  assert(soukCommand.category === expected, "three-way join stamped")
  assert(avCommand.category === expected && studioCommand.category === expected, "all earlier commands mutated to the three-way join")

  // Duplicate declaration of a known label: no duplicate in the join.
  declarePaletteCategory("Agent Variants")
  assert(currentPaletteCategory() === expected, "duplicate label does not duplicate in the join")

  // Reconcile is idempotent and repairs stale categories (v1 `category`
  // field and the v2 `group` field stay in sync).
  avCommand.category = "stale"
  reconcilePaletteCategories()
  assert(avCommand.category === expected, "reconcile repairs stale categories")
  assert(avCommand.group === expected, "reconcile stamps the v2 group field")

  __resetPaletteRegistry()
  assert(currentPaletteCategory() === "", "reset clears the registry")
}

// ---------------------------------------------------------------------------
// OpenCode v2 dual-target surface
// ---------------------------------------------------------------------------

function testDualEntryModules() {
  // v2 server module validation: default must be {id, setup} — excess keys
  // (the v1 `server` factory) are ignored by the Effect Schema decode.
  const serverModule = serverEntry.default
  assert(typeof serverModule === "object" && serverModule !== null, "server entry default is a record")
  assert(serverModule.id === "agent-variants", "server entry carries the plugin id")
  assert(typeof serverModule.setup === "function", "server entry exposes a v2 setup function")

  // v1 server detect-mode validation (packages/opencode readV1Plugin, detect):
  // default record → reads .server (must be a function) → reads .tui (must be
  // undefined here) → the both-present rejection can never fire.
  assert(typeof serverModule.server === "function", "server entry exposes the v1 server factory")
  assert(serverModule.tui === undefined, "server entry must not advertise a tui export (v1 both-present rejection)")

  // v2 TUI validation (packages/tui isPlugin): id non-empty string + setup
  // function; excess `tui` ignored.
  const tuiModule = tuiEntry.default
  assert(typeof tuiModule === "object" && tuiModule !== null, "tui entry default is a record")
  assert(typeof tuiModule.id === "string" && tuiModule.id.length > 0, "tui entry carries a non-empty id")
  assert(typeof tuiModule.setup === "function", "tui entry exposes a v2 setup function")

  // v1 TUI strict-mode validation: default record + tui function required,
  // no server key (strict mode rejects a non-function server, and the
  // both-present rejection would fire if both existed).
  assert(typeof tuiModule.tui === "function", "tui entry exposes the v1 tui factory")
  assert(tuiModule.server === undefined, "tui entry must not carry a server export")
}

function stubV2Editor(agents) {
  const map = new Map()
  for (const [id, info] of Object.entries(agents ?? {})) map.set(id, structuredClone(info))
  const defaults = (id) => ({ id, name: id, request: { settings: {}, headers: {}, body: {} }, mode: "primary", hidden: false, permissions: [] })
  return {
    map,
    list: () => [...map.values()],
    get: (id) => map.get(id),
    default: (id) => {
      if (id !== undefined) map.set(id, defaults(id))
    },
    remove: (id) => map.delete(id),
    update(id, fn) {
      const agent = structuredClone(map.get(id) ?? defaults(id))
      fn(agent)
      map.set(id, agent)
    },
  }
}

function v2TestSidecar() {
  const config = emptyConfig()
  config.agents = {
    build: {
      parent: { model: "zai/glm-5.4" },
      variants: {
        fast: { model: "zai/glm-4.7-flash", prompt_prepend: "Fast mode.", temperature: 0.3, top_p: 0.9, options: { thinking: { type: "enabled" } } },
        plain: { temperature: 0.2 },
      },
    },
    dyn: {
      parent: {},
      variants: { lite: { model: "zai/glm-4.7-flash", prompt_prepend: "Lite mode." } },
    },
  }
  config.profiles = {
    night: {
      match: { model: "zai/glm-5.4" },
      agents: {
        build: {
          parent: { model: "zai/glm-5.4-xhigh" },
          variants: { fast: { model: "zai/glm-4.7-air" } },
        },
      },
    },
    tempOnly: {
      agents: { build: { variants: { fast: { temperature: 0.9 } } } },
    },
  }
  return config
}

function testV2Assembly() {
  const editor = stubV2Editor({
    build: { id: "build", name: "build", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: {}, headers: {}, body: {} }, system: "You are build.", description: "Build things.", mode: "all", hidden: false, color: "#3af", steps: 5, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
    dyn: { id: "dyn", name: "dyn", request: { settings: {}, headers: {}, body: {} }, mode: "all", hidden: false, permissions: [] },
    "build-fast": { id: "build-fast", name: "existing", request: { settings: {}, headers: {}, body: {} }, mode: "subagent", hidden: false, permissions: [] },
  })
  // "taken/echo" aliases to `build-echo`, no conflict; "build/fast" and
  // "build/plain" alias to build-fast/build-plain — build-fast collides with
  // the existing agent, so exactly that variant is skipped with an error.
  const sidecar = v2TestSidecar()
  const assembly = assembleV2Agents(editor, sidecar)

  // Parent patch applied to the parent definition itself.
  const build = editor.map.get("build")
  assert(build.model.id === "glm-5.4", "parent model patch applied to parent definition")

  // Visible alias clone: full copy of the patched parent.
  assert(!assembly.aliases.has("build-fast"), "conflicting alias is skipped")
  assert(assembly.diagnostics.some((item) => item.level === "error" && /conflicts with an existing agent/.test(item.message)), "conflict produces an error diagnostic")
  const plain = editor.map.get("build-plain")
  assert(plain, "non-conflicting variant alias registered")
  assert(plain.mode === "subagent", "alias clone is subagent-capable")
  assert(plain.hidden === false, "visible alias is not hidden")
  assert(plain.model.id === "glm-5.4", "variant without model inherits the patched parent model")
  assert(plain.system === "You are build.", "alias copies the parent system verbatim when the variant has no prompt patch")
  assert(plain.permissions.length === 1 && plain.permissions[0].action === "*", "permissions inherited from parent")
  assert(plain.steps === 5, "steps inherited from parent")

  // Alias with prompt patch over a static-system parent: composed and baked.
  const dynLite = editor.map.get("dyn-lite")
  assert(dynLite, "dynamic-parent variant registered")
  assert(dynLite.system === undefined, "dynamic parent leaves the clone system unset (dynamic default)")
  const liteRoute = assembly.aliases.get("dyn-lite")
  assert(liteRoute?.promptRuntime === true, "dynamic-parent prompt patch is applied at request time")

  // Hidden profile clones.
  const fastClone = editor.map.get(variantCloneId("build-plain", "night"))
  assert(!fastClone, "no profile clone when the profile does not touch the variant")
  const liteClone = editor.map.get(variantCloneId("dyn-lite", "night"))
  assert(!liteClone, "no profile clone for a profile without a variant overlay")
  assert(assembly.aliases.has("build-plain") && assembly.aliases.has("dyn-lite"), "visible aliases registered")

  // tempOnly overlays only temperature: no model clone for build-plain/fast.
  assert(!editor.map.has(variantCloneId("build-plain", "tempOnly")), "temperature-only profile overlay creates no clone")
  // night overlays the fast variant model — but the fast alias was skipped
  // (conflict), so no clone for it either; the parent clone still exists.
  const parentClone = editor.map.get(parentCloneId("build", "night"))
  assert(parentClone, "profile parent model patch creates a hidden parent clone")
  assert(parentClone.hidden === true, "parent clone is hidden")
  assert(parentClone.mode === "subagent", "parent clone is subagent-capable")
  assert(parentClone.model.id === "glm-5.4-xhigh", "parent clone carries the overlaid model")
  assert(parentClone.system === "You are build.", "parent clone copies the parent system")
  assert(assembly.parentClones.get(parentCloneId("build", "night")) === "build", "parent clone maps back to its parent")
}

function testV2AssemblyProfileClone() {
  // Separate fixture: the variant actually registers, so its profile clone exists.
  const editor = stubV2Editor({
    general: { id: "general", name: "general", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: {}, headers: {}, body: {} }, system: "Base system.", mode: "all", hidden: false, permissions: [] },
  })
  const sidecar = emptyConfig()
  sidecar.agents = {
    general: {
      parent: {},
      variants: {
        fast: { model: "zai/glm-4.7-flash", prompt_prepend: "Fast mode." },
      },
    },
  }
  sidecar.profiles = {
    night: {
      match: { model: "zai/glm-5.3" },
      agents: { general: { variants: { fast: { model: "zai/glm-4.7-air", prompt_append: "Night rules." } } } },
    },
  }
  const assembly = assembleV2Agents(editor, sidecar)
  const alias = editor.map.get("general-fast")
  assert(alias, "alias registered")
  assert(alias.model.id === "glm-4.7-flash", "alias carries the variant model")
  assert(alias.system === "Fast mode.\n\nBase system.", "alias system composed from parent with prepend")

  const cloneId = variantCloneId("general-fast", "night")
  const clone = editor.map.get(cloneId)
  assert(clone, "profile clone registered when the overlaid model differs")
  assert(clone.hidden === true, "profile clone hidden")
  assert(clone.model.id === "glm-4.7-air", "profile clone carries the overlaid model")
  assert(clone.system === "Fast mode.\n\nBase system.\n\nNight rules.", "profile clone system composed with the overlaid prompt")
  const route = assembly.routes.get(cloneId)
  assert(route?.profile === "night" && route.alias === "general-fast", "clone route maps back to the visible alias")

  // Request params on the alias patch are applied per request, not baked.
  assert(alias.request.body.temperature === undefined, "request params are not baked into the agent definition")
}

function testV2ExecutionRouting() {
  const editor = stubV2Editor({
    general: { id: "general", name: "general", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: {}, headers: {}, body: {} }, system: "Base system.", mode: "all", hidden: false, permissions: [] },
  })
  const sidecar = emptyConfig()
  sidecar.agents = {
    general: {
      parent: { temperature: 0.7 },
      variants: { fast: { model: "zai/glm-4.7-flash", temperature: 0.3, top_p: 0.9, options: { thinking: { type: "enabled" } } } },
    },
  }
  sidecar.profiles = {
    night: {
      match: { model: "zai/glm-5.3" },
      agents: { general: { parent: { model: "zai/glm-5.3-xhigh" }, variants: { fast: { model: "zai/glm-4.7-air" } } } },
    },
  }
  const assembly = assembleV2Agents(editor, sidecar)

  // No profile: alias executes as itself.
  const direct = resolveExecutionAgent({ agent: "general-fast" }, assembly, undefined)
  assert(direct?.agent === "general-fast" && direct.changed === false, "alias executes as itself without a profile")

  // Profile active: rewritten to the hidden clone.
  const rewritten = resolveExecutionAgent({ agent: "general-fast" }, assembly, { name: "night" })
  assert(rewritten?.agent === variantCloneId("general-fast", "night") && rewritten.changed === true && rewritten.alias === "general-fast", "profile rewrites alias to hidden clone")

  // Base task call under a profile: parent rewritten to the parent clone.
  const baseNoProfile = resolveExecutionAgent({ agent: "general" }, assembly, undefined)
  assert(baseNoProfile?.changed === false, "base parent call untouched without a profile")
  const baseProfile = resolveExecutionAgent({ agent: "general" }, assembly, { name: "night" })
  assert(baseProfile?.agent === parentCloneId("general", "night") && baseProfile.changed === true, "base parent call rewritten under a profile")

  // Unknown agents are left alone.
  assert(resolveExecutionAgent({ agent: "explore" }, assembly, { name: "night" }) === undefined, "unknown agents are not routed")

  // session.context overrides.
  const event = { sessionID: "s1", agent: "general-fast", model: { providerID: "zai", id: "glm-4.7-flash" }, system: [{ type: "text", text: "Fast mode.\n\nBase system." }], messages: [], tools: {}, generation: {}, providerOptions: {} }
  applyContextOverrides(event, { assembly, sidecar, activeProfile: undefined })
  assert(event.generation.temperature === 0.3, "variant temperature applied per request")
  assert(event.generation.topP === 0.9, "variant top_p applied per request")
  assert(event.providerOptions.thinking?.type === "enabled", "variant options applied to providerOptions")
  assert(event.system[0].text === "Fast mode.\n\nBase system.", "baked system left untouched without profile prompt overlay")

  // Profile overlay without a model change still patches the request params.
  const profileEvent = { sessionID: "s1", agent: "general-fast", model: { providerID: "zai", id: "glm-4.7-flash" }, system: [{ type: "text", text: "Fast mode.\n\nBase system." }], messages: [], tools: {}, generation: {}, providerOptions: {} }
  const tempSidecar = emptyConfig()
  tempSidecar.agents = sidecar.agents
  tempSidecar.profiles = { warm: { agents: { general: { variants: { fast: { temperature: 0.8, prompt_append: "Warm rules." } } } } } }
  applyContextOverrides(profileEvent, { assembly, sidecar: tempSidecar, activeProfile: { name: "warm" } })
  assert(profileEvent.generation.temperature === 0.8, "profile-overlaid temperature applied")
  assert(profileEvent.system[0].text === "Base system.\n\nWarm rules.", "profile prompt overlay recomputed from the parent base")

  // Clone route: overlay baked, nothing dynamic.
  const cloneEvent = { sessionID: "s2", agent: variantCloneId("general-fast", "night"), model: { providerID: "zai", id: "glm-4.7-air" }, system: [{ type: "text", text: "baked" }], messages: [], tools: {}, generation: {}, providerOptions: {} }
  applyContextOverrides(cloneEvent, { assembly, sidecar, activeProfile: undefined })
  assert(cloneEvent.system[0].text === "baked", "clone system stays baked")

  // Parent route: global parent patch applies wherever the parent runs.
  const parentEvent = { sessionID: "s3", agent: "general", model: { providerID: "zai", id: "glm-5.3" }, system: [{ type: "text", text: "Base system." }], messages: [], tools: {}, generation: {}, providerOptions: {} }
  applyContextOverrides(parentEvent, { assembly, sidecar, activeProfile: undefined })
  assert(parentEvent.generation.temperature === 0.7, "parent temperature patch applied by agent key")
  assert(parentEvent.system[0].text === "Base system.", "static parent system already baked at assembly")

  // Hidden parent clone normalizes to its parent for request params.
  const parentCloneEvent = { sessionID: "s4", agent: parentCloneId("general", "night"), model: { providerID: "zai", id: "glm-5.3-xhigh" }, system: [{ type: "text", text: "Base system." }], messages: [], tools: {}, generation: {}, providerOptions: {} }
  applyContextOverrides(parentCloneEvent, { assembly, sidecar, activeProfile: undefined })
  assert(parentCloneEvent.generation.temperature === 0.7, "parent clone inherits the parent request patch")
}

function testV2VariantOnlyProfileOverlay() {
  // A profile that overrides ONLY the model variant must still produce a
  // clone: effective refs (parent model + variant) differ even though the
  // patches carry no `model` field.
  const editor = stubV2Editor({
    general: { id: "general", name: "general", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: { a: 1 }, headers: { h: "1" }, body: { b: 1 } }, system: "Base.", mode: "all", hidden: false, permissions: [] },
  })
  const sidecar = emptyConfig()
  sidecar.agents = {
    general: {
      parent: {},
      variants: { deep: { variant: "high" } },
    },
  }
  sidecar.profiles = {
    quick: { match: { model: "zai/glm-5.3" }, agents: { general: { variants: { deep: { variant: "low" } } } } },
  }
  const assembly = assembleV2Agents(editor, sidecar)
  const alias = editor.map.get("general-deep")
  assert(alias, "variant-only alias registered")
  assert(alias.model.id === "glm-5.3" && alias.model.variant === "high", "alias stamps the variant over the parent model")
  const clone = editor.map.get(variantCloneId("general-deep", "quick"))
  assert(clone, "variant-only profile overlay registers a clone")
  assert(clone.model.id === "glm-5.3" && clone.model.variant === "low", "clone carries the overlaid variant")
  assert(clone.request.settings.a === 1 && clone.request.body.b === 1, "clone copies the parent request block")
}

function testV2ProfileParentOnVariantLessAgent() {
  // v1 parity: profile parent patches apply to base task calls of agents
  // that have NO variants configured at all.
  const editor = stubV2Editor({
    explore: { id: "explore", name: "explore", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: {}, headers: {}, body: {} }, system: "Explore.", mode: "all", hidden: false, permissions: [] },
  })
  const sidecar = emptyConfig()
  sidecar.agents = {}
  sidecar.profiles = {
    night: { match: { model: "zai/glm-5.3" }, agents: { explore: { parent: { model: "zai/glm-5.3-xhigh" }, variants: {} } } },
  }
  const assembly = assembleV2Agents(editor, sidecar)
  assert(assembly.parents.has("explore"), "profile-referenced agent becomes a parent route without sidecar variants")
  const clone = editor.map.get(parentCloneId("explore", "night"))
  assert(clone, "profile parent patch creates a clone for a variant-less agent")
  assert(clone.hidden === true && clone.model.id === "glm-5.3-xhigh", "variant-less parent clone carries the overlaid model")
  const rewritten = resolveExecutionAgent({ agent: "explore" }, assembly, { name: "night" })
  assert(rewritten?.agent === parentCloneId("explore", "night") && rewritten.changed === true, "base call to variant-less agent rewrites under profile")
}

function testV2ProfileParentFlowsIntoVariants() {
  // v1 liveRoute parity: profile parent patches compose into variant
  // execution through the propagate/inherit rules.
  const editor = stubV2Editor({
    general: { id: "general", name: "general", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: {}, headers: {}, body: {} }, system: "Base.", mode: "all", hidden: false, permissions: [] },
  })
  const sidecar = emptyConfig()
  sidecar.agents = {
    general: {
      parent: { temperature: 0.5, propagate: { temperature: true } },
      variants: { fast: { model: "zai/glm-4.7-flash" } },
    },
  }
  sidecar.profiles = {
    hot: { match: { model: "zai/glm-5.3" }, agents: { general: { parent: { temperature: 0.9 }, variants: {} } } },
  }
  const assembly = assembleV2Agents(editor, sidecar)

  const noProfile = { sessionID: "s", agent: "general-fast", model: { providerID: "zai", id: "glm-4.7-flash" }, system: [{ type: "text", text: "Base." }], messages: [], tools: {}, generation: {}, providerOptions: {} }
  applyContextOverrides(noProfile, { assembly, sidecar, activeProfile: undefined })
  assert(noProfile.generation.temperature === 0.5, "propagated parent temperature reaches the variant without a profile")

  const hot = { sessionID: "s", agent: "general-fast", model: { providerID: "zai", id: "glm-4.7-flash" }, system: [{ type: "text", text: "Base." }], messages: [], tools: {}, generation: {}, providerOptions: {} }
  applyContextOverrides(hot, { assembly, sidecar, activeProfile: { name: "hot" } })
  assert(hot.generation.temperature === 0.9, "profile parent temperature flows into variant execution")

  const composed = composeVariantPatch({ temperature: 0.5, propagate: { temperature: true } }, { temperature: 0.9 }, { model: "zai/glm-4.7-flash" }, undefined, sidecar)
  assert(composed.temperature === 0.9, "composeVariantPatch overlays the profile parent patch before inheritance")
}

function testV2ParentDescriptionAndCollisions() {
  const editor = stubV2Editor({
    general: { id: "general", name: "general", request: { settings: {}, headers: {}, body: {} }, system: "Base.", description: "General agent.", mode: "all", hidden: false, permissions: [] },
    "av:general-fast@night": { id: "av:general-fast@night", name: "user clone", request: { settings: {}, headers: {}, body: {} }, mode: "subagent", hidden: false, permissions: [] },
  })
  const sidecar = emptyConfig()
  sidecar.agents = {
    general: {
      parent: {},
      variants: { fast: { model: "zai/glm-4.7-flash" } },
    },
  }
  sidecar.profiles = {
    night: { match: { model: "zai/glm-5.3" }, agents: { general: { variants: { fast: { model: "zai/glm-4.7-air" } } } } },
  }
  const assembly = assembleV2Agents(editor, sidecar)
  const parent = editor.map.get("general")
  assert(parent.description === "General agent. Variants of this agent: general-fast. If the user explicitly asks for one of them, call that variant instead of general.", `parent description keeps its base text and names its variants as its own, got "${parent.description}"`)
  assert(!editor.map.has("av:general-fast@night") || editor.map.get("av:general-fast@night").name === "user clone", "clone id collision leaves the user agent untouched")
  assert(assembly.diagnostics.some((item) => item.level === "error" && /conflicts with an existing agent/.test(item.message)), "clone collision produces an error diagnostic")
}


function testPartialProviderOverrideWithVariants() {
  const sidecar = {
    debug: false,
    routing: { prompt_markers: false },
    ui: { width: "large", height: "normal" },
    models: {},
    agents: {
      explore: {
        parent: {},
        variants: {
          light: {
            model: "zai-coding-plan/glm-5.2",
            variant: "none",
          },
        },
      },
    },
  }
  const cfg = {
    provider: {
      "zai-coding-plan": {
        models: {
          "glm-5.2": {
            variants: {
              none: { thinking: { type: "disabled" }, reasoningEffort: "none" },
              high: { thinking: { type: "enabled" }, reasoningEffort: "high" },
              max: { thinking: { type: "enabled" }, reasoningEffort: "max" },
            },
          },
        },
      },
    },
    agent: {},
  }
  const assembled = __testAssembleAgents(cfg, sidecar)
  assertGenerated(assembled, cfg, "explore-light")
  assert(hardDiagnostics(assembled).length === 0, `partial provider override produced blocking diagnostics: ${hardDiagnostics(assembled).map((item) => item.message).join("; ")}`)
}

function testMissingCustomProviderModelIsDeferred() {
  const sidecar = {
    debug: false,
    routing: { prompt_markers: false },
    ui: { width: "large", height: "normal" },
    models: {},
    agents: {
      explore: {
        parent: {},
        variants: {
          weird: { model: "custom-provider/missing-model" },
        },
      },
    },
  }
  const cfg = { provider: { "custom-provider": { models: { other: {} } } }, agent: {} }
  const assembled = __testAssembleAgents(cfg, sidecar)
  assertGenerated(assembled, cfg, "explore-weird")
  assert(hardDiagnostics(assembled).length === 0, "custom provider model existence must be deferred until merged catalog validation")
}

function testMalformedModelShapeStillSkips() {
  const sidecar = {
    debug: false,
    routing: { prompt_markers: false },
    ui: { width: "large", height: "normal" },
    models: {},
    agents: {
      explore: {
        parent: {},
        variants: {
          bad: { model: "not-a-provider-prefixed-model" },
        },
      },
    },
  }
  const cfg = { agent: {} }
  const assembled = __testAssembleAgents(cfg, sidecar)
  assert(!cfg.agent["explore-bad"], "malformed model references should still skip the variant at startup")
  assert(assembled.diagnostics.some((item) => /provider\/model/.test(item.message)), "malformed model should produce a shape diagnostic")
}

function testMarkerlessDefaultAndLegacyScrub() {
  assert(emptyConfig().routing.prompt_markers === false, "prompt markers must stay off by default")

  const route = {
    alias: "explore-heavy",
    parent: "explore",
    targetAgent: "explore",
    key: "heavy",
    patch: {},
    model: "openai/gpt-5.5",
    variant: "high",
  }
  const routes = new Map([[route.alias, route]])
  const input = {
    subagent_type: "explore",
    selected_alias: "explore-heavy",
    agent_variant: "explore-heavy",
    routed_agent: "explore",
    effective_model: "openai/gpt-5.5",
    prompt: `Inspect this. ${__testInternals.marker("tok_test", route)}`,
  }
  const result = __testInternals.scrubTaskInput(input, { routes })
  assert(result.count > 0, "legacy routing artifacts should be scrubbed")
  assert(input.subagent_type === "explore-heavy", "scrub should restore the visible alias when proof exists")
  assert(!("selected_alias" in input), "selected_alias must be removed")
  assert(!("agent_variant" in input), "agent_variant must be removed")
  assert(!String(input.prompt).includes("agent-variants-route"), "route marker must be removed from prompt")
}

function testParallelBaseTaskCannotClaimVariantRoute() {
  const route = {
    alias: "explore-heavy",
    parent: "explore",
    targetAgent: "explore",
    key: "heavy",
    patch: {},
    model: "openai/gpt-5.5",
  }
  const pendingRoute = {
    ...route,
    callID: "heavy-call",
    parentSessionID: "parent-session",
    createdAt: Date.now(),
  }
  const pending = [pendingRoute]
  const byCall = new Map([[pendingRoute.callID, route]])
  const bySession = new Map()
  const knownRoutes = new Map([[route.alias, route]])
  const baseOutput = { message: { agent: "explore", model: { providerID: "zai-coding-plan", modelID: "glm-5.2" } } }
  const heavyOutput = { message: { agent: "explore", model: { providerID: "zai-coding-plan", modelID: "glm-5.2" } } }

  const base = __testInternals.correlateTaskRoute(
    pending,
    byCall,
    bySession,
    knownRoutes,
    "base-child",
    { id: "base-part", callID: "base-call" },
  )
  if (base.route) __testInternals.applyMessageModel(baseOutput, base.route)

  const heavy = __testInternals.correlateTaskRoute(
    pending,
    byCall,
    bySession,
    knownRoutes,
    "heavy-child",
    { id: "heavy-part", callID: "heavy-call" },
  )
  if (heavy.route) __testInternals.applyMessageModel(heavyOutput, heavy.route)

  const baseModel = `${baseOutput.message.model.providerID}/${baseOutput.message.model.modelID}`
  const heavyModel = `${heavyOutput.message.model.providerID}/${heavyOutput.message.model.modelID}`
  assert(
    baseModel === "zai-coding-plan/glm-5.2",
    `parallel base task must keep zai-coding-plan/glm-5.2, got ${baseModel}; sibling heavy task resolved to ${heavyModel}`,
  )
  assert(heavyModel === route.model, `parallel heavy task should use ${route.model}, got ${heavyModel}`)
  assert(pending.length === 0, "the exact heavy task should consume its own pending route")

  byCall.clear()
  bySession.clear()
  const resumed = __testInternals.correlateTaskRoute(
    pending,
    byCall,
    bySession,
    knownRoutes,
    "heavy-child",
    {
      id: "heavy-part",
      callID: "heavy-call",
      state: { metadata: { agentVariants: { alias: route.alias, routedAgent: route.targetAgent } } },
    },
  )
  assert(resumed.route?.alias === route.alias, "persisted task metadata should reconstruct a variant route after transient call state is gone")
  assert(bySession.get("heavy-child")?.alias === route.alias, "a direct variant-child continuation should retain request and prompt patches")
}

function testRuntimeDependencyMetadata() {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert(pkg.files.includes("src"), "published package must include runtime TUI source imports")
  assert(pkg.files.includes("tsconfig.json"), "published TUI source must include its JSX compiler configuration")
  assert(pkg.dependencies?.["@opentui/solid"] === "^0.4.1", "@opentui/solid must stay within the compatible packaged JSX runtime line")
  assert(pkg.dependencies?.["solid-js"] === "1.9.12", "solid-js must stay pinned to the @opentui/solid peer version")
  const tui = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
  assert(tui.startsWith("/** @jsxImportSource @opentui/solid */"), "published TUI source must explicitly select the Solid JSX runtime")
}

function testSelectionTierInference() {
  const config = emptyConfig()
  config.models.balanced = {
    model: "openai/gpt-5.6-terra",
    label: "GPT-5.6 Terra",
  }

  const cases = [
    { label: "GPT-5.6 Sol", key: "tier", model: "openai/gpt-5.6-sol", expected: "heavy" },
    { label: "bare GPT-5.6 alias", key: "tier", model: "openai/gpt-5.6", expected: "heavy" },
    { label: "GPT-5.5", key: "tier", model: "openai/gpt-5.5", expected: "heavy" },
    { label: "GPT-5.5 low reasoning", key: "tier", model: "openai/gpt-5.5", variant: "low", expected: "heavy" },
    { label: "GPT-5.6 Terra", key: "tier", model: "openai/gpt-5.6-terra", expected: "light" },
    { label: "GPT-5.6 Terra max reasoning", key: "tier", model: "openai/gpt-5.6-terra", variant: "max", expected: "light" },
    { label: "GPT-5.5 mini high reasoning", key: "tier", model: "openai/gpt-5.5-mini", variant: "high", expected: "light" },
    { label: "GPT-5.6 Luna", key: "tier", model: "openai/gpt-5.6-luna", expected: "basic" },
    { label: "GPT-5.6 Luna max reasoning", key: "tier", model: "openai/gpt-5.6-luna", variant: "max", expected: "basic" },
    { label: "GPT nano", key: "tier", model: "openai/gpt-5-nano", expected: "basic" },
    { label: "Terra model shortcut", key: "tier", model: "balanced", expected: "light" },
    { label: "explicit heavy alias overrides Luna", key: "heavy", model: "openai/gpt-5.6-luna", expected: "heavy" },
    { label: "explicit basic alias overrides Sol", key: "basic", model: "openai/gpt-5.6-sol", expected: "basic" },
    { label: "explicit light alias overrides Sol", key: "light", model: "openai/gpt-5.6-sol", expected: "light" },
    { label: "Sol overrides data-entry alias", key: "data-entry", model: "openai/gpt-5.6-sol", expected: "heavy" },
    { label: "explicit heavy alias overrides Terra", key: "heavy", model: "openai/gpt-5.6-terra", expected: "heavy" },
    { label: "unknown model uses nano alias fallback", key: "nano", model: "vendor/generic-model", expected: "basic" },
    { label: "unknown model uses heavy alias fallback", key: "heavy", model: "vendor/generic-model", expected: "heavy" },
    { label: "functional intent overrides model tier", key: "verification", model: "openai/gpt-5.6-luna", expected: "verification" },
    // flash tier: distinct fast/secondary model lines.
    { label: "GLM flash", key: "tier", model: "zai-coding-plan/glm-5.3-flash", expected: "flash" },
    { label: "generic flash model", key: "tier", model: "vendor/model-flash", expected: "flash" },
    { label: "generic fast model", key: "tier", model: "vendor/model-fast", expected: "flash" },
    { label: "low reasoning variant on generic model", key: "tier", model: "vendor/generic-model", variant: "low", expected: "flash" },
    { label: "explicit flash alias overrides Sol", key: "flash", model: "openai/gpt-5.6-sol", expected: "flash" },
    // light tier: weaker siblings of the main family.
    { label: "sonnet stays light", key: "tier", model: "vendor/claude-sonnet", expected: "light" },
    { label: "light-named model stays light", key: "tier", model: "vendor/model-light", expected: "light" },
    // basic tier: genuinely small lines.
    { label: "haiku drops to basic", key: "tier", model: "vendor/claude-haiku", expected: "basic" },
    { label: "lite drops to basic", key: "tier", model: "vendor/model-lite", expected: "basic" },
    // heavy tier additions.
    { label: "opus stays heavy", key: "tier", model: "vendor/claude-opus", expected: "heavy" },
    { label: "fable is heavy", key: "tier", model: "vendor/model-fable", expected: "heavy" },
  ]

  for (const test of cases) {
    const actual = inferredSelectionPreset("explore", test.key, { model: test.model, variant: test.variant }, config)?.key
    assert(actual === test.expected, `${test.label} should infer ${test.expected}, got ${actual ?? "none"}`)
  }

  const providerToken = inferredSelectionPreset("explore", "tier", { model: "sol/generic-model" }, config)
  assert(providerToken === undefined, "provider names must not be interpreted as model capability tiers")
  const semanticTaskName = inferredSelectionPreset("explore", "data-entry", { model: "vendor/generic-model" }, config)
  assert(semanticTaskName?.key === "basic", "semantic task names should provide a fallback when model capability is unknown")
  // Capability ladder order: basic -> flash -> light -> heavy.
  const tierKeys = SELECTION_PRESETS.slice(0, 4).map((preset) => preset.key)
  assert(tierKeys.join(",") === "basic,flash,light,heavy", `capability presets should read basic,flash,light,heavy - got ${tierKeys.join(",")}`)
  // The user's real explore variants infer exactly as configured.
  const exploreHeavy = inferredSelectionPreset("explore", "heavy", { model: "zai-coding-plan/glm-5.3", variant: "max" }, config)
  assert(exploreHeavy?.key === "heavy", "explore heavy stays heavy")
  const exploreLight = inferredSelectionPreset("explore", "light", { model: "zai-coding-plan/glm-5.3-flash", variant: "high" }, config)
  assert(exploreLight?.key === "light", "explicit light alias still wins over flash model inference")
  const renamedExploreFlash = inferredSelectionPreset("explore", "flash", { model: "zai-coding-plan/glm-5.3-flash", variant: "high" }, config)
  assert(renamedExploreFlash?.key === "flash", "renamed flash alias infers flash")
}

function testProfiles() {
  // profileMatchesModel: wildcard, exact variant, array variant, default normalization.
  assert(!profileMatchesModel(undefined, "any", "model"), "rule-less profile never auto-matches (manual only)")
  assert(profileMatchesModel({ model: "zai/glm-5.3" }, "zai", "glm-5.3"), "model-only rule matches any variant")
  assert(!profileMatchesModel({ model: "zai/glm-5.3" }, "zai", "glm-5.2"), "different model does not match")
  assert(profileMatchesModel({ model: "zai/glm-5.3", variant: "high" }, "zai", "glm-5.3", "high"), "string variant matches")
  assert(!profileMatchesModel({ model: "zai/glm-5.3", variant: "high" }, "zai", "glm-5.3", "low"), "other variant does not match")
  assert(profileMatchesModel({ model: "zai/glm-5.3", variant: "default" }, "zai", "glm-5.3", "default"), "rule variant default matches default session")
  assert(!profileMatchesModel({ model: "zai/glm-5.3", variant: "high" }, "zai", "glm-5.3", undefined), "rule variant high does not match default session")
  assert(profileMatchesModel({ model: "zai/glm-5.3", variant: ["high", "max"] }, "zai", "glm-5.3", "max"), "array variant matches member")
  assert(!profileMatchesModel({ model: "zai/glm-5.3", variant: ["high"] }, "zai", "glm-5.3", undefined), "undefined variant normalizes to default")
  assert(!profileMatchesModel({ model: "glmbad" }, "zai", "glm-5.3"), "malformed rule model never matches")

  // resolveActiveProfile: manual pin wins; ordered last-match-wins; dead pin disables matching.
  const config = emptyConfig()
  config.profiles = {
    light: { match: { model: "zai/glm-5.3" }, agents: {} },
    heavy: { match: { model: "zai/glm-5.3", variant: "high" }, agents: {} },
    manualOnly: { agents: {} },
  }
  const primary = { providerID: "zai", modelID: "glm-5.3", variant: "high" }
  assert(resolveActiveProfile(config, primary)?.name === "heavy", "last matching profile wins")
  assert(resolveActiveProfile(config, { providerID: "zai", modelID: "glm-5.3" })?.name === "light", "wildcard profile matches default variant")
  assert(resolveActiveProfile(config) === undefined, "no primary and no pin resolves nothing")
  config.routing.activeProfile = "manualOnly"
  assert(resolveActiveProfile(config, primary)?.source === "manual", "manual pin wins over matching")
  config.routing.activeProfile = "gone"
  assert(resolveActiveProfile(config, primary) === undefined, "dead manual pin suppresses matching")

  // overlayProfilePatch: replaces set fields, falls through unset, hot fields only.
  const base = { model: "zai/glm-5.3", temperature: 0.4, description: "keep" }
  const overlaid = overlayProfilePatch(base, { temperature: 0.9, prompt: "go" })
  assert(overlaid.temperature === 0.9, "profile field replaces default")
  assert(overlaid.model === "zai/glm-5.3", "unset profile fields fall through")
  assert(overlaid.description === "keep", "non-hot default fields survive")
  assert(overlaid.prompt === "go", "profile can add hot fields")
  const structural = overlayProfilePatch(base, { description: "hack" })
  assert(structural.description === "keep", "structural fields cannot be overlaid even if forced")

  // Schema: profile patches reject structural fields (strict object).
  const strict = SidecarConfig.safeParse({
    debug: false,
    routing: { prompt_markers: false },
    ui: { width: "large", height: "normal" },
    models: {},
    profiles: { bad: { agents: { general: { parent: { description: "nope" }, variants: {} } } } },
    agents: {},
  })
  assert(!strict.success, "ProfilePatch strict schema rejects structural fields")

  // Defaults round-trip: empty config carries an empty profiles record.
  const parsed = SidecarConfig.parse({})
  assert(parsed.profiles && typeof parsed.profiles === "object", "profiles defaults to a record")
  assert(parsed.routing.activeProfile === undefined, "activeProfile unset by default")

  // Lens helpers: overlay reads, source hints, write routing, container pruning.
  const lensConfig = emptyConfig()
  lensConfig.agents.general = {
    parent: { temperature: 0.2, model: "zai/glm-5.3" },
    variants: { quick: { model: "zai/glm-5.2", temperature: 0.1 } },
  }
  lensConfig.profiles = { solo: { agents: { general: { parent: { temperature: 0.8 }, variants: { quick: { top_p: 0.5 } } } } } }
  assert(profileVariantPatch(lensConfig, "solo", "general", "quick")?.top_p === 0.5, "profileVariantPatch reads a variant override")
  assert(profileVariantPatch(lensConfig, "solo", "general", "missing") === undefined, "profileVariantPatch undefined for unpatched variant")
  assert(profileParentPatch(lensConfig, "solo", "general")?.temperature === 0.8, "profileParentPatch reads a parent override")
  assert(profileFieldSource(lensConfig, "solo", "general", "temperature") === "profile", "parent field source is profile when overridden")
  assert(profileFieldSource(lensConfig, "solo", "general", "model") === "global", "parent field source is global when not overridden")
  assert(profileFieldSource(lensConfig, "solo", "general", "top_p", "quick") === "profile", "variant field source is profile when overridden")
  assert(profileFieldSource(lensConfig, "solo", "general", "model", "quick") === "global", "variant field source is global when not overridden")

  const lensWritten = setProfileFieldIn(lensConfig, "solo", "general", { kind: "variant", key: "quick" }, "temperature", 0.7)
  assert(lensWritten.profiles.solo.agents.general.variants.quick.temperature === 0.7, "lens write lands in the profile variant patch")
  assert(lensConfig.profiles.solo.agents.general.variants.quick.temperature === undefined, "lens write does not mutate the source config")
  assert(lensWritten.agents.general.variants.quick.temperature === 0.1, "lens write leaves the global default untouched")

  const lensCleared = setProfileFieldIn(lensWritten, "solo", "general", { kind: "variant", key: "quick" }, "top_p", "")
  assert(lensCleared.profiles.solo.agents.general.variants.quick.top_p === undefined, "empty value clears the profile override")

  const lensPruned = setProfileFieldIn(lensCleared, "solo", "general", { kind: "variant", key: "quick" }, "temperature", "")
  assert(lensPruned.profiles.solo.agents.general.variants.quick === undefined, "empty variant patch is pruned")
  assert(lensPruned.profiles.solo.agents.general.parent.temperature === 0.8, "sibling patches survive pruning")

  const lensCreated = setProfileFieldIn(emptyConfig(), "fresh", "build", { kind: "parent" }, "model", "zai/glm-5.3")
  assert(lensCreated.profiles.fresh.agents.build.parent.model === "zai/glm-5.3", "lens write creates the profile/agent/parent chain on demand")

  const lensVariantDrop = setProfileFieldIn(lensCreated, "fresh", "build", { kind: "parent" }, "model", "zai/glm-5.2")
  assert(lensVariantDrop.profiles.fresh.agents.build.parent.model === "zai/glm-5.2", "model rewrite updates the profile patch")

  // Model change drops a pinned variant override (mirrors global semantics).
  const withVariant = setProfileFieldIn(lensCreated, "fresh", "build", { kind: "parent" }, "variant", "high")
  assert(withVariant.profiles.fresh.agents.build.parent.variant === "high", "variant override set")
  const modelChanged = setProfileFieldIn(withVariant, "fresh", "build", { kind: "parent" }, "model", "zai/glm-5.2")
  assert(modelChanged.profiles.fresh.agents.build.parent.variant === undefined, "changing the model drops the pinned variant override")
  const sameModel = setProfileFieldIn(withVariant, "fresh", "build", { kind: "parent" }, "model", "zai/glm-5.3")
  assert(sameModel.profiles.fresh.agents.build.parent.variant === "high", "rewriting the same model keeps the variant override")
}

async function testLiveRepairNeverRevertsRunningParts() {
  const { repairLiveTaskPart, persistCleanedParts, LIVE_REPAIR_DELAYS } = __testInternals
  const route = { alias: "explore-light", targetAgent: "explore", parent: "explore", model: "opencode/muse" }
  const routes = new Map([["explore-light", route]])

  const makePart = () => ({
    id: "prt_race1",
    messageID: "msg_race1",
    sessionID: "ses_race1",
    type: "tool",
    tool: "task",
    callID: "call_race1",
    state: {
      status: "running",
      input: { subagent_type: "explore", prompt: "x", selected_alias: "explore-light" },
      metadata: { sessionId: "ses_child1" },
      time: { start: 1 },
    },
  })

  // Fake client: reads return the CURRENT store clone; PATCHes apply
  // last-write-wins (like the real DB + event bridge). `completeAfterMs`
  // simulates OpenCode's processor completing the part AFTER the tool hook.
  const makeClient = ({ completeAfterMs, errorAfterMs }) => {
    const store = { part: makePart() }
    const patches = []
    const client = {
      __patches: patches,
      session: {
        messages: async () => ({ data: [{ parts: [structuredClone(store.part)] }] }),
        message: async () => ({ data: { parts: [structuredClone(store.part)] } }),
      },
      _client: {
        patch: async (request) => {
          patches.push(structuredClone(request.body))
          store.part = structuredClone(request.body)
          return { data: {}, response: { ok: true, status: 200 } }
        },
      },
    }
    if (completeAfterMs !== undefined) {
      setTimeout(() => {
        // Mirrors the processor's completed write: it carries the after-hook's
        // mutated metadata (agentVariants) alongside status/output.
        store.part = {
          ...store.part,
          state: {
            ...store.part.state,
            status: "completed",
            output: "LIGHT-OK <task/>",
            metadata: {
              ...store.part.state.metadata,
              agentVariants: { alias: "explore-light", routedAgent: "explore" },
            },
          },
        }
      }, completeAfterMs)
    }
    if (errorAfterMs !== undefined) {
      setTimeout(() => {
        // Mirrors a manually aborted task: the part lands in the terminal
        // `error` state WITHOUT the after-hook's metadata stamp.
        store.part = {
          ...store.part,
          state: {
            ...store.part.state,
            status: "error",
            error: "aborted by user",
          },
        }
      }, errorAfterMs)
    }
    return client
  }

  // 1. The production race: the repair's first reads see `running`, the
  //    processor completes the part mid-ladder. The repair must NEVER write a
  //    running snapshot over the completed one.
  {
    const client = makeClient({ completeAfterMs: 120 })
    const repaired = repairLiveTaskPart({
      client,
      directory: "dir",
      sessionID: "ses_race1",
      callID: "call_race1",
      route,
      routes,
      debug: false,
    })
    const finished = await Promise.race([
      repaired.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 15000)),
    ])
    if (!finished) throw new Error("live repair did not settle within the ladder")
    const statuses = client.__patches.map((body) => body.state?.status)
    if (client.__patches.length === 0) throw new Error("live repair should repair once the part completes")
    if (!statuses.every((status) => status === "completed")) throw new Error(`live repair wrote non-completed snapshots: ${statuses.join(",")}`)
    const final = client.__patches.at(-1)
    if (final.state.metadata?.agentVariants?.alias !== "explore-light") throw new Error("live repair must stamp agentVariants metadata")
    if (final.state.input?.selected_alias !== undefined) throw new Error("live repair must scrub plugin arg keys")
  }

  // 2. A part that never completes is left untouched.
  {
    const original = [...LIVE_REPAIR_DELAYS]
    LIVE_REPAIR_DELAYS.length = 0
    LIVE_REPAIR_DELAYS.push(0, 5, 10)
    try {
      const client = makeClient({ completeAfterMs: undefined })
      return repairLiveTaskPart({ client, directory: "dir", sessionID: "ses_race1", callID: "call_race1", route, routes, debug: false }).then(() => {
        try {
          if (client.__patches.length !== 0) throw new Error("live repair must not touch a part that never completed")
        } finally {
          LIVE_REPAIR_DELAYS.length = 0
          for (const value of original) LIVE_REPAIR_DELAYS.push(value)
        }
      })
    } catch (error) {
      LIVE_REPAIR_DELAYS.length = 0
      for (const value of original) LIVE_REPAIR_DELAYS.push(value)
      throw error
    }
  }

  // 3. A manually aborted task lands in the TERMINAL error state without the
  //    metadata stamp - the repair must admit it (same no-later-writer
  //    guarantee as completed) so aborted parts get the alias metadata.
  {
    const client = makeClient({ errorAfterMs: 60 })
    const repaired = repairLiveTaskPart({
      client,
      directory: "dir",
      sessionID: "ses_race1",
      callID: "call_race1",
      route,
      routes,
      debug: false,
    })
    const finished = await Promise.race([
      repaired.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 15000)),
    ])
    if (!finished) throw new Error("error-state live repair did not settle within the ladder")
    if (client.__patches.length === 0) throw new Error("live repair should repair an aborted (error) task part")
    const final = client.__patches.at(-1)
    if (final.state?.status !== "error") throw new Error(`error-part repair must keep the error status (got ${final.state?.status})`)
    if (final.state.metadata?.agentVariants?.alias !== "explore-light") throw new Error("error-part repair must stamp agentVariants metadata")
  }
}

async function testHistoryRepairSkipsRunningParts() {
  const { persistCleanedParts } = __testInternals
  const route = { alias: "explore-light", targetAgent: "explore", parent: "explore", model: "opencode/muse" }
  const routes = new Map([["explore-light", route]])
  const snapshot = {
    id: "prt_hist1",
    messageID: "msg_hist1",
    sessionID: "ses_hist1",
    type: "tool",
    tool: "task",
    callID: "call_hist1",
    state: {
      status: "completed",
      input: { subagent_type: "explore", prompt: "x" },
      output: "done",
      metadata: { sessionId: "ses_child2" },
      time: { start: 1, end: 2 },
    },
  }
  // Fresh stored state is RUNNING (processor has not persisted completion
  // yet) - the history repair must skip instead of writing anything.
  const client = {
    session: {
      messages: async () => ({ data: [{ parts: [{ ...snapshot, state: { ...snapshot.state, status: "running", output: undefined } }] }] }),
      message: async () => ({ data: { parts: [{ ...snapshot, state: { ...snapshot.state, status: "running", output: undefined } }] } }),
    },
    _client: {
      patch: async () => {
        throw new Error("history repair must not PATCH a running stored part")
      },
    },
  }
  const result = await persistCleanedParts(
    client,
    "dir",
    [{ part: structuredClone(snapshot), before: "a", after: "b", cleaned: 1 }],
    routes,
    false,
    "history",
  )
  if (result.repaired !== 0) throw new Error(`history repair should skip running parts, repaired=${result.repaired}`)
}

testProfiles()
testPaletteCategory()
testDualEntryModules()
testV2Assembly()
testV2AssemblyProfileClone()
testV2ExecutionRouting()
testV2VariantOnlyProfileOverlay()
testV2ProfileParentOnVariantLessAgent()
testV2ProfileParentFlowsIntoVariants()
testV2ParentDescriptionAndCollisions()
testPartialProviderOverrideWithVariants()
testMissingCustomProviderModelIsDeferred()
testMalformedModelShapeStillSkips()
testMarkerlessDefaultAndLegacyScrub()
testParallelBaseTaskCannotClaimVariantRoute()
testRuntimeDependencyMetadata()
testSelectionTierInference()
await testLiveRepairNeverRevertsRunningParts()
testCorrelationSameMillisecond()
await testCorrelationV2()
await testDisableBase()

// Base-only disable: parent hidden + fresh direct calls rejected with the
// variant list; variants stay registered and alias/resume calls unaffected.
async function testDisableBase() {
  // --- v1 assembly ---
  {
    const cfg = { agent: { explore: {}, custom: { description: "Custom agent." } } }
    const sidecar = emptyConfig()
    sidecar.agents = {
      explore: { parent: {}, disable_base: true, variants: { light: { name: "explore-light", model: "opencode/muse-spark-1.3-contributor-free" } } },
      custom: { parent: {}, disable_base: true, variants: { lite: { name: "custom-lite" } } },
    }
    __testAssembleAgents(cfg, sidecar)
    assert(cfg.agent.explore.hidden === true, "v1: disable_base hides the builtin parent")
    assert(cfg.agent.custom.hidden === true, "v1: disable_base hides the custom parent")
    assert(cfg.agent["explore-light"] !== undefined, "v1: builtin variant still registered")
    assert(cfg.agent["custom-lite"] !== undefined, "v1: custom variant still registered")
    assert(cfg.agent["custom-lite"].hidden === undefined, "v1: hidden does not leak onto variant copies")
    assert(cfg.agent["explore-light"].hidden === undefined, "v1: builtin variant copy stays visible")
  }
  {
    // Full disable still removes the family entirely.
    const cfg = { agent: { explore: {} } }
    const sidecar = emptyConfig()
    sidecar.agents = { explore: { parent: {}, disable: true, disable_base: true, variants: { light: { name: "explore-light" } } } }
    __testAssembleAgents(cfg, sidecar)
    assert(cfg.agent["explore-light"] === undefined, "v1: full disable skips variants")
  }

  // --- v1 before-hook: rejection semantics ---
  {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "av-base-"))
    mkdirSync(path.join(tmpHome, ".config", "opencode"), { recursive: true })
    const sidecar = emptyConfig()
    sidecar.agents = { explore: { parent: {}, disable_base: true, variants: { "explore-light": { name: "explore-light", model: "opencode/muse-spark-1.3-contributor-free" } } } }
    writeFileSync(path.join(tmpHome, ".config", "opencode", "agent-variants.jsonc"), JSON.stringify(sidecar), "utf8")
    const restoreHome = fakeHome(tmpHome)
    try {
      const fakeClient = {
        tui: { showToast: async () => true },
        session: {
          get: async ({ path }) => ({ data: { id: path.id, model: { providerID: "closedrouter", modelID: "glm-5.3" } } }),
          messages: async () => ({ data: [] }),
        },
      }
      const hooks = await __testInternals.createHooks({ client: fakeClient, directory: "C:/x" }, sidecar)
      await hooks.config({ agent: { explore: {} } })

      // Fresh direct call: rejected with the variant list.
      let rejected
      try {
        await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "c1" }, { args: { subagent_type: "explore", prompt: "x" } })
        rejected = undefined
      } catch (error) {
        rejected = error
      }
      assert(rejected && /Agent "explore" is disabled - use one of its variants: explore-light/.test(String(rejected?.message)), `fresh base call is rejected with the variant list (got ${rejected?.message ?? "no error"})`)

      // task_id resume of an old base task: allowed.
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "c2" }, { args: { subagent_type: "explore", prompt: "x", task_id: "ses_old_child" } })

      // Alias call: routes normally (rewrites to the hidden parent).
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "c3" }, { args: { subagent_type: "explore-light", prompt: "x" } })
    } finally {
      restoreHome()
      rmSync(tmpHome, { recursive: true, force: true })
    }
  }

  // --- v1 assembly: unification - config-hidden AV parents are base-disabled ---
  {
    const cfg = { agent: { explore: { hidden: true }, historian: { hidden: true }, plain: { hidden: true }, noentry: { hidden: true } } }
    const sidecar = emptyConfig()
    sidecar.agents = {
      explore: { parent: {}, variants: { light: { name: "explore-light", model: "opencode/muse-spark-1.3-contributor-free" } } },
      // No enabled variants: config-hidden must NOT reject (agent stays reachable... via nothing, but no silent lockout).
      plain: { parent: {}, variants: { dead: { disable: true } } },
      // Sidecar entry without variants at all: never auto-disabled.
      bare: { parent: {}, variants: {} },
    }
    const assembled = __testAssembleAgents(cfg, sidecar)
    assert(assembled.hiddenBaseParents.has("explore"), "v1: config-hidden AV parent with enabled variants is base-disabled")
    assert(!assembled.hiddenBaseParents.has("plain"), "v1: config-hidden parent without enabled variants stays callable")
    assert(!assembled.hiddenBaseParents.has("bare"), "v1: variant-less sidecar parent is never auto-disabled")
    assert(!assembled.hiddenBaseParents.has("historian") && !assembled.hiddenBaseParents.has("noentry"), "v1: hidden agents without sidecar entries are never touched")
  }

  // --- v1 before-hook: unification rejection ---
  {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "av-unify-"))
    mkdirSync(path.join(tmpHome, ".config", "opencode"), { recursive: true })
    const sidecar = emptyConfig()
    sidecar.agents = { explore: { parent: {}, variants: { "explore-light": { name: "explore-light", model: "opencode/muse-spark-1.3-contributor-free" } } } }
    writeFileSync(path.join(tmpHome, ".config", "opencode", "agent-variants.jsonc"), JSON.stringify(sidecar), "utf8")
    const restoreHome = fakeHome(tmpHome)
    try {
      const sessions = new Map([
        ["ses_parent", { id: "ses_parent", model: { providerID: "closedrouter", modelID: "glm-5.3" } }],
        ["ses_base_child", { id: "ses_base_child", parentID: "ses_parent" }],
        ["ses_variant_child", { id: "ses_variant_child", parentID: "ses_parent" }],
        ["ses_foreign_child", { id: "ses_foreign_child", parentID: "ses_other_parent" }],
        // The live runtime returns an {error} envelope WITHOUT `data` for
        // missing sessions - getData passes it through as a truthy object.
        ["ses_envelope_child", { error: "Session not found" }],
      ])
      const partsByChild = new Map([
        // Genuine old base task: no AV alias metadata.
        ["ses_base_child", { id: "prt_base", type: "tool", tool: "task", callID: "call_base", state: { status: "completed", input: { subagent_type: "explore" }, metadata: { sessionId: "ses_base_child" } } }],
        // Variant child: carries the alias (what the correlation machinery writes).
        ["ses_variant_child", { id: "prt_variant", type: "tool", tool: "task", callID: "call_variant", state: { status: "completed", input: { subagent_type: "explore-light" }, metadata: { sessionId: "ses_variant_child", agentVariants: { alias: "explore-light" } } } }],
      ])
      const fakeClient = {
        tui: { showToast: async () => true },
        session: {
          get: async ({ path }) => ({ data: sessions.get(path.id) }),
          messages: async () => ({ data: partsByChild.size > 0 ? [{ parts: [...partsByChild.values()] }] : [{ parts: [] }] }),
        },
      }
      const hooks = await __testInternals.createHooks({ client: fakeClient, directory: "C:/x" }, sidecar)
      await hooks.config({ agent: { explore: { hidden: true }, historian: { hidden: true } } })

      const expectRejection = async (label, regex, call) => {
        let rejected
        try {
          await hooks["tool.execute.before"](call[0], call[1])
          rejected = undefined
        } catch (error) {
          rejected = error
        }
        assert(rejected && regex.test(String(rejected?.message)), `${label} (got ${rejected?.message ?? "no error"})`)
      }

      // Config-hidden AV parent: fresh direct call rejected.
      await expectRejection(
        "config-hidden parent rejects fresh calls",
        /Agent "explore" is disabled - use one of its variants: explore-light/,
        [{ tool: "task", sessionID: "ses_parent", callID: "c1" }, { args: { subagent_type: "explore", prompt: "x" } }],
      )

      // Hidden agent WITHOUT a sidecar entry: never rejected (plugin agents keep working).
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "c2" }, { args: { subagent_type: "historian", prompt: "x" } })

      // Bogus task id: rejected (v1 core would silently create a fresh session).
      await expectRejection(
        "bogus task id is rejected",
        /Unknown task id "ses_bogus" - no such session/,
        [{ tool: "task", sessionID: "ses_parent", callID: "c3" }, { args: { subagent_type: "explore", prompt: "x", task_id: "ses_bogus" } }],
      )

      // Error-envelope response (missing session): the envelope has no string
      // id and must be treated as unknown, not as a truthy session.
      await expectRejection(
        "error-envelope task id is rejected",
        /Unknown task id "ses_envelope_child" - no such session/,
        [{ tool: "task", sessionID: "ses_parent", callID: "c3b" }, { args: { subagent_type: "explore", prompt: "x", task_id: "ses_envelope_child" } }],
      )

      // Foreign-parent task id: rejected (hijack guard, matches v2 core behavior).
      await expectRejection(
        "foreign-parent task id is rejected",
        /belongs to a different parent session/,
        [{ tool: "task", sessionID: "ses_parent", callID: "c4" }, { args: { subagent_type: "explore", prompt: "x", task_id: "ses_foreign_child" } }],
      )

      // Variant child resumed with the disabled base: rejected with the alias hint.
      await expectRejection(
        "base resume of a variant child is rejected with the alias",
        /Task ses_variant_child belongs to variant "explore-light" - resume it with "explore-light" instead of the disabled base "explore"/,
        [{ tool: "task", sessionID: "ses_parent", callID: "c5" }, { args: { subagent_type: "explore", prompt: "x", task_id: "ses_variant_child" } }],
      )

      // Genuine old base task: resume allowed (the exemption's whole point).
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "c6" }, { args: { subagent_type: "explore", prompt: "x", task_id: "ses_base_child" } })

      // Bogus task id on a NON-hidden agent is still rejected (general task-tool guard).
      await expectRejection(
        "bogus task id rejected for any agent",
        /Unknown task id "ses_bogus2" - no such session/,
        [{ tool: "task", sessionID: "ses_parent", callID: "c7" }, { args: { subagent_type: "historian", prompt: "x", task_id: "ses_bogus2" } }],
      )

      // Enriched rejection: with session.list available, a distance-1 typo
      // gets the confident closest-match line plus the recent list.
      {
        const listed = {
          tui: { showToast: async () => true },
          session: {
            get: async () => ({ data: undefined }),
            messages: async () => ({ data: [{ parts: [] }] }),
            list: async () => ({
              data: [
                { id: "ses_child_nearmiss", parentID: "ses_parent", title: "Seek: verify W10.4", agent: "explore", time: { created: Date.now() - 3_600_000, updated: Date.now() - 600_000 } },
                { id: "ses_child_unrelated_zzzzzzzzzzzzzz", parentID: "ses_parent", title: "Other", agent: "general", time: { created: Date.now() - 100_000 } },
                { id: "ses_child_foreign", parentID: "ses_other", title: "Not mine", agent: "general", time: { created: Date.now() } },
              ],
            }),
          },
        }
        const hooks2 = await __testInternals.createHooks({ client: listed, directory: "C:/x" }, sidecar)
        let rejected
        try {
          await hooks2["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "c8" }, { args: { subagent_type: "explore", prompt: "x", task_id: "ses_child_nearmisss" } })
        } catch (error) {
          rejected = error
        }
        const message = String(rejected?.message ?? "")
        assert(/Closest match: ses_child_nearmiss/.test(message), `distance-1 typo proposes the confident closest match (got ${message})`)
        assert(message.includes(`"Seek: verify W10.4"`), "closest-match line carries the title")
        assert(message.includes("retry with that exact id"), "confident tier wording present")
        assert(message.includes("Recent subagent sessions (newest first):"), "recent list present")
        const listSection = message.slice(message.indexOf("Recent subagent sessions"))
        assert(listSection.indexOf("ses_child_unrelated_zzzzzzzzzzzzzz") < listSection.indexOf("ses_child_nearmiss"), "list is newest-first")
        assert(!message.includes("ses_child_foreign"), "foreign-parent sessions excluded from suggestions")
      }
    } finally {
      restoreHome()
      rmSync(tmpHome, { recursive: true, force: true })
    }
  }

  // --- v1 before-hook: variant-key resume matching (parent flipping) ---
  {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "av-flip-"))
    mkdirSync(path.join(tmpHome, ".config", "opencode"), { recursive: true })
    const sidecar = emptyConfig()
    sidecar.agents = {
      explore: {
        parent: {},
        variants: {
          seek: { name: "explore-seek", model: "opencode/muse-spark-1.3-contributor-free" },
          bunny: { name: "explore-bunny", model: "zai-coding-plan/glm-5.3" },
        },
      },
      general: {
        parent: {},
        variants: {
          seek: { name: "general-seek", model: "opencode/muse-spark-1.3-contributor-free" },
          light: { name: "general-light", model: "opencode/muse-spark-1.3-contributor-free" },
          bunny: { name: "general-bunny", model: "zai-coding-plan/glm-5.3" },
        },
      },
    }
    writeFileSync(path.join(tmpHome, ".config", "opencode", "agent-variants.jsonc"), JSON.stringify(sidecar), "utf8")
    const restoreHome = fakeHome(tmpHome)
    try {
      const sessions = new Map([
        ["ses_parent", { id: "ses_parent", model: { providerID: "closedrouter", modelID: "glm-5.3" } }],
        ["ses_seek_child", { id: "ses_seek_child", parentID: "ses_parent" }],
        ["ses_metaless_child", { id: "ses_metaless_child", parentID: "ses_parent" }],
        ["ses_aborted_child", { id: "ses_aborted_child", parentID: "ses_parent" }],
        // Beyond the walk's depth: no parent part at all, but the child's own
        // session row carries AV's call-time title annotation (+ OpenCode's
        // native "(@general subagent)" suffix, which must never win).
        ["ses_title_child", { id: "ses_title_child", parentID: "ses_parent", title: "Docs review: LLM onboarding (@general-seek) (@general subagent)" }],
        // Beyond depth, no annotation anywhere: the last leg's actual model is
        // the only evidence (glm-5.3 is unique within general -> general-bunny).
        ["ses_model_child", { id: "ses_model_child", parentID: "ses_parent", agent: "general", title: "Untangled work" }],
      ])
      // Per-child message probes for the truthful-model inference.
      const childMessages = new Map([
        ["ses_model_child", [{ info: { role: "user", model: { providerID: "zai-coding-plan", id: "glm-5.3" } }, parts: [] }]],
      ])
      const partsByChild = new Map([
        ["ses_seek_child", { id: "prt_seek", type: "tool", tool: "task", callID: "call_seek", state: { status: "completed", input: { subagent_type: "explore-seek" }, metadata: { sessionId: "ses_seek_child", agentVariants: { alias: "explore-seek" } } } }],
        ["ses_metaless_child", { id: "prt_metaless", type: "tool", tool: "task", state: { status: "completed", input: { subagent_type: "explore" }, metadata: { sessionId: "ses_metaless_child" } } }],
        // The user's real aborted part: terminal error state, NO agentVariants
        // metadata, but the before-hook's description annotation persisted.
        ["ses_aborted_child", { id: "prt_aborted", type: "tool", tool: "task", state: { status: "error", input: { subagent_type: "general", description: "M4 round-11 review (fresh bunny) (@general-bunny variant)" }, metadata: { sessionId: "ses_aborted_child", model: { modelID: "glm-5.3", providerID: "zai-coding-plan" } } } }],
      ])
      const fakeClient = {
        tui: { showToast: async () => true },
        session: {
          get: async ({ path }) => ({ data: sessions.get(path.id) }),
          // Parent walks see the parent's parts; child probes (model
          // inference) see the child's own messages.
          messages: async ({ path }) =>
            path?.id && childMessages.has(path.id)
              ? { data: childMessages.get(path.id) }
              : { data: [{ parts: [...partsByChild.values()] }] },
        },
      }
      const hooks = await __testInternals.createHooks({ client: fakeClient, directory: "C:/x" }, sidecar)
      await hooks.config({ agent: { explore: { hidden: true }, general: { hidden: true } } })

      const expectRejection = async (label, regex, call) => {
        let rejected
        try {
          await hooks["tool.execute.before"](call[0], call[1])
          rejected = undefined
        } catch (error) {
          rejected = error
        }
        assert(rejected && regex.test(String(rejected?.message)), `${label} (got ${rejected?.message ?? "no error"})`)
      }
      const call = (callID, args) => [{ tool: "task", sessionID: "ses_parent", callID }, { args }]

      // Same-key parent flip: explore-seek child resumed as general-seek - allowed.
      await hooks["tool.execute.before"](...call("f1", { subagent_type: "general-seek", prompt: "x", task_id: "ses_seek_child" }))
      // Same alias resume: allowed.
      await hooks["tool.execute.before"](...call("f2", { subagent_type: "explore-seek", prompt: "x", task_id: "ses_seek_child" }))
      // Key mismatch: rejected with the counterpart hint.
      await expectRejection(
        "cross-key variant resume is rejected",
        /Task ses_seek_child ran variant "explore-seek" \(variant "seek"\) - resume it with "explore-seek" or its counterpart "general-seek", not "general-light" \(variant "light"\)/,
        call("f3", { subagent_type: "general-light", prompt: "x", task_id: "ses_seek_child" }),
      )
      // Base resume of a variant child: offers the same-key counterpart of the requested parent.
      await expectRejection(
        "base resume offers the same-key counterpart",
        /Task ses_seek_child belongs to variant "explore-seek" - resume it with "explore-seek", or its counterpart "general-seek" \(variant "seek" of "general"\), instead of the disabled base "general"/,
        call("f4", { subagent_type: "general", prompt: "x", task_id: "ses_seek_child" }),
      )
      // Metadata-less children fail open for both variant and base resumes.
      await hooks["tool.execute.before"](...call("f5", { subagent_type: "general-light", prompt: "x", task_id: "ses_metaless_child" }))
      await hooks["tool.execute.before"](...call("f6", { subagent_type: "general", prompt: "x", task_id: "ses_metaless_child" }))
      // Aborted variant child: the description annotation is the guard's
      // source when metadata is absent - cross-key resumes are REJECTED
      // (previously failed open), same-variant and same-key flips allowed.
      await expectRejection(
        "aborted variant child cross-key resume is rejected via the description annotation",
        /Task ses_aborted_child ran variant "general-bunny" \(variant "bunny"\) - resume it with "general-bunny" or its counterpart "explore-bunny", not "general-light" \(variant "light"\)/,
        call("f7", { subagent_type: "general-light", prompt: "x", task_id: "ses_aborted_child" }),
      )
      await hooks["tool.execute.before"](...call("f8", { subagent_type: "general-bunny", prompt: "x", task_id: "ses_aborted_child" }))
      await hooks["tool.execute.before"](...call("f9", { subagent_type: "explore-bunny", prompt: "x", task_id: "ses_aborted_child" }))
      // Deliberate switch opt-in: cross-key + switch_variant is ALLOWED, the
      // flag survives in the args (never consumed), and the description
      // carries the terse switch note.
      {
        const switchArgs = { subagent_type: "general-light", prompt: "x", description: "Continue the review", task_id: "ses_seek_child", switch_variant: true }
        await hooks["tool.execute.before"](...call("f10", switchArgs))
        assert(switchArgs.switch_variant === true, "switch_variant is never consumed from the args")
        assert(switchArgs.description === "Continue the review (@general-light ← explore-seek)", `deliberate switch annotates terse switch note (got ${switchArgs.description})`)
        assert(switchArgs.subagent_type === "general", "execution continues as the parent (v1 virtual-agent design)")
      }
      // Without the opt-in the rejection teaches the tag (the description is
      // the channel that survives tool-call validation).
      {
        let message
        try {
          await hooks["tool.execute.before"](...call("f11", { subagent_type: "general-light", prompt: "x", task_id: "ses_seek_child" }))
          message = ""
        } catch (error) {
          message = String(error?.message)
        }
        assert(message.includes(`retry with "[switch]" in the description`), `cross-key rejection teaches the description tag (got ${message})`)
      }
      // The "[switch]" description tag unlocks the deliberate switch - this
      // is the channel that actually reaches the hook on real hosts (the
      // validation layer strips non-schema args like switch_variant).
      {
        const tagArgs = { subagent_type: "general-light", prompt: "x", description: "Continue [switch]", task_id: "ses_seek_child" }
        await hooks["tool.execute.before"](...call("f11b", tagArgs))
        assert(tagArgs.description.includes("(@general-light ← explore-seek)"), `[switch] tag produces the switch note (got ${tagArgs.description})`)
        assert(tagArgs.description.includes("[switch]"), "the tag is never consumed - replay keeps the evidence")
      }
      // The opt-in never unlocks a BASE resume of a variant child.
      await expectRejection(
        "switch_variant does not unlock base resumes",
        /belongs to variant "explore-seek"/,
        call("f12", { subagent_type: "general", prompt: "x", task_id: "ses_seek_child", switch_variant: true }),
      )
      // Parrot-proof description: a model-learned stack collapses to exactly
      // one canonical terse note.
      {
        const parrotArgs = { subagent_type: "general-light", prompt: "x", description: "Review again (@general-light) (@general-light variant)" }
        await hooks["tool.execute.before"](...call("f13", parrotArgs))
        assert(parrotArgs.description === "Review again (@general-light)", `parrot stack collapses to one note (got ${parrotArgs.description})`)
      }
      // Guard fallback - TITLE annotation: child beyond the walk's depth (no
      // parent part anywhere), but its session row (fetched anyway for
      // task-id validation) carries AV's call-time annotation plus the
      // native suffix. The native token must never win; the annotation
      // guards the resume exactly like in-window metadata would.
      await expectRejection(
        "out-of-window child guards via its title annotation (native suffix excluded)",
        /Task ses_title_child ran variant "general-seek" \(variant "seek"\) - resume it with "general-seek" or its counterpart "explore-seek", not "general-light" \(variant "light"\)/,
        call("f14", { subagent_type: "general-light", prompt: "x", task_id: "ses_title_child" }),
      )
      await hooks["tool.execute.before"](...call("f14b", { subagent_type: "explore-seek", prompt: "x", task_id: "ses_title_child" }))
      // Guard fallback - TRUTHFUL MODEL inference: no part, no annotation,
      // but the child's last leg actually ran glm-5.3 - unique within general
      // -> general-bunny. The stale session-row model is never consulted.
      await expectRejection(
        "out-of-window child guards via its last-leg model (unique map)",
        /Task ses_model_child ran variant "general-bunny" \(variant "bunny"\) - resume it with "general-bunny" or its counterpart "explore-bunny", not "general-light" \(variant "light"\)/,
        call("f15", { subagent_type: "general-light", prompt: "x", task_id: "ses_model_child" }),
      )
      // Attribution ladder (pure): validated title annotation beats
      // everything; the stale row model is never inference input; the
      // truthful per-child model both infers and replaces the display model.
      {
        const { attributeCandidates, variantModelNames } = __testInternals
        const modelIndex = variantModelNames(sidecar)
        const validAliases = new Set(["explore-seek", "explore-bunny", "general-seek", "general-light", "general-bunny"])
        const candidates = [
          { id: "ses_title_child", title: "Docs review: LLM onboarding (@general-seek) (@general subagent)", agent: "general", model: "zai-coding-plan/glm-5.3" },
          { id: "ses_model_child", title: "Untangled work", agent: "general" },
          { id: "ses_unknown_child", title: "Odd job (@not-a-variant) (@general subagent)", agent: "general" },
        ]
        await attributeCandidates(fakeClient, "C:/x", candidates, new Map(), modelIndex, validAliases)
        assert(candidates[0].variant === "general-seek", `ladder: validated title annotation wins over the stale row model (got ${candidates[0].variant})`)
        assert(candidates[1].variant === "general-bunny" && candidates[1].model === "zai-coding-plan/glm-5.3", `ladder: truthful model infers + replaces the display model (got ${candidates[1].variant}/${candidates[1].model})`)
        assert(candidates[2].variant === undefined, "ladder: unknown annotation tokens never attribute")
      }
    } finally {
      restoreHome()
      rmSync(tmpHome, { recursive: true, force: true })
    }
  }

  // --- unified task-list & calling modes: pure rules ---
  {
    assert(parentTuiMode({}) === "normal", "mode: no flags = normal")
    assert(parentTuiMode({ hidden: true }) === "hide-disable", "mode: hidden alone (legacy drift) = hide & disable")
    assert(parentTuiMode({ hidden: true, entry: { disable_base: undefined } }) === "hide-disable", "mode: hidden + absent disable_base = hide & disable")
    assert(parentTuiMode({ hidden: true, entry: { disable_base: false } }) === "just-hide", "mode: hidden + explicit false = just hide")
    assert(parentTuiMode({ entry: { disable_base: true } }) === "hide-disable", "mode: explicit disable_base = hide & disable")
    assert(parentTuiMode({ hidden: true, entry: { disable_base: true, default_variant: "seek" } }) === "hide-disable-fallback", "mode: + default_variant = fallback")
    assert(parentTuiMode({ entry: { disable_base: false, default_variant: "seek" } }) === "normal", "mode: fallback key without base-disable is inert")
    assert(parentTuiMode({ disable: true }) === "full-disable", "mode: config disable wins")
    assert(parentTuiMode({ entry: { disable: true, disable_base: true } }) === "full-disable", "mode: sidecar disable wins over base flags")
    assert(baseDisabledUnderDrift({ hidden: true }) === true, "drift: hidden + absent = base disabled")
    assert(baseDisabledUnderDrift({ hidden: true, disable_base: false }) === false, "drift: explicit false = not base disabled")
    assert(baseDisabledUnderDrift({ disable_base: true }) === true, "drift: explicit true = base disabled")
    assert(baseDisabledUnderDrift({}) === false, "drift: nothing set = not base disabled")
  }

  // --- unified modes: sidecar drift self-heal ---
  {
    const sidecar = emptyConfig()
    sidecar.agents = {
      explore: { parent: {}, variants: { seek: { model: "opencode/muse-spark-1.3-contributor-free" } } },
      general: { parent: {}, disable_base: false, variants: { light: {} } },
      plan: { parent: {}, disable: true, variants: {} },
      build: { parent: {}, variants: {} },
    }
    const healed = healSidecarBaseFlags(sidecar, [
      { name: "explore", hidden: true, hasEnabledVariant: true },
      { name: "general", hidden: true, hasEnabledVariant: true },
      { name: "plan", hidden: true, hasEnabledVariant: false },
      { name: "build", hidden: true, hasEnabledVariant: false },
    ])
    assert(healed.length === 1 && healed[0].agent === "explore", `heal: only legacy hidden-with-variants parents heal (got ${JSON.stringify(healed)})`)
    assert(sidecar.agents.explore.disable_base === true, "heal: disable_base pinned true")
    assert(sidecar.agents.general.disable_base === false, "heal: explicit just-hide untouched")
    assert(sidecar.agents.plan.disable_base === undefined, "heal: full-disabled parents untouched")
  }

  // --- v1 assembly: just-hide (explicit disable_base=false) is never base-disabled ---
  {
    const cfg = { agent: { explore: { hidden: true }, historian: { hidden: true } } }
    const sidecar = emptyConfig()
    sidecar.agents = {
      explore: { parent: {}, disable_base: false, variants: { light: { name: "explore-light", model: "opencode/muse-spark-1.3-contributor-free" } } },
      general: { parent: {}, variants: { light: { name: "general-light", model: "opencode/muse-spark-1.3-contributor-free" } } },
    }
    const assembled = __testAssembleAgents(cfg, sidecar)
    assert(!assembled.hiddenBaseParents.has("explore"), "just-hide: explicit disable_base=false never rejects")
    assert(!assembled.hiddenBaseParents.has("general") && !assembled.hiddenBaseParents.has("historian"), "unrelated parents untouched")
  }

  // --- v1 hook: just-hide stays callable; legacy hidden still rejects AND self-heals on disk ---
  {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "av-mode-"))
    mkdirSync(path.join(tmpHome, ".config", "opencode"), { recursive: true })
    const sidecar = emptyConfig()
    sidecar.agents = {
      explore: { parent: {}, disable_base: false, variants: { light: { name: "explore-light", model: "opencode/muse-spark-1.3-contributor-free" } } },
      general: { parent: {}, variants: { light: { name: "general-light", model: "opencode/muse-spark-1.3-contributor-free" } } },
    }
    writeFileSync(path.join(tmpHome, ".config", "opencode", "agent-variants.jsonc"), JSON.stringify(sidecar), "utf8")
    const restoreHome = fakeHome(tmpHome)
    try {
      const sessions = new Map([["ses_parent", { id: "ses_parent", model: { providerID: "closedrouter", modelID: "glm-5.3" } }]])
      const fakeClient = {
        tui: { showToast: async () => true },
        session: {
          get: async ({ path }) => ({ data: sessions.get(path.id) }),
          messages: async () => ({ data: [{ parts: [] }] }),
        },
      }
      const hooks = await __testInternals.createHooks({ client: fakeClient, directory: "C:/x" }, sidecar)
      await hooks.config({ agent: { explore: { hidden: true }, general: { hidden: true } } })

      // Just-hide: the hidden parent stays callable - no rejection, no rewrite.
      const justHideArgs = { subagent_type: "explore", prompt: "x" }
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "m1" }, { args: justHideArgs })
      assert(justHideArgs.subagent_type === "explore", `just-hide parent stays callable (got ${justHideArgs.subagent_type})`)

      // Legacy hidden (absent disable_base): rejects AND the sidecar self-heals disable_base=true on disk.
      let rejected
      try {
        await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "m2" }, { args: { subagent_type: "general", prompt: "x" } })
      } catch (error) {
        rejected = error
      }
      assert(rejected && /Agent "general" is disabled - use one of its variants: general-light/.test(String(rejected?.message)), `legacy hidden still rejects (got ${rejected?.message ?? "no error"})`)
      const healed = JSON.parse(readFileSync(path.join(tmpHome, ".config", "opencode", "agent-variants.jsonc"), "utf8"))
      assert(healed.agents?.general?.disable_base === true, "self-heal pinned disable_base=true on disk")
      assert(healed.agents?.explore?.disable_base === false, "self-heal left the explicit just-hide alone")
    } finally {
      restoreHome()
      rmSync(tmpHome, { recursive: true, force: true })
    }
  }

  // --- v2 assembly: variant-key resume matching (parent flipping) ---
  {
    const editor = stubV2Editor({
      explore: { id: "explore", name: "explore", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: {}, headers: {}, body: {} }, mode: "subagent", description: "Explore.", permissions: [] },
      general: { id: "general", name: "general", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: {}, headers: {}, body: {} }, mode: "subagent", description: "General.", permissions: [] },
    })
    const sidecar = emptyConfig()
    sidecar.agents = {
      explore: { parent: {}, variants: { seek: { temperature: 0.2 } } },
      general: { parent: {}, variants: { seek: { temperature: 0.2 }, light: { temperature: 0.3 } } },
    }
    const assembly = assembleV2Agents(editor, sidecar)
    assert(assembly.aliases.has("explore-seek") && assembly.aliases.has("general-seek") && assembly.aliases.has("general-light"), "v2 flip fixture aliases registered")
    assert(!v2ResumeViolation("t1", "general-seek", "explore-seek", assembly), "v2: same-key parent flip allowed")
    assert(!v2ResumeViolation("t2", "explore-seek", "explore-seek", assembly), "v2: same-alias resume allowed")
    const mismatch = v2ResumeViolation("t3", "general-light", "explore-seek", assembly)
    assert(
      mismatch && /Task t3 ran variant "explore-seek" \(variant "seek"\) - resume it with "explore-seek" or its counterpart "general-seek", not "general-light" \(variant "light"\)\. To switch variants deliberately, retry with "\[switch\]" in the description\.$/.test(mismatch),
      `v2: cross-key resume rejected with counterpart hint + switch tag teaching (got ${mismatch})`,
    )
    assert(!v2ResumeViolation("t4", "general-light", undefined, assembly), "v2: base children fail open")
    assert(!v2ResumeViolation("t5", "general-light", "historian", assembly), "v2: non-AV agents fail open")
    assert(v2CounterpartAlias("general", "seek", assembly) === "general-seek", "v2: counterpart alias resolves for base-resume hints")
    assert(v2CounterpartAlias("general", "seek", assembly) !== "explore-seek", "v2: counterpart stays within the requested parent")
  }

  // --- v1 assembly + before-hook: base-disable default_variant fallback ---
  {
    const cfg = {}
    const sidecar = emptyConfig()
    sidecar.agents = {
      explore: {
        parent: {},
        disable_base: true,
        default_variant: "seek",
        variants: {
          seek: { name: "explore-seek", model: "opencode/muse-spark-1.3-contributor-free" },
          light: { name: "explore-light", model: "opencode/muse-spark-1.3-contributor-free" },
        },
      },
      // Invalid default (no such enabled variant): reject behavior preserved.
      general: { parent: {}, disable_base: true, default_variant: "gone", variants: { light: { name: "general-light", model: "opencode/muse-spark-1.3-contributor-free" } } },
      // Enabled parent: default_variant is inert.
      plan: { parent: {}, default_variant: "light", variants: { light: { name: "plan-light", model: "opencode/muse-spark-1.3-contributor-free" } } },
    }
    const assembled = __testAssembleAgents(cfg, sidecar)
    assert(assembled.defaultReroutes.get("explore") === "explore-seek", "assembly: valid default_variant resolves to the variant alias")
    assert(!assembled.defaultReroutes.has("general"), "assembly: invalid default_variant produces no reroute")
    assert(assembled.diagnostics.some((d) => d.level === "warning" && d.agent === "general" && d.message.includes('default_variant "gone" does not match')), "assembly: invalid default_variant warns")
    assert(!assembled.defaultReroutes.has("plan"), "assembly: enabled parent never reroutes (default inert)")
    assert(assembled.hiddenBaseParents.has("explore") && assembled.hiddenBaseParents.has("general") && !assembled.hiddenBaseParents.has("plan"), "assembly: hidden-base set unchanged by fallbacks")

    const tmpHome = mkdtempSync(path.join(tmpdir(), "av-fallback-"))
    mkdirSync(path.join(tmpHome, ".config", "opencode"), { recursive: true })
    writeFileSync(path.join(tmpHome, ".config", "opencode", "agent-variants.jsonc"), JSON.stringify(sidecar), "utf8")
    const restoreHome = fakeHome(tmpHome)
    try {
      const sessions = new Map([
        ["ses_parent", { id: "ses_parent", model: { providerID: "closedrouter", modelID: "glm-5.3" } }],
        ["ses_variant_child", { id: "ses_variant_child", parentID: "ses_parent" }],
        ["ses_light_child", { id: "ses_light_child", parentID: "ses_parent" }],
        ["ses_base_child", { id: "ses_base_child", parentID: "ses_parent" }],
      ])
      const partsByChild = new Map([
        ["ses_variant_child", { id: "prt_v", type: "tool", tool: "task", callID: "call_v", state: { status: "completed", input: { subagent_type: "explore-seek" }, metadata: { sessionId: "ses_variant_child", agentVariants: { alias: "explore-seek" } } } }],
        ["ses_light_child", { id: "prt_l", type: "tool", tool: "task", callID: "call_l", state: { status: "completed", input: { subagent_type: "explore-light" }, metadata: { sessionId: "ses_light_child", agentVariants: { alias: "explore-light" } } } }],
        ["ses_base_child", { id: "prt_b", type: "tool", tool: "task", state: { status: "completed", input: { subagent_type: "explore" }, metadata: { sessionId: "ses_base_child" } } }],
      ])
      const fakeClient = {
        tui: { showToast: async () => true },
        session: {
          get: async ({ path }) => ({ data: sessions.get(path.id) }),
          messages: async () => ({ data: [{ parts: [...partsByChild.values()] }] }),
        },
      }
      const hooks = await __testInternals.createHooks({ client: fakeClient, directory: "C:/x" }, sidecar)
      await hooks.config({})

      // Fresh base call with a valid fallback: routed as the variant, never
      // rejected. Execution runs the parent (v1 virtual-agent design), the
      // description is annotated as the variant, and the after-hook restores
      // the alias on the persisted input - it reads as the variant call.
      const reroutedArgs = { subagent_type: "explore", prompt: "x", description: "probe" }
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "fb1" }, { args: reroutedArgs })
      assert(reroutedArgs.description.includes("(@explore-seek)"), `rerouted call is annotated as the variant (got ${reroutedArgs.description})`)
      assert(reroutedArgs.subagent_type === "explore", `execution agent is the parent, like a direct variant call (got ${reroutedArgs.subagent_type})`)
      await hooks["tool.execute.after"]({ tool: "task", sessionID: "ses_parent", callID: "fb1", args: reroutedArgs }, { title: "t", output: "ok" })
      assert(reroutedArgs.subagent_type === "explore-seek", `persisted input reads as the default variant call (got ${reroutedArgs.subagent_type})`)

      // Invalid fallback: reject-with-list behavior preserved.
      let rejected
      try {
        await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "fb2" }, { args: { subagent_type: "general", prompt: "x" } })
      } catch (error) {
        rejected = error
      }
      assert(rejected && /Agent "general" is disabled - use one of its variants: general-light/.test(String(rejected?.message)), `invalid fallback keeps the reject behavior (got ${rejected?.message ?? "no error"})`)

      // Enabled parent: no rewrite, no rejection - the base runs as itself.
      const planArgs = { subagent_type: "plan", prompt: "x" }
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "fb3" }, { args: planArgs })
      assert(planArgs.subagent_type === "plan", "enabled parent with default_variant is never rewritten")

      // Continuations resolve through the same fallback once the task id is
      // validated: typing the base means typing its default variant.
      // (1) A child that ran the default variant continues as it - allowed,
      //     annotated, model-bound, alias restored on the persisted input.
      const seekResume = { subagent_type: "explore", prompt: "x", description: "second round", task_id: "ses_variant_child" }
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "fb4" }, { args: seekResume })
      assert(seekResume.subagent_type === "explore", `base resume of the default-variant child is not rejected and executes as the parent (got ${seekResume.subagent_type})`)
      assert(seekResume.description === "second round (@explore-seek)", `base resume is annotated as the default variant (got ${seekResume.description})`)
      const seekResumeMessage = { message: { model: { providerID: "closedrouter", modelID: "glm-5.3" } }, parts: [] }
      await hooks["chat.message"]({ sessionID: "ses_variant_child", agent: "explore" }, seekResumeMessage)
      assert(seekResumeMessage.message.model.modelID === "muse-spark-1.3-contributor-free", `resumed child runs the default variant's model (got ${seekResumeMessage.message.model.modelID})`)
      await hooks["tool.execute.after"]({ tool: "task", sessionID: "ses_parent", callID: "fb4", args: seekResume }, { title: "second round (@explore-seek)", output: "ok" })
      assert(seekResume.subagent_type === "explore-seek", `persisted input reads as the default variant call (got ${seekResume.subagent_type})`)

      // (2) A child that ran ANOTHER variant: the base resolves to seek, so
      //     this is a cross-variant switch - rejected naming both, allowed
      //     only with the deliberate "[switch]" opt-in.
      const lightResume = { subagent_type: "explore", prompt: "x", description: "second round", task_id: "ses_light_child" }
      let switchRejected
      try {
        await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "fb6" }, { args: lightResume })
      } catch (error) {
        switchRejected = error
      }
      const switchMessage = String(switchRejected?.message)
      assert(switchRejected && /ran variant "explore-light" \(variant "light"\)/.test(switchMessage), `base resume of another variant's child is rejected (got ${switchMessage})`)
      assert(/not "explore-seek" \(variant "seek" - the base "explore" resolves to it\)\./.test(switchMessage), `rejection explains that the base resolves to the default variant (got ${switchMessage})`)
      assert(/\[switch\]/.test(switchMessage), "rejection still teaches the deliberate-switch opt-in")
      const switchedResume = { subagent_type: "explore", prompt: "x", description: "second round [switch]", task_id: "ses_light_child" }
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "fb7" }, { args: switchedResume })
      assert(switchedResume.subagent_type === "explore", `[switch] base resume is allowed and executes as the parent (got ${switchedResume.subagent_type})`)
      assert(switchedResume.description === "second round [switch] (@explore-seek ← explore-light)", `[switch] base resume is annotated as a switch to the default variant (got ${switchedResume.description})`)

      // (3) A child with no variant on record (a pre-variant base task):
      //     continues as the default variant, exactly what a fresh base
      //     call gets today.
      const baseResume = { subagent_type: "explore", prompt: "x", description: "resume base child", task_id: "ses_base_child" }
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "fb5" }, { args: baseResume })
      assert(baseResume.subagent_type === "explore", `base resume of an unattributed child executes as the parent (got ${baseResume.subagent_type})`)
      assert(baseResume.description === "resume base child (@explore-seek)", `base resume of an unattributed child is annotated as the default variant (got ${baseResume.description})`)
    } finally {
      restoreHome()
      rmSync(tmpHome, { recursive: true, force: true })
    }
  }

  // --- v2 assembly: unification - hidden parent definition base-disables ---
  {
    const editor = stubV2Editor({
      build: { id: "build", name: "build", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: {}, headers: {}, body: {} }, system: "You are build.", description: "Build things.", mode: "all", hidden: true, color: "#3af", steps: 5, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
      dreamer: { id: "dreamer", name: "dreamer", request: { settings: {}, headers: {}, body: {} }, mode: "subagent", hidden: true, permissions: [] },
    })
    const sidecar = emptyConfig()
    sidecar.agents = { build: { parent: {}, variants: { plain: { temperature: 0.2 } } } }
    const assembly = assembleV2Agents(editor, sidecar)
    assert(assembly.hiddenBaseParents.has("build"), "v2: hidden parent definition with enabled variants is base-disabled")
    assert(!assembly.hiddenBaseParents.has("dreamer"), "v2: hidden agent without a sidecar entry is never touched")
    const alias = editor.map.get("build-plain")
    assert(alias && alias.hidden === false, "v2: variant alias stays visible")
  }

  // --- v2 assembly: parent hidden, alias visible ---
  {
    const editor = stubV2Editor({
      build: { id: "build", name: "build", model: { providerID: "zai", id: "glm-5.3" }, request: { settings: {}, headers: {}, body: {} }, system: "You are build.", description: "Build things.", mode: "all", hidden: false, color: "#3af", steps: 5, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
    })
    const sidecar = emptyConfig()
    sidecar.agents = { build: { parent: {}, disable_base: true, variants: { plain: { temperature: 0.2 } } } }
    const assembly = assembleV2Agents(editor, sidecar)
    const parent = editor.map.get("build")
    assert(parent.hidden === true, "v2: disable_base hides the parent definition")
    const alias = editor.map.get("build-plain")
    assert(alias && alias.hidden === false, "v2: variant alias stays visible")
    assert(assembly.aliases.has("build-plain"), "v2: variant route registered")
  }
}


// Correlation v2: tail-windowed parent fetches (never full-list), continuation
// pre-registration (zero parent fetches), stale-state safety for manual or
// automated post-call messages, and base-continuation clears.
function testCorrelationSameMillisecond() {
  const { correlateTaskRoute } = __testInternals
  // Two variant calls whose hooks ran in the same millisecond (parallel
  // calls do): the child of the SECOND call must be credited to it, not to
  // the older call that shares its timestamp.
  const known = new Map()
  const byCall = new Map()
  const list = []
  const mk = (callID) => {
    const route = { alias: "explore-light", parent: "explore", key: "light", targetAgent: "explore", patch: {}, callID, parentSessionID: "ses_parent", createdAt: 1700000000000 }
    known.set(route.alias, route)
    byCall.set(callID, route)
    list.push(route)
    return route
  }
  const first = mk("call_first")
  const second = mk("call_second")
  const priorPart = (child) => ({
    id: "prt_prior",
    callID: "call_prior_round",
    state: { status: "running", input: { subagent_type: "explore" }, metadata: { sessionId: child, agentVariants: { alias: "explore-light" } } },
  })
  const { route, proof } = correlateTaskRoute(list, byCall, new Map(), known, "ses_second_child", priorPart("ses_second_child"))
  assert(route === second, "same-millisecond calls: the later call is credited (got " + (route && route.callID) + ")")
  assert(proof === "metadata", "the alias fallback still reports the metadata proof")
  // Once the later call finished and left the maps, the older one is found again.
  byCall.delete("call_second")
  list.splice(list.indexOf(second), 1)
  const again = correlateTaskRoute(list, byCall, new Map(), known, "ses_first_child", priorPart("ses_first_child"))
  assert(again.route === first, "with the later call gone the remaining call is credited")
}

async function testCorrelationV2() {
  const { createHooks } = __testInternals
  const messagesCalls = []
  const toasts = []
  let newPartStatus = "running"
  // liveRoute hot-reloads the sidecar from the real config dir; point HOME at
  // a temp profile so validation sees exactly this test's variant.
  const tmpHome = mkdtempSync(path.join(tmpdir(), "av-live-"))
  mkdirSync(path.join(tmpHome, ".config", "opencode"), { recursive: true })
  const sidecar = emptyConfig()
  sidecar.agents = { explore: { parent: {}, variants: { "explore-light": { name: "explore-light", model: "opencode/muse-spark-1.3-contributor-free", variant: "xhigh" } } } }
  writeFileSync(path.join(tmpHome, ".config", "opencode", "agent-variants.jsonc"), JSON.stringify(sidecar), "utf8")
  const restoreHome = fakeHome(tmpHome)
  const childPartFor = (child, callID) => ({
    id: `prt_${child}`, type: "tool", tool: "task", callID,
    state: { status: child === "ses_child_new" ? newPartStatus : "completed", input: { subagent_type: "explore" }, metadata: { sessionId: child } },
  })
  const sessions = new Map([
    ["ses_parent", { id: "ses_parent", model: { providerID: "closedrouter", modelID: "glm-5.3" } }],
    ["ses_child1", { id: "ses_child1", parentID: "ses_parent" }],
    ["ses_child_new", { id: "ses_child_new", parentID: "ses_parent" }],
    ["ses_ghost_child", { id: "ses_ghost_child", parentID: "ses_parent" }],
  ])
  const fakeClient = {
    tui: {
      showToast: async (payload) => {
        toasts.push(JSON.stringify(payload))
        return true
      },
    },
    session: {
      get: async ({ path }) => ({ data: sessions.get(path.id) }),
      messages: async ({ path, query }) => {
        messagesCalls.push({ path: path.id, query })
        return { data: [{ parts: [childPartFor("ses_child_new", "call_new")] }] }
      },
    },
  }
  const hooks = await createHooks({ client: fakeClient, directory: "C:/x" }, sidecar)
  await hooks.config({ agent: { explore: {} } })

  // 1) Continuation: route pre-registered from call args, applies with no
  //    correlation fetches. The variant-key resume guard performs exactly
  //    ONE bounded tail fetch to read the child's recorded variant (this
  //    fixture's part belongs to another child -> fail open).
  await hooks["tool.execute.before"](
    { tool: "task", sessionID: "ses_parent", callID: "call_cont" },
    { args: { subagent_type: "explore-light", prompt: "x", description: "d", sessionID: "ses_child1" } },
  )
  const cont = { message: { model: { providerID: "closedrouter", modelID: "glm-5.3" } }, parts: [] }
  await hooks["chat.message"]({ sessionID: "ses_child1", agent: "explore" }, cont)
  assert(cont.message.model.providerID === "opencode", "continuation applies the variant model")
  assert(messagesCalls.length === 1 && Number.isFinite(messagesCalls[0].query?.limit) && messagesCalls[0].query.limit > 0, `continuation performs only the resume guard's bounded fetch (got ${JSON.stringify(messagesCalls)})`)

  // 2) The call completes -> bindings released; a manual/automated message to
  //    the same child afterwards must NOT reapply the stale route.
  await hooks["tool.execute.after"]({ tool: "task", sessionID: "ses_parent", callID: "call_cont" }, { title: "t", output: "ok" })
  const manual = { message: { model: { providerID: "closedrouter", modelID: "glm-5.3" } }, parts: [] }
  await hooks["chat.message"]({ sessionID: "ses_child1", agent: "explore" }, manual)
  assert(manual.message.model.providerID === "closedrouter", "post-call manual messages keep the session model")

  // 3) New call: correlation fetches ONLY a bounded tail window.
  await hooks["tool.execute.before"](
    { tool: "task", sessionID: "ses_parent", callID: "call_new" },
    { args: { subagent_type: "explore-light", prompt: "x" } },
  )
  const fresh = { message: { model: {} }, parts: [] }
  await hooks["chat.message"]({ sessionID: "ses_child_new", agent: "explore" }, fresh)
  assert(fresh.message.model.providerID === "opencode", "new-call correlation applies the variant model")
  assert(messagesCalls.length > 0 && messagesCalls.every((c) => Number.isFinite(c.query?.limit) && c.query.limit > 0), "every parent-history fetch is tail-window limited")
  assert(messagesCalls.some((c) => c.query.limit === 16 || c.query.limit === 48), "windows use the configured sizes")

  // 4) Base continuation to a child with stale route state clears it before
  //    any message runs (no wrong-variant application).
  await hooks["tool.execute.before"](
    { tool: "task", sessionID: "ses_parent", callID: "call_cont2" },
    { args: { subagent_type: "explore-light", prompt: "x", sessionID: "ses_child1" } },
  )
  await hooks["tool.execute.before"](
    { tool: "task", sessionID: "ses_parent", callID: "call_base" },
    { args: { subagent_type: "explore", prompt: "x", sessionID: "ses_child1" } },
  )
  const afterBase = { message: { model: { providerID: "closedrouter", modelID: "glm-5.3" } }, parts: [] }
  await hooks["chat.message"]({ sessionID: "ses_child1", agent: "explore" }, afterBase)
  assert(afterBase.message.model.providerID === "closedrouter", "base continuation must not inherit the stale variant route")

  // 5) Route-object identity: a call whose model applied via the pending/
  //    correlation path must NOT trigger the never-applied diagnostic (the
  //    pending entry and the byCall route are now the same instance).
  newPartStatus = "completed"
  await hooks["tool.execute.after"](
    { tool: "task", sessionID: "ses_parent", callID: "call_new", args: { subagent_type: "explore", prompt: "x" } },
    { title: "t", output: "ok", metadata: {} },
  )
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert(!toasts.some((toast) => toast.includes("never applied")), `applied call must not warn (got: ${toasts.join(" | ")})`)

  // 6) Genuine miss: route requested, no child message ever applied -> the
  //    diagnostic fires with the call id, and lands in the debug log even
  //    with debug mode off ([always] line).
  await hooks["tool.execute.before"](
    { tool: "task", sessionID: "ses_parent", callID: "call_miss" },
    { args: { subagent_type: "explore-light", prompt: "x" } },
  )
  await hooks["tool.execute.after"](
    { tool: "task", sessionID: "ses_parent", callID: "call_miss", args: { subagent_type: "explore", prompt: "x" } },
    { title: "t", output: "ok", metadata: {} },
  )
  await new Promise((resolve) => setTimeout(resolve, 1100))
  const missToast = toasts.find((toast) => toast.includes("never applied"))
  assert(missToast, "genuine correlation miss must warn")
  assert(missToast.includes("call_miss"), "the never-applied warning carries the call id")
  const debugLogText = readFileSync(path.join(tmpHome, ".config", "opencode", "agent-variants.debug.log"), "utf8")
  assert(debugLogText.includes("[always] Agent variant route never applied") && debugLogText.includes("call_miss"), "never-applied anomaly is captured unconditionally in the debug log")
  assert(debugLogText.includes("[always] diagnostic queued"), "queued warning diagnostics are captured unconditionally")

  // 7) v1 task_id resume: the model resumes a prior round's child via the
  //    `task_id` arg (v1's actual resume key). Must pre-register (no
  //    correlation fetches) and must NOT warn. The resume guard still makes
  //    its single bounded validation fetch.
  const fetchesBeforeResume = messagesCalls.length
  await hooks["tool.execute.before"](
    { tool: "task", sessionID: "ses_parent", callID: "call_resume" },
    { args: { subagent_type: "explore-light", prompt: "resume it", task_id: "ses_child1" } },
  )
  const resumeOut = { message: { model: { providerID: "closedrouter", modelID: "glm-5.3" } }, parts: [] }
  await hooks["chat.message"]({ sessionID: "ses_child1", agent: "explore" }, resumeOut)
  assert(resumeOut.message.model.providerID === "opencode", "task_id resume applies the variant model")
  assert(messagesCalls.length === fetchesBeforeResume + 1, `task_id resume adds only the resume guard's bounded fetch (delta ${messagesCalls.length - fetchesBeforeResume})`)
  await hooks["tool.execute.after"](
    { tool: "task", sessionID: "ses_parent", callID: "call_resume", args: { subagent_type: "explore" } },
    { title: "t", output: "ok", metadata: {} },
  )

  // 8) Ghost-warning suppression: a prior round's RUNNING part for the same
  //    child (alias in metadata) + a live call for that alias -> the alias
  //    fallback must resolve to the LIVE call instance so appliedCount is
  //    visible to that call's after-hook.
  const ghostPart = {
    id: "prt_old_round", type: "tool", tool: "task", callID: "call_old_round",
    state: { status: "running", input: { subagent_type: "explore" }, metadata: { sessionId: "ses_ghost_child", agentVariants: { alias: "explore-light" } } },
  }
  const messagesBase = fakeClient.session.messages
  fakeClient.session.messages = async ({ path, query }) => {
    messagesCalls.push({ path: path.id, query })
    return { data: [{ parts: [ghostPart] }] }
  }
  await hooks["tool.execute.before"](
    { tool: "task", sessionID: "ses_parent", callID: "call_ghost" },
    { args: { subagent_type: "explore-light", prompt: "x" } },
  )
  const ghostOut = { message: { model: { providerID: "closedrouter", modelID: "glm-5.3" } }, parts: [] }
  await hooks["chat.message"]({ sessionID: "ses_ghost_child", agent: "explore" }, ghostOut)
  assert(ghostOut.message.model.providerID === "opencode", "alias fallback applies the variant model via the prior part")
  await hooks["tool.execute.after"](
    { tool: "task", sessionID: "ses_parent", callID: "call_ghost", args: { subagent_type: "explore" } },
    { title: "t", output: "ok", metadata: {} },
  )
  await new Promise((resolve) => setTimeout(resolve, 1100))
  const ghostToast = toasts.find((toast) => toast.includes("never applied") && toast.includes("call_ghost"))
  assert(!ghostToast, `live-call alias fallback must not produce a ghost never-applied warning (got: ${ghostToast})`)

  restoreHome()
  rmSync(tmpHome, { recursive: true, force: true })
}
await testHistoryRepairSkipsRunningParts()

/** An env that keeps the test away from the developer's real config: the global folder and the home `.opencode` both live under `dir`. */
function isolatedEnv(dir) {
  return { XDG_CONFIG_HOME: join(dir, "xdg"), OPENCODE_TEST_HOME: join(dir, "home") }
}
function testSelfwire() {
  // Identity matching: npm specs AND local checkout folders.
  assert(isAgentVariantsSpec("@mirrowel/opencode-agent-variants"), "npm spec matches")
  assert(isAgentVariantsSpec("@mirrowel/opencode-agent-variants@dev"), "tagged npm spec matches")
  assert(isAgentVariantsSpec("file:///C:/Projects/OC%20Plugins/agent-variants"), "local checkout folder matches")
  assert(isAgentVariantsSpec("file:///C:/cache/@mirrowel/opencode-agent-variants@dev"), "cache folder matches")
  assert(!isAgentVariantsSpec("@mirrowel/opencode-config-studio"), "studio spec does not match")
  assert(!isAgentVariantsSpec("file:///C:/Projects/OC%20Plugins/opencode-config-studio"), "studio folder does not match")
  assert(isConfigStudioSpec("file:///C:/Projects/OC%20Plugins/opencode-config-studio"), "studio folder detected")
  assert(isConfigStudioSpec("@mirrowel/opencode-config-studio@latest"), "studio npm detected")

  // No registration -> no-op.
  {
    const dir = mkdtempSync(join(tmpdir(), "av-selfwire-"))
    const globalDir = join(dir, "xdg", "opencode")
    mkdirSync(globalDir, { recursive: true })
    try {
      writeFileSync(join(globalDir, "opencode.json"), JSON.stringify({ plugin: ["@cortexkit/other"] }), "utf8")
      const result = ensureTuiRegistration({ env: isolatedEnv(dir) })
      if (result.status !== "not-registered") throw new Error(`expected not-registered, got ${result.status}`)
      if (existsSync(join(globalDir, "tui.json"))) throw new Error("tui.json must not be created")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Studio present anywhere -> stands down even with AV registered.
  {
    const dir = mkdtempSync(join(tmpdir(), "av-selfwire-"))
    const globalDir = join(dir, "xdg", "opencode")
    mkdirSync(globalDir, { recursive: true })
    try {
      writeFileSync(
        join(globalDir, "opencode.json"),
        JSON.stringify({ plugin: ["@mirrowel/opencode-agent-variants", "file:///C:/somewhere/opencode-config-studio"] }),
        "utf8",
      )
      const result = ensureTuiRegistration({ env: isolatedEnv(dir) })
      if (result.status !== "skipped-studio") throw new Error(`expected skipped-studio, got ${result.status}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Mirrors the registration level; local wins over npm; already-wired is a
  // no-op; stale/mismatched mirrors auto-correct.
  {
    const dir = mkdtempSync(join(tmpdir(), "av-selfwire-"))
    const globalDir = join(dir, "xdg", "opencode")
    const project = join(dir, "project", "src")
    const localRepo = join(dir, "agent-variants")
    mkdirSync(globalDir, { recursive: true })
    mkdirSync(project, { recursive: true })
    mkdirSync(localRepo, { recursive: true })
    const localSpec = pathToFileURL(localRepo).href
    try {
      writeFileSync(join(globalDir, "opencode.json"), JSON.stringify({ plugin: ["@cortexkit/other", "@mirrowel/opencode-agent-variants@latest", localSpec] }), "utf8")
      writeFileSync(join(globalDir, "tui.json"), JSON.stringify({ plugin: ["@cortexkit/magic"] }), "utf8")

      const first = ensureTuiRegistration({ env: isolatedEnv(dir) })
      if (first.status !== "wired" || first.spec !== localSpec) throw new Error(`local must win: ${JSON.stringify(first)}`)
      const tui = JSON.parse(readFileSync(join(globalDir, "tui.json"), "utf8"))
      if (!tui.plugin.includes(localSpec) || !tui.plugin.includes("@cortexkit/magic")) throw new Error(`wire keeps foreign entries: ${JSON.stringify(tui.plugin)}`)

      const second = ensureTuiRegistration({ env: isolatedEnv(dir) })
      if (second.status !== "already-wired") throw new Error(`idempotent: ${second.status}`)

      // Mismatch correction: tui carries npm while server prefers local.
      writeFileSync(join(globalDir, "tui.json"), JSON.stringify({ plugin: ["@cortexkit/magic", "@mirrowel/opencode-agent-variants@dev", "@mirrowel/opencode-agent-variants@latest"] }), "utf8")
      const third = ensureTuiRegistration({ env: isolatedEnv(dir) })
      if (third.status !== "corrected") throw new Error(`expected corrected, got ${third.status}`)
      const fixed = JSON.parse(readFileSync(join(globalDir, "tui.json"), "utf8"))
      const own = fixed.plugin.filter((entry) => isAgentVariantsSpec(entry))
      if (own.length !== 1 || own[0] !== localSpec) throw new Error(`dedup + local alignment failed: ${JSON.stringify(fixed.plugin)}`)

      // Project-level registration mirrors to the project tui.json.
      writeFileSync(join(project, "opencode.json"), JSON.stringify({ plugin: [localSpec] }), "utf8")
      rmSync(join(globalDir, "opencode.json"))
      const fourth = ensureTuiRegistration({ env: isolatedEnv(dir), directory: project, worktree: join(dir, "project") })
      if (fourth.status !== "corrected" && fourth.status !== "wired") throw new Error(`project mirror failed: ${JSON.stringify(fourth)}`)
      const projectTui = JSON.parse(readFileSync(join(project, "tui.json"), "utf8"))
      if (!projectTui.plugin.includes(localSpec)) throw new Error(`project tui must carry the spec: ${JSON.stringify(projectTui)}`)
      const globalTui = JSON.parse(readFileSync(join(globalDir, "tui.json"), "utf8"))
        if (globalTui.plugin.some((entry) => isAgentVariantsSpec(entry))) throw new Error(`stale global mirror must be pruned: ${JSON.stringify(globalTui)}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // A tui file with a real syntax error is refused and left exactly as it
  // was. (Before the guarded engine it was overwritten with a near-empty
  // document and the result still said "wired".)
  {
    const dir = mkdtempSync(join(tmpdir(), "av-selfwire-"))
    const project = join(dir, "project")
    mkdirSync(project, { recursive: true })
    try {
      writeFileSync(join(project, "opencode.json"), JSON.stringify({ plugin: ["@mirrowel/opencode-agent-variants@latest"] }), "utf8")
      const broken = '{\n  "theme": "my-theme",\n  "plugin": ["@cortexkit/magic"]\n  "keybinds": { "leader": "ctrl+x" }\n}\n'
      writeFileSync(join(project, "tui.json"), broken, "utf8")
      const result = ensureTuiRegistration({ env: isolatedEnv(dir), directory: project, worktree: project })
      if (result.status !== "failed" || !/JSONC parse errors/.test(result.error)) throw new Error(`a broken tui file must be refused: ${JSON.stringify(result)}`)
      if (readFileSync(join(project, "tui.json"), "utf8") !== broken) throw new Error("a refused tui file must not change")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // The mirror goes into the tui file the level already has, tui.jsonc
  // included, and touches nothing else in it.
  {
    const dir = mkdtempSync(join(tmpdir(), "av-selfwire-"))
    const project = join(dir, "project")
    mkdirSync(project, { recursive: true })
    try {
      writeFileSync(join(project, "opencode.json"), JSON.stringify({ plugin: ["@mirrowel/opencode-agent-variants@latest"] }), "utf8")
      writeFileSync(join(project, "tui.jsonc"), '{\n  // my terminal setup\n  "theme": "my-theme",\n  "plugin": ["@cortexkit/magic",]\n}\n', "utf8")
      const result = ensureTuiRegistration({ env: isolatedEnv(dir), directory: project, worktree: project })
      if (result.status !== "wired" || !result.target.endsWith("tui.jsonc")) throw new Error(`expected wired into tui.jsonc: ${JSON.stringify(result)}`)
      const after = readFileSync(join(project, "tui.jsonc"), "utf8")
      if (!after.includes("// my terminal setup") || !after.includes('"my-theme"') || !after.includes("@cortexkit/magic") || !after.includes("opencode-agent-variants@latest")) {
        throw new Error(`tui.jsonc lost content: ${after}`)
      }
      if (existsSync(join(project, "tui.json"))) throw new Error("no tui.json is created next to an existing tui.jsonc")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function testEmbeddedDialogScope() {
  // Embedded scope (Config Studio): applyWizardUiSettings must NOT push
  // sidecar ui values into the host kv - the host's dialog settings rule.
  const record = []
  const config = emptyConfig()
  config.ui = { width: "xlarge", height: "max", height_percent: 100 }
  const makeApi = (scope) => ({
    dialogScope: scope,
    kv: { get: (_key, fallback) => fallback, set: (key, value) => record.push([key, value]), ready: true },
    ui: { dialog: { setSize: (size) => record.push(["setSize", size]) } },
  })
  applyWizardUiSettings(makeApi("standalone"), config)
  if (record.length === 0) throw new Error("standalone scope must push ui settings into kv")
  if (!record.some(([key]) => key === "agent-variants.ui-width")) throw new Error(`standalone scope writes own keys: ${JSON.stringify(record)}`)
  record.length = 0
  applyWizardUiSettings(makeApi("embedded"), config)
  if (record.length !== 0) throw new Error(`embedded scope must not touch kv/setSize: ${JSON.stringify(record)}`)
}

testSelfwire()
testEmbeddedDialogScope()

// --- unknown-task-id suggestions (tiered fuzzy match + list) ---

function testUnknownTaskIdSuggestions() {
  // levenshteinWithin basics.
  if (levenshteinWithin("ses_pzh4v", "ses_pzh4v4", 1) !== 1) throw new Error("levenshtein: one extra char is distance 1")
  if (levenshteinWithin("ses_abc", "ses_abd", 2) !== 1) throw new Error("levenshtein: substitution is distance 1")
  if (levenshteinWithin("ses_abc", "ses_xyz", 2) !== undefined) throw new Error("levenshtein: beyond max returns undefined")

  const near = [{ id: "ses_f595127c9ffeeenrCSx2Lpzh4v", title: "Seek: verify W10.4", agent: "explore-seek", updated: Date.now() - 3_600_000 }]
  // The user's real case: one char too many -> confident tier.
  {
    const message = buildUnknownTaskIdMessage("ses_f595127c9ffeeenrCSx2Lpzh4v4", near, { typoDistance: 3, suggestLimit: 10 })
    if (!message.includes("Closest match: ses_f595127c9ffeeenrCSx2Lpzh4v")) throw new Error(`distance-1 typo must be a confident match (got ${message})`)
    if (!message.includes("retry with that exact id")) throw new Error("confident tier wording")
    if (!message.includes("1h ago")) throw new Error("candidate age rendered")
  }
  // Distance 3 (within outer bound, beyond confident bound) -> fuzzy tier.
  {
    const message = buildUnknownTaskIdMessage("ses_f595127c9ffeeenrCSx2Lpzh4xyz", near, { typoDistance: 3, suggestLimit: 10 })
    if (!message.includes("Possible match (fuzzy): ses_f595127c9ffeeenrCSx2Lpzh4v")) throw new Error(`distance-3 typo must be fuzzy (got ${message})`)
    if (!message.includes("verify the title before resuming")) throw new Error("fuzzy tier wording")
  }
  // Distance 4 (beyond bound) -> explicit no-close-match note, list still there.
  {
    const message = buildUnknownTaskIdMessage("ses_f595127c9ffeeenrCSx2Lpqxyz", near, { typoDistance: 3, suggestLimit: 10 })
    if (!message.includes("No close match found")) throw new Error("beyond-bound typo notes no close match")
    if (!message.includes("Recent subagent sessions")) throw new Error("list survives a failed match")
  }
  // typoDistance 0 disables matching but keeps the list; suggestLimit 0 the reverse.
  {
    const noMatch = buildUnknownTaskIdMessage("ses_f595127c9ffeeenrCSx2Lpzh4v4", near, { typoDistance: 0, suggestLimit: 10 })
    if (noMatch.includes("Closest match") || noMatch.includes("Possible match")) throw new Error("typoDistance 0 disables matching")
    if (!noMatch.includes("Recent subagent sessions")) throw new Error("typoDistance 0 keeps the list")
    const noList = buildUnknownTaskIdMessage("ses_f595127c9ffeeenrCSx2Lpzh4v4", near, { typoDistance: 3, suggestLimit: 0 })
    if (!noList.includes("Closest match")) throw new Error("suggestLimit 0 keeps matching")
    if (noList.includes("Recent subagent sessions")) throw new Error("suggestLimit 0 disables the list")
  }
  // Cap + newest-first ordering.
  {
    const many = Array.from({ length: 12 }, (_, index) => ({ id: `ses_c${String(index).padStart(2, "0")}`, created: Date.now() - index * 1000 }))
    const message = buildUnknownTaskIdMessage("ses_totally_bogus_no_match", many, { typoDistance: 3, suggestLimit: 10 })
    const section = message.slice(message.indexOf("Recent subagent sessions"))
    if (section.includes("ses_c11")) throw new Error("list capped at 10 excludes the oldest")
    if (!section.includes("ses_c00") || section.indexOf("ses_c00") > section.indexOf("ses_c01")) throw new Error("list is newest-first")
  }
  // Truncation class: bogus is a strict prefix of the real id. Confident
  // regardless of edit distance within the bound, tailored wording, alias
  // replaces the parent agent, annotation stripped from the title.
  {
    const real = [{ id: "ses_f58bc8e97ffe9LtnJ3JJ6u9Q7J", title: "Embeddings research — seek (@explore-seek variant)", agent: "explore", updated: Date.now() - 3_600_000 }]
    const message = buildUnknownTaskIdMessage("ses_f58bc8e97ffe9LtnJ3JJ6u9Q", real, { typoDistance: 3, suggestLimit: 10 })
    if (!message.includes("id looks truncated - full id: ses_f58bc8e97ffe9LtnJ3JJ6u9Q7J")) throw new Error(`2-char truncation gets the truncated-class wording (got ${message})`)
    if (!message.includes(`"Embeddings research — seek" - explore-seek`)) throw new Error(`alias replaces parent agent, annotation stripped (got ${message})`)
    if (message.includes("(@explore-se")) throw new Error("no dangling partial annotation survives")
    if (message.includes("- explore -")) throw new Error("parent agent dropped when alias known")
  }
  // 3-char truncation: prefix evidence is confident even beyond the 2-edit
  // substitution bound (was fuzzy before the prefix tier).
  {
    const real = [{ id: "ses_real_child_abcde", title: "T", agent: "explore" }]
    const message = buildUnknownTaskIdMessage("ses_real_child_ab", real, { typoDistance: 3, suggestLimit: 10 })
    if (!message.includes("id looks truncated - full id: ses_real_child_abcde")) throw new Error(`3-char truncation is confident (got ${message})`)
    if (message.includes("Possible match")) throw new Error("3-char truncation must not fall to the fuzzy tier")
  }
  // 5-char truncation: beyond the bound entirely - no proposal, list only.
  {
    const real = [{ id: "ses_real_child_abcde", title: "T", agent: "explore" }]
    const message = buildUnknownTaskIdMessage("ses_real_child", real, { typoDistance: 3, suggestLimit: 10 })
    if (message.includes("truncated") || message.includes("Closest match") || message.includes("Possible match")) throw new Error(`beyond-bound truncation gets no proposal (got ${message})`)
    if (!message.includes("No close match found")) throw new Error("beyond-bound truncation notes no close match")
    if (!message.includes("Recent subagent sessions")) throw new Error("list still present for beyond-bound truncation")
  }
  // Word-boundary title truncation: no mid-token cuts, no dangling "(@...".
  {
    const long = [{ id: "ses_wordy_child", title: "Investigate the routing table regression reported in W10.4 (@explore-light variant)", agent: "explore" }]
    const message = buildUnknownTaskIdMessage("ses_wordy_childe", long, { typoDistance: 3, suggestLimit: 10 })
    if (message.includes("(@explore")) throw new Error("annotation must be stripped, never partially shown")
    if (!message.includes("- explore-light")) throw new Error(`stripped alias replaces the parent agent (got ${message})`)
    const quoted = message.match(/"([^"]*)…"/)
    if (quoted && /\S…$/.test(quoted[1])) throw new Error(`ellipsis must cut at a word boundary (got "${quoted[0]}")`)
  }
  // No candidates at all -> terse fallback shape.
  {
    const message = buildUnknownTaskIdMessage("ses_nope", [], { typoDistance: 3, suggestLimit: 10, variantsHint: true })
    if (!message.includes('Unknown task id "ses_nope" - no such session.')) throw new Error("terse first line")
    if (!message.includes("(or use one of its variants)")) throw new Error("variants hint respected")
    if (message.includes("No close match found")) throw new Error("no-candidate case skips the no-match note")
  }
  // Variant attribution: candidate.variant replaces the parent agent; the
  // title annotation is only a fallback source when the caller could not
  // attribute (metadata or model inference set .variant).
  {
    const attributed = [{ id: "ses_attr_child", title: "Pass-2 black-box REconstruction of the routing map", agent: "general", variant: "general-seek", updated: Date.now() - 420_000 }]
    const message = buildUnknownTaskIdMessage("ses_attr_childX", attributed, { typoDistance: 3, suggestLimit: 10 })
    if (!message.includes(`"Pass-2 black-box REconstruction of the…" - general-seek - 7m ago`)) throw new Error(`attributed variant replaces parent agent (got ${message})`)
    if (message.includes("- general -") || message.includes("(last model:")) throw new Error("parent/model dropped when variant known")
  }
  // Unattributed with a model: parent + last model fallback (the model
  // disambiguates same-parent variants when inference is impossible).
  {
    const unattributed = [{ id: "ses_model_child", title: "Pentest wave", agent: "general", model: "closedrouter/glm-5.3", updated: Date.now() - 3_600_000 }]
    const message = buildUnknownTaskIdMessage("ses_model_childX", unattributed, { typoDistance: 3, suggestLimit: 10 })
    if (!message.includes(`"Pentest wave" - general (last model: closedrouter/glm-5.3) - 1h ago`)) throw new Error(`unattributed fallback shows parent + model (got ${message})`)
  }
  // Title annotation alone (caller attributed nothing, title carries it).
  {
    const annotated = [{ id: "ses_annot_child", title: "Probe (@general-seek variant)", agent: "general", updated: Date.now() - 60_000 }]
    const message = buildUnknownTaskIdMessage("ses_annot_childX", annotated, { typoDistance: 3, suggestLimit: 10 })
    if (!message.includes(`"Probe" - general-seek - 1m ago`)) throw new Error(`annotation alias still works without .variant (got ${message})`)
  }
}

testUnknownTaskIdSuggestions()

// --- unknown-task-id: variant attribution wiring (metadata + inference) ---
async function testCandidateAttribution() {
  // attributeCandidates: metadata alias wins; (parent, model) inference fills
  // the rest; ambiguous/shared models and model-less variants never infer.
  {
    const sidecar = emptyConfig()
    sidecar.agents = {
      general: {
        parent: {},
        variants: {
          seek: { model: "closedrouter/muse-spark-1.3-contributor-free" },
          light: { model: "closedrouter/muse-spark" },
          heavy: { model: "closedrouter/muse-spark" },
          bare: {},
        },
      },
    }
    const modelIndex = __testInternals.variantModelNames(sidecar)
    const byModel = modelIndex.get("general")
    if (byModel?.get("closedrouter/muse-spark-1.3-contributor-free") !== "general-seek") throw new Error("unique model infers its variant")
    if (byModel?.has("closedrouter/muse-spark")) throw new Error("model shared by light+heavy never infers")
    if (byModel?.size !== 1) throw new Error(`only unique explicit models participate (got ${[...(byModel?.keys() ?? [])].join(",")})`)

    const candidates = [
      { id: "ses_meta", agent: "general", title: "Meta run", model: "closedrouter/glm-5.3" },
      { id: "ses_infer", agent: "general", title: "Infer run", model: "closedrouter/glm-5.3" },
      { id: "ses_ambig", agent: "general", title: "Ambiguous run", model: "closedrouter/muse-spark" },
      { id: "ses_bare", agent: "general", title: "Bare run" },
      { id: "ses_other", agent: "explore", title: "Other parent", model: "closedrouter/muse-spark-1.3-contributor-free" },
    ]
    // The stale session-row model is NEVER inference input (live incident:
    // rows carried the creation model after later legs and "confidently"
    // attributed the wrong variant). Inference reads the child's last-leg
    // model via a bounded probe - modeled here for ses_infer only.
    const probeClient = {
      session: {
        messages: async ({ path }) =>
          path?.id === "ses_infer"
            ? { data: [{ info: { role: "user", model: { providerID: "closedrouter", id: "muse-spark-1.3-contributor-free" } }, parts: [] }] }
            : { data: [] },
      },
    }
    const validAliases = new Set(["general-seek", "general-light", "general-heavy", "general-bare"])
    await __testInternals.attributeCandidates(probeClient, "C:/x", candidates, new Map([["ses_meta", "general-seek"]]), modelIndex, validAliases)
    if (candidates[0].variant !== "general-seek") throw new Error("metadata alias wins")
    if (candidates[1].variant !== "general-seek") throw new Error("unique last-leg model infers its variant")
    if (candidates[1].model !== "closedrouter/muse-spark-1.3-contributor-free") throw new Error("the truthful probe model replaces the stale row model for display")
    if (candidates[2].variant !== undefined) throw new Error("shared model stays unattributed")
    if (candidates[3].variant !== undefined) throw new Error("model-less candidate stays unattributed")
    if (candidates[4].variant !== undefined) throw new Error("inference only matches within the candidate's parent")
  }
  // collectTaskAliases: paginates via the before cursor (5 pages max) and
  // reads the task-part metadata (sessionId + agentVariants.alias).
  {
    const calls = []
    const pages = [
      Array.from({ length: 100 }, (_, i) => ({ info: { id: `m${i}` }, parts: i < 2 ? [{ type: "tool", tool: "task", state: { metadata: { sessionId: `ses_p1_${i}`, agentVariants: { alias: i === 0 ? "general-seek" : "explore-light" } } } }] : [] })),
      Array.from({ length: 40 }, (_, i) => ({ info: { id: `n${i}` }, parts: i === 3 ? [{ type: "tool", tool: "task", state: { metadata: { sessionId: "ses_p2_3", agentVariants: { alias: "general-flash" } } } }] : [] })),
    ]
    const fakeClient = {
      session: {
        messages: async (input) => {
          calls.push(input)
          const before = input?.query?.before
          const page = before === undefined ? pages[0] : pages[1]
          return { data: page }
        },
      },
    }
    const aliases = await __testInternals.collectTaskAliases(fakeClient, "C:/x", "ses_parent")
    if (calls.length !== 2) throw new Error(`pagination stops after a short page (got ${calls.length} calls)`)
    if (calls[1]?.query?.before !== "m99") throw new Error("before cursor is the last message id of the previous page")
    if (aliases.get("ses_p1_0") !== "general-seek" || aliases.get("ses_p1_1") !== "explore-light" || aliases.get("ses_p2_3") !== "general-flash") throw new Error("aliases collected across pages")
    if (aliases.size !== 3) throw new Error(`only task parts with aliases contribute (got ${aliases.size})`)
  }
  // Description-annotation source: aborted/error parts never receive the
  // agentVariants metadata stamp, but the before-hook's "(@alias variant)"
  // description annotation persists at call time - attribution must read it.
  // Fixture mirrors the user's real aborted bunny part verbatim.
  {
    const fakeClient = {
      session: {
        messages: async () => ({
          data: [
            {
              info: { id: "m0" },
              parts: [
                {
                  type: "tool",
                  tool: "task",
                  state: {
                    status: "error",
                    input: { description: "M4 round-11 review (fresh bunny) (@general-bunny variant)", prompt: "x", subagent_type: "general" },
                    metadata: { parentSessionId: "ses_parent", sessionId: "ses_f098cfccdffeAY8MUiLwdTc5Gv", model: { modelID: "glm-5.3", providerID: "zai-coding-plan" } },
                  },
                },
              ],
            },
          ],
        }),
      },
    }
    const aliases = await __testInternals.collectTaskAliases(fakeClient, "C:/x", "ses_parent")
    if (aliases.get("ses_f098cfccdffeAY8MUiLwdTc5Gv") !== "general-bunny") throw new Error(`aborted part attributes via its description annotation (got ${[...aliases.entries()].map(([k, v]) => `${k}=${v}`).join(", ")})`)
  }
  // parseVariantAnnotation: all historical forms, last token wins, complete
  // tokens only - partial "(@..." fragments (title truncation) never parse.
  {
    const { parseVariantAnnotation, stripVariantNotes, formatVariantNote } = await import("../dist/config.js")
    assert(parseVariantAnnotation("Run (@general-seek variant)")?.alias === "general-seek", "legacy form parses")
    assert(parseVariantAnnotation("Run (@general-seek)")?.alias === "general-seek", "terse form parses")
    const sw = parseVariantAnnotation("Run (@general-light ← general-seek)")
    assert(sw?.alias === "general-light" && sw?.switchedFrom === "general-seek", "switch form parses with switchedFrom")
    assert(parseVariantAnnotation("Custom name (@Deep Research variant)")?.alias === "Deep Research", "spaced alias parses")
    const stack = parseVariantAnnotation("Run (@general-light) (@explore-seek variant)")
    assert(stack?.alias === "explore-seek", "last token wins on parroted stacks")
    assert(parseVariantAnnotation("Run (@general-se…") === undefined, "partial token never parses")
    assert(parseVariantAnnotation("no annotation") === undefined, "plain text never parses")
    assert(parseVariantAnnotation(undefined) === undefined, "undefined tolerated")
    // OpenCode's native title suffix " (@agent subagent)" (task.ts appends it
    // on agent-switch resumes, AFTER our note) is grammatically identical to
    // the terse form - it must never be alias evidence (live incident:
    // candidates rendered "- general subagent" and the true (@general-seek)
    // was discarded).
    const native = parseVariantAnnotation("Docs review: LLM onboarding (@general-seek) (@general subagent)")
    assert(native?.alias === "general-seek", `native suffix excluded, our note wins (got ${native?.alias})`)
    assert(parseVariantAnnotation("Find stray repo artifacts (@general subagent)") === undefined, "native-only title never attributes")
    const nativeSwitch = parseVariantAnnotation("Resumed (@general-light ← explore-seek) (@general subagent)")
    assert(nativeSwitch?.alias === "general-light" && nativeSwitch?.switchedFrom === "explore-seek", "switch form survives a trailing native suffix")
    assert(stripVariantNotes("Docs review (@general-seek) (@general subagent)") === "Docs review", "strip removes the native suffix too (clean display; OpenCode re-appends)")
    // Rendering: with the live route map provided, an unknown token in a
    // title never displays as a variant - the row falls back to agent+model.
    {
      const { buildUnknownTaskIdMessage } = await import("../dist/config.js")
      const valid = new Set(["general-seek"])
      const rows = buildUnknownTaskIdMessage(
        "bogus",
        [
          { id: "ses_a", title: "Docs review (@general-seek) (@general subagent)", agent: "general", updated: Date.now() },
          { id: "ses_b", title: "Odd job (@not-a-variant) (@general subagent)", agent: "general", model: "zai-coding-plan/glm-5.3", updated: Date.now() },
        ],
        { typoDistance: 0, suggestLimit: 5, validAliases: valid },
      )
      assert(rows.includes('ses_a ("Docs review" - general-seek'), `validated annotation renders in the row (got ${rows})`)
      assert(rows.includes("ses_b (\"Odd job\" - general (last model: zai-coding-plan/glm-5.3)"), `unknown tokens fall back to agent+model, never display (got ${rows})`)
    }
    assert(stripVariantNotes("Run (@a) (@b variant) (@c ← d) end") === "Run end", "strip removes every form incl. stacks")
    assert(stripVariantNotes("Email me(@home) now") === "Email me now", "strip collapses spacing after mid-text tokens")
    assert(formatVariantNote("general-light") === "(@general-light)", "terse note format")
    assert(formatVariantNote("general-light", "general-seek") === "(@general-light ← general-seek)", "switch note format")
    const once = `${stripVariantNotes("Review (@general-light) (@general-light variant)")} ${formatVariantNote("general-light")}`
    const twice = `${stripVariantNotes(once)} ${formatVariantNote("general-light")}`
    assert(once === twice && once === "Review (@general-light)", "writer is idempotent (parrot stack collapses to one note)")
  }
}

// Resolves once `predicate` holds, or after `ms`, whichever comes first.
async function settlesWithin(predicate, ms) {
  const deadline = Date.now() + ms
  let wait = 5
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, wait))
    wait = Math.min(wait * 2, 100)
  }
  return predicate()
}

async function testFailedCallFinalization() {
  // OpenCode runs the task tool through the generic tool wrapper, which
  // triggers tool.execute.after only after `item.execute` succeeds. A failed
  // or aborted subagent therefore never reaches the after-hook: the host
  // records the outcome itself (terminal part, execution agent name left in
  // the stored input, no alias metadata) and publishes message.part.updated.
  // AV has to finish the call on that event, or the stored part keeps
  // reading as the parent agent forever.
  const sidecar = emptyConfig()
  sidecar.agents = { explore: { parent: {}, variants: { seek: { name: "explore-seek", model: "opencode/muse-spark-1.3-contributor-free" } } } }
  const tmpHome = mkdtempSync(path.join(tmpdir(), "av-failed-call-"))
  mkdirSync(path.join(tmpHome, ".config", "opencode"), { recursive: true })
  writeFileSync(path.join(tmpHome, ".config", "opencode", "agent-variants.jsonc"), JSON.stringify(sidecar), "utf8")
  const restoreHome = fakeHome(tmpHome)
  try {
    const sessions = new Map([
      ["ses_parent", { id: "ses_parent", model: { providerID: "closedrouter", modelID: "glm-5.3" } }],
      ["ses_fail_child", { id: "ses_fail_child", parentID: "ses_parent" }],
    ])
    // The parent's stored task parts, newest last. `parts[1]` is the call
    // under test; the host fills its input when it writes the part, from
    // the args object as it stands at that moment.
    const makeRig = () => {
      const parts = [
        { id: "prt_prev", type: "tool", tool: "task", callID: "call_prev", state: { status: "completed", input: { subagent_type: "explore-seek" }, metadata: { sessionId: "ses_fail_child", agentVariants: { alias: "explore-seek" } } } },
        { id: "prt_cur", messageID: "msg_cur", sessionID: "ses_parent", type: "tool", tool: "task", callID: "call_cur", state: { status: "running", input: {}, metadata: { sessionId: "ses_fail_child" }, time: { start: 1 } } },
      ]
      const patches = []
      const counter = { reads: 0 }
      const client = {
        tui: { showToast: async () => true },
        session: {
          get: async ({ path }) => ({ data: sessions.get(path.id) }),
          messages: async () => {
            counter.reads++
            return { data: [{ parts: parts.map((part) => structuredClone(part)) }] }
          },
          message: async () => ({ data: { parts: parts.map((part) => structuredClone(part)) } }),
        },
        _client: {
          patch: async (request) => {
            patches.push(structuredClone(request.body))
            const index = parts.findIndex((part) => part.id === request.body.id)
            parts[index] = structuredClone(request.body)
            return { data: {}, response: { ok: true, status: 200 } }
          },
        },
      }
      return { client, patches, counter, parts }
    }

    for (const outcome of [
      { label: "failed subagent", error: "Subagent failed (task_id: ses_fail_child): This model is not available in your subscription tier" },
      { label: "aborted task", error: "Tool execution aborted" },
    ]) {
      const rig = makeRig()
      const hooks = await __testInternals.createHooks({ client: rig.client, directory: "C:/x" }, sidecar)
      await hooks.config({})
      const args = { subagent_type: "explore-seek", prompt: "x", description: "probe", task_id: "ses_fail_child" }
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "call_cur" }, { args })
      // The host ends the call WITHOUT tool.execute.after: the terminal part
      // is persisted from the args as the before-hook left them (execution
      // agent name, annotated description) and announced.
      rig.parts[1] = { ...rig.parts[1], state: { ...rig.parts[1].state, input: structuredClone(args), status: "error", error: outcome.error, time: { start: 1, end: 2 } } }
      await hooks.event?.({ event: { type: "message.part.updated", properties: { sessionID: "ses_parent", part: structuredClone(rig.parts[1]), time: 2 } } })
      const repaired = await settlesWithin(() => rig.patches.length > 0, 5000)
      assert(repaired, `${outcome.label}: the stored task part is repaired after the outcome event`)
      const stored = rig.patches.at(-1).state
      assert(stored.status === "error" && stored.error === outcome.error, `${outcome.label}: repair keeps the terminal state and error text (got ${stored.status}: ${stored.error})`)
      assert(stored.input.subagent_type === "explore-seek", `${outcome.label}: stored input records the variant (got ${stored.input.subagent_type})`)
      assert(stored.metadata?.agentVariants?.alias === "explore-seek", `${outcome.label}: stored metadata carries the variant alias`)
    }

    // Success path unchanged: the after-hook still finalizes the call, and
    // the completion event that follows it must not write a second time.
    {
      const rig = makeRig()
      const hooks = await __testInternals.createHooks({ client: rig.client, directory: "C:/x" }, sidecar)
      await hooks.config({})
      const args = { subagent_type: "explore-seek", prompt: "x", description: "probe", task_id: "ses_fail_child" }
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID: "call_cur" }, { args })
      rig.parts[1].state.input = structuredClone(args)
      const output = { title: "probe (@explore-seek)", output: "SEEK-OK", metadata: {} }
      await hooks["tool.execute.after"]({ tool: "task", sessionID: "ses_parent", callID: "call_cur", args }, output)
      assert(output.metadata.agentVariants.alias === "explore-seek", "success: after-hook still annotates the output")
      rig.parts[1] = { ...rig.parts[1], state: { ...rig.parts[1].state, status: "completed", title: output.title, metadata: output.metadata, output: output.output, time: { start: 1, end: 3 } } }
      await hooks.event?.({ event: { type: "message.part.updated", properties: { sessionID: "ses_parent", part: structuredClone(rig.parts[1]), time: 3 } } })
      const repaired = await settlesWithin(() => rig.patches.length > 0, 5000)
      assert(repaired, "success: after-hook repair lands")
      // A second repair would start with a history read after a 0ms tick.
      const readsBefore = rig.counter.reads
      const extraWork = await settlesWithin(() => rig.counter.reads > readsBefore || rig.patches.length > 1, 400)
      assert(!extraWork, `success: the completion event after the after-hook does not repair again (${rig.patches.length} writes, ${rig.counter.reads - readsBefore} extra reads)`)
    }
  } finally {
    restoreHome()
    rmSync(tmpHome, { recursive: true, force: true })
  }
}

await testFailedCallFinalization()
await testCandidateAttribution()

// ---------------------------------------------------------------------------
// Layered sidecar: the file is read wherever OpenCode reads its own config
// ---------------------------------------------------------------------------

function putLayerFile(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data, null, 2))
}

function testLayeredSidecarConfig() {
  const dir = mkdtempSync(join(tmpdir(), "av-layers-"))
  try {
    const env = { XDG_CONFIG_HOME: join(dir, "xdg"), OPENCODE_TEST_HOME: join(dir, "home") }
    const repo = join(dir, "repo")
    const web = join(dir, "repo", "packages", "web")
    const ctx = { directory: web, worktree: repo, env }
    const globalFile = join(dir, "xdg", "opencode", SIDECAR_NAME)
    const rootFile = join(dir, "repo", SIDECAR_NAME)
    const webDot = join(web, ".opencode", SIDECAR_NAME)
    putLayerFile(globalFile, {
      agents: {
        explore: {
          parent: { prompt_append: "global guidance" },
          variants: { light: { model: "prov/g-light", options: { a: 1, b: 2 } }, heavy: { model: "prov/heavy" } },
        },
      },
      profiles: {
        night: { match: { model: "prov/g-light", variant: ["low", "high"] } },
        off: { match: { model: "prov/g-light" }, disable: true },
      },
      models: { fast: { model: "prov/flash" }, slow: { model: "prov/slow", disable: true } },
      taskValidation: { typoDistance: 5, suggestLimit: 20 },
    })
    putLayerFile(rootFile, { agents: { explore: { variants: { light: { temperature: 0.2 } } } } })
    putLayerFile(webDot, '{\n  // project overrides\n  "agents": { "explore": { "variants": { "light": { "model": "prov/web-light", "options": { "b": 9 } } } } }\n}\n')

    const source = loadSidecarSource(ctx, "v1")
    assert(source.diagnostics.length === 0, `no diagnostics: ${JSON.stringify(source.diagnostics)}`)
    assert(source.loaded.map((layer) => layer.path).join("|") === [globalFile, rootFile, webDot].join("|"), `layer order (global, root files, .opencode closer-wins): ${source.loaded.map((layer) => layer.path)}`)
    const light = source.config.agents.explore.variants.light
    assert(light.model === "prov/web-light", "the closer file wins for a field it sets")
    assert(light.temperature === 0.2, "a field only a lower layer sets is inherited")
    assert(JSON.stringify(light.options) === JSON.stringify({ b: 9 }), `options are replaced whole: ${JSON.stringify(light.options)}`)
    assert(source.config.agents.explore.parent.prompt_append === "global guidance", "parent fields inherit from the global file")
    assert(source.config.agents.explore.variants.heavy.model === "prov/heavy", "entries a layer does not mention stay")
    assert(source.config.taskValidation.typoDistance === 5 && source.config.taskValidation.suggestLimit === 20, "a settings block the project does not set comes from the global file")
    assert(defaultSidecarTarget(source).path === webDot, "the project's closest file is the default save target")

    // A switched-off profile never activates; a switched-off preset stops resolving.
    const primary = { providerID: "prov", modelID: "g-light", variant: "low" }
    assert(resolveActiveProfile(source.config, primary)?.name === "night", "an enabled profile still matches")
    assert(resolveActiveProfile(source.config, { ...primary, variant: "max" }) === undefined, "the match list is replaced, not extended, and a disabled profile never matches")
    const pinned = emptyConfig()
    pinned.routing.activeProfile = "off"
    pinned.profiles.off = { match: { model: "prov/g-light" }, disable: true }
    assert(pinnedProfile(pinned) === undefined && resolveActiveProfile(pinned, primary) === undefined, "a pin to a disabled profile activates nothing")
    assert(resolveModel("fast", source.config) === "prov/flash", "an enabled preset resolves")
    assert(resolveModel("slow", source.config) === "slow", "a disabled preset resolves to its own name")
    assert(applyModelPresetPatch({ model: "slow" }, source.config).model === "slow", "a disabled preset spreads no fields")
    const diagnostics = diagnoseConfig(source.config, { agents: ["explore"], providers: {}, pluginEntries: ["@mirrowel/opencode-agent-variants"] })
    assert(diagnostics.some((item) => /Profile "off" is disabled/.test(item.message)), "diagnostics name the disabled profile")
    assert(diagnostics.some((item) => /Model preset "slow" is disabled/.test(item.message)), "diagnostics name the disabled preset")

    // A whole settings block: the project sets one value, the other falls back to the default, not to the global value.
    putLayerFile(webDot, { taskValidation: { typoDistance: 1 } })
    assert(JSON.stringify(loadSidecarLayers(ctx, "v1").taskValidation) === JSON.stringify({ typoDistance: 1, suggestLimit: 10 }), "touching a settings block makes the file own the whole block")

    // A bad layer is left out with a diagnostic naming it; the rest still loads.
    putLayerFile(rootFile, "{ not json")
    const withBad = loadSidecarSource(ctx, "v1")
    assert(withBad.loaded.length === 2, "a broken file is skipped")
    assert(withBad.diagnostics.some((item) => item.level === "error" && item.message.includes(rootFile)), `the diagnostic names the broken file: ${JSON.stringify(withBad.diagnostics)}`)
    putLayerFile(rootFile, { agents: { explore: { parent: { temperature: "hot" } } } })
    const withInvalid = loadSidecarSource(ctx, "v1")
    assert(withInvalid.loaded.length === 2 && withInvalid.diagnostics.some((item) => item.message.includes("invalid")), "a file that fails validation is skipped with a diagnostic")

    // v2 host: OPENCODE_CONFIG_DIR is the global folder and there is no home layer.
    const v2 = loadSidecarSource({ ...ctx, env: { ...env, OPENCODE_CONFIG_DIR: join(dir, "cfg") } }, "v2")
    assert(v2.layers[0].path === join(dir, "cfg", SIDECAR_NAME) && !v2.layers.some((layer) => layer.kind === "home"), "v2: OPENCODE_CONFIG_DIR replaces the global folder, no ~/.opencode layer")

    // The wizard's default level follows the same rule and the host's lookup.
    const api = { state: { path: { directory: web, worktree: repo } } }
    assert(wizardHostOf(api) === "v1" && wizardHostOf({ ...api, hostVersion: 2 }) === "v2", "the wizard reads the host version")
    assert(newWizardLayers(api, loadSidecarLayers(ctx, "v1")).target.path === webDot, "the wizard saves into the project's own file")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function testLayeredSidecarSave() {
  const dir = mkdtempSync(join(tmpdir(), "av-layers-save-"))
  try {
    const env = { XDG_CONFIG_HOME: join(dir, "xdg"), OPENCODE_TEST_HOME: join(dir, "home") }
    const repo = join(dir, "repo")
    const ctx = { directory: repo, worktree: repo, env }
    const globalFile = join(dir, "xdg", "opencode", SIDECAR_NAME)
    const projectFile = join(repo, ".opencode", SIDECAR_NAME)
    putLayerFile(globalFile, {
      taskValidation: { typoDistance: 5, suggestLimit: 20 },
      agents: {
        explore: {
          parent: { prompt_append: "global guidance", options: { effort: "high", thinking: true } },
          variants: {
            light: { model: "prov/g-light" },
            heavy: { model: "prov/heavy" },
          },
        },
      },
    })
    const reload = () => {
      const source = loadSidecarSource(ctx, "v1")
      return { source, target: source.layers.find((layer) => layer.path === projectFile) }
    }
    const save = (target, edit) => {
      const { source } = reload()
      const edited = source.config
      edit(edited)
      return { report: saveSidecarEdits({ source, target, baseline: reload().source.config, edited }), edited }
    }
    const readProject = () => JSON.parse(readFileSync(projectFile, "utf8").replace(/^\s*\/\/.*$/gm, ""))

    // 1) One field changed: the project file is created with exactly that field.
    {
      const { source } = reload()
      const { report } = save(source.layers.find((layer) => layer.path === projectFile), (config) => {
        config.agents.explore.variants.light.model = "prov/web-light"
      })
      assert(report.changed && report.created && report.skipped.length === 0, `created: ${JSON.stringify(report)}`)
      assert(JSON.stringify(readProject()) === JSON.stringify({ agents: { explore: { variants: { light: { model: "prov/web-light" } } } } }), `only the changed field is written: ${JSON.stringify(readProject())}`)
      const after = loadSidecarLayers(ctx, "v1")
      assert(after.agents.explore.variants.light.model === "prov/web-light" && after.agents.explore.variants.heavy.model === "prov/heavy", "the project override applies and everything else is inherited")
    }

    // 2) Touching a whole-key block writes the whole block as it is on screen.
    {
      const { report } = save(reload().target, (config) => {
        config.taskValidation.typoDistance = 1
      })
      assert(report.changed, "settings change saved")
      assert(JSON.stringify(readProject().taskValidation) === JSON.stringify({ typoDistance: 1, suggestLimit: 20 }), `the whole block lands with its on-screen values: ${JSON.stringify(readProject().taskValidation)}`)
      assert(loadSidecarLayers(ctx, "v1").taskValidation.suggestLimit === 20, "the global value survives because the block was written whole")
    }
    {
      const { report } = save(reload().target, (config) => {
        config.agents.explore.parent.options = { ...config.agents.explore.parent.options, effort: "max" }
      })
      const written = readProject().agents.explore.parent.options
      assert(report.changed && JSON.stringify(written) === JSON.stringify({ effort: "max", thinking: true }), `options are written whole: ${JSON.stringify(written)}`)
    }

    // 3) Deleting an entry a lower layer defines switches it off instead.
    {
      const { report } = save(reload().target, (config) => {
        delete config.agents.explore.variants.heavy
      })
      assert(report.skipped.length === 0, `a variant deletion is never skipped: ${JSON.stringify(report)}`)
      assert(readProject().agents.explore.variants.heavy?.disable === true, `the inherited variant is switched off in the project: ${JSON.stringify(readProject())}`)
      assert(loadSidecarLayers(ctx, "v1").agents.explore.variants.heavy.disable === true, "the merged config shows it switched off")
    }

    // 4) An entry only the project defines is really deleted.
    {
      save(reload().target, (config) => {
        config.agents.explore.variants.review = { model: "prov/review" }
      })
      assert(readProject().agents.explore.variants.review?.model === "prov/review", "the project's own variant is written")
      save(reload().target, (config) => {
        delete config.agents.explore.variants.review
      })
      assert(readProject().agents.explore.variants.review === undefined, "the project's own variant is deleted for real")
    }

    // 5) Removing an inherited plain field cannot be written; it is reported, not silently dropped.
    {
      const { report } = save(reload().target, (config) => {
        delete config.agents.explore.parent.prompt_append
      })
      assert(report.skipped.length === 1 && report.skipped[0].path.join(".") === "agents.explore.parent.prompt_append", `reported as not written: ${JSON.stringify(report.skipped)}`)
      assert(readProject().agents.explore.parent?.prompt_append === undefined, "nothing was written for it")
    }

    // 6) The project file keeps its comments and gets a rolling .bak; the global file uses the journal.
    {
      putLayerFile(projectFile, '{\n  // keep me\n  "agents": { "explore": { "variants": { "light": { "model": "prov/old" } } } }\n}\n')
      const { report } = save(reload().target, (config) => {
        config.agents.explore.variants.light.model = "prov/new"
      })
      assert(report.changed, "project save over an existing file")
      const text = readFileSync(projectFile, "utf8")
      assert(text.includes("// keep me") && text.includes('"prov/new"'), `comments survive the save: ${text}`)
      assert(existsSync(`${projectFile}.bak`) && readFileSync(`${projectFile}.bak`, "utf8").includes('"prov/old"'), "a rolling .bak holds the previous project file")

      const { source } = reload()
      const edited = structuredClone(source.config)
      edited.debug = true
      const globalReport = saveSidecarEdits({ source, target: source.layers[0], baseline: source.config, edited })
      assert(globalReport.changed && JSON.parse(readFileSync(globalFile, "utf8")).debug === true, "the global target receives its change")
      assert(JSON.parse(readFileSync(globalFile, "utf8")).agents.explore.variants.light.model === "prov/g-light", "the global file keeps its own values, not the project's")
    }

    // 7) One value goes to the file that defines its parent.
    {
      const { source } = reload()
      const error = writeSidecarValue(source, ["agents", "explore"], ["agents", "explore", "disable_base"], true)
      assert(error === undefined, `writeSidecarValue: ${error}`)
      assert(readProject().agents.explore.disable_base === true, "the value lands in the project file, which defines explore")
      assert(JSON.parse(readFileSync(globalFile, "utf8")).agents.explore.disable_base === undefined, "the global file is untouched")
    }

    // 8) Nothing changed: nothing written.
    {
      const { source, target } = reload()
      const report = saveSidecarEdits({ source, target, baseline: source.config, edited: source.config })
      assert(!report.changed && !report.created, "an unchanged config writes nothing")
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function testLayeredAgentFlags() {
  const dir = mkdtempSync(join(tmpdir(), "av-flags-"))
  try {
    const env = { XDG_CONFIG_HOME: join(dir, "xdg"), OPENCODE_TEST_HOME: join(dir, "home") }
    const repo = join(dir, "repo")
    const web = join(dir, "repo", "packages", "web")
    const ctx = { directory: web, worktree: repo, env }
    const globalJsonc = join(dir, "xdg", "opencode", "opencode.jsonc")
    const globalJson = join(dir, "xdg", "opencode", "opencode.json")
    const projectFile = join(web, ".opencode", "opencode.jsonc")
    putLayerFile(globalJsonc, { $schema: "https://opencode.ai/config.json" })
    putLayerFile(globalJson, { agent: { scout: { hidden: true } } })
    putLayerFile(projectFile, '{\n  // project agents\n  "agent": { "general": { "hidden": true }, "explore": { "description": "project explore" }, "scout": { "description": "project scout" } }\n}\n')

    const readProject = () => JSON.parse(readFileSync(projectFile, "utf8").replace(/^\s*\/\/.*$/gm, ""))
    // Read across every layer: a flag in the second global file, a flag set only by the project.
    assert(readAgentFlags("scout", ctx).hidden === true, "a flag in opencode.json counts even when opencode.jsonc exists")
    assert(readAgentFlags("general", ctx).hidden === true && readAgentFlags("general", ctx).disable === undefined, "a project-level hide is visible")
    assert(JSON.stringify(readAgentFlags("plan", ctx)) === JSON.stringify({ hidden: undefined, disable: undefined }), "an agent nobody flags has no flags")

    // Write into the layer that defines the agent.
    assert(flagWriteTarget("explore", ctx) === projectFile && flagWriteTarget("plan", ctx) === globalJsonc, "the defining layer, else the first global file")
    assert(writeAgentFlags("explore", { hidden: true }, ctx) === undefined, "hide a project-defined agent")
    const project = readProject()
    assert(project.agent.explore.hidden === true && project.agent.general.hidden === true, `written into the project file: ${JSON.stringify(project)}`)
    assert(readFileSync(projectFile, "utf8").includes("// project agents"), "the project file keeps its comment")

    // Unsetting: nothing lower sets the flag, so the key goes away here.
    assert(writeAgentFlags("general", { hidden: false }, ctx) === undefined, "unhide")
    assert(readProject().agent.general?.hidden === undefined, "the key is deleted when no lower layer sets it")

    // Unsetting while a lower layer sets it: the project, which defines the
    // agent, gets an explicit false so the global true cannot resurface.
    assert(writeAgentFlags("scout", { hidden: false }, { ...ctx, directory: web }) === undefined, "unhide scout")
    const layered = readProject()
    assert(layered.agent.scout.hidden === false, `an explicit false shadows the global true: ${JSON.stringify(layered)}`)
    assert(readAgentFlags("scout", ctx).hidden === false, "the effective flag is now false")
    assert(JSON.parse(readFileSync(globalJson, "utf8")).agent.scout.hidden === true, "the global file is untouched")

    // Unsetting an agent only the global file defines edits the global file itself.
    putLayerFile(globalJson, { agent: { scout: { hidden: true }, plan: { hidden: true } } })
    assert(writeAgentFlags("plan", { hidden: false }, ctx) === undefined, "unhide plan")
    const globalAfter = JSON.parse(readFileSync(globalJson, "utf8"))
    assert(globalAfter.agent.plan === undefined && globalAfter.agent.scout.hidden === true, `the key is removed where it was set, and an entry left empty goes away: ${JSON.stringify(globalAfter)}`)
    assert(readAgentFlags("plan", ctx).hidden === undefined, "plan is not hidden anymore")

    // v2 spelling.
    putLayerFile(join(web, ".opencode", "opencode.json"), { agents: { general: { hidden: true, disabled: true } } })
    assert(JSON.stringify(readAgentFlags("general", ctx, "v2")) === JSON.stringify({ hidden: true, disable: true }), "v2 reads agents.<id>.hidden / disabled")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function testLayeredSidecarHooks() {
  const { createHooks } = __testInternals
  const dir = mkdtempSync(join(tmpdir(), "av-layers-hooks-"))
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, OPENCODE_TEST_HOME: process.env.OPENCODE_TEST_HOME }
  try {
    process.env.XDG_CONFIG_HOME = join(dir, "xdg")
    process.env.OPENCODE_TEST_HOME = join(dir, "home")
    const repo = join(dir, "repo")
    const projectFile = join(repo, ".opencode", SIDECAR_NAME)
    putLayerFile(join(dir, "xdg", "opencode", SIDECAR_NAME), {
      agents: { explore: { parent: {}, variants: { light: { model: "opencode/g-light", variant: "xhigh" } } } },
    })
    putLayerFile(projectFile, { agents: { explore: { variants: { light: { model: "prov/project-light", variant: "low" } } } } })
    const sessions = new Map([
      ["ses_parent", { id: "ses_parent", model: { providerID: "closedrouter", modelID: "glm-5.3" } }],
      ["ses_child", { id: "ses_child", parentID: "ses_parent" }],
    ])
    const fakeClient = {
      tui: { showToast: async () => true },
      session: {
        get: async ({ path }) => ({ data: sessions.get(path.id) }),
        messages: async () => ({ data: [{ parts: [] }] }),
      },
    }
    const input = { client: fakeClient, directory: repo, worktree: repo }
    const hooks = await createHooks(input, loadSidecarLayers({ directory: repo, worktree: repo }, "v1"))
    await hooks.config({ agent: { explore: {} } })

    const run = async (callID) => {
      await hooks["tool.execute.before"]({ tool: "task", sessionID: "ses_parent", callID }, { args: { subagent_type: "explore-light", prompt: "x", description: "d", sessionID: "ses_child" } })
      const out = { message: { model: { providerID: "closedrouter", modelID: "glm-5.3" } }, parts: [] }
      await hooks["chat.message"]({ sessionID: "ses_child", agent: "explore" }, out)
      await hooks["tool.execute.after"]({ tool: "task", sessionID: "ses_parent", callID }, { title: "t", output: "ok" })
      return out.message.model
    }
    const first = await run("call_project")
    assert(first.providerID === "prov" && first.modelID === "project-light" && first.variant === "low", `the project layer's model is applied: ${JSON.stringify(first)}`)

    // Hot reload: a later edit to the project file applies on the next call without a restart.
    putLayerFile(projectFile, { agents: { explore: { variants: { light: { model: "prov/project-light-2", variant: "low" } } } } })
    const second = await run("call_project_2")
    assert(second.modelID === "project-light-2", `a project file edit applies live: ${JSON.stringify(second)}`)

    // v2 server: the setup reads the project layer for its location.
    const editor = stubV2Editor({
      explore: { id: "explore", name: "explore", request: { settings: {}, headers: {}, body: {} }, mode: "subagent", hidden: false, permissions: [] },
    })
    const context = {
      location: { directory: repo },
      agent: {
        transform: async (fn) => {
          await fn(editor)
          return { dispose() {} }
        },
        reload: () => undefined,
      },
      tool: { hook: async () => ({ dispose() {} }) },
      session: { hook: async () => ({ dispose() {} }), get: async () => undefined },
    }
    const dispose = await createV2ServerSetup()(context)
    assert(editor.map.get("explore-light")?.model?.id === "project-light-2", `v2 registers the variant with the project layer's model: ${JSON.stringify(editor.map.get("explore-light")?.model)}`)
    dispose()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

testLayeredSidecarConfig()
testLayeredSidecarSave()
testLayeredAgentFlags()
await testLayeredSidecarHooks()
console.log("regression tests passed")
process.exit(0)
