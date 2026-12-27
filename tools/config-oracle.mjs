// Oracle: what does the INSTALLED opencode actually load and merge?
//
// The layer rules in src/config-layers.ts were read from OpenCode's source;
// this script checks them against the real binary. It builds a throwaway
// tree in the OS temp folder, starts `opencode serve` in it with an isolated
// config and home folder, reads GET /config for several folder layouts and
// prints which file won each key. The results recorded on 2026-12-27
// (opencode 1.19.6) are replayed by scripts/config-layers-tests.mjs.
//
// Never touches the user's real config: XDG_*, OPENCODE_TEST_HOME and the
// working directories all point into the throwaway tree.
//
//   node tools/config-oracle.mjs                     (uses `opencode` from PATH)
//   ORACLE_BINARY=C:/path/to/opencode.exe node tools/config-oracle.mjs
//
// Not shipped in the npm package and not run by CI: it needs the real binary.
import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const STAMP = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)
const ROOT = path.join(tmpdir(), `opencode-config-oracle-${STAMP}`)
const BIN = process.env.ORACLE_BINARY ?? "opencode"
const PASSWORD = "oraclepw"
const SCHEMA = "https://opencode.ai/config.json"

const p = (...parts) => path.join(ROOT, ...parts)
const writeJson = (file, data) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n")
}
const agent = (name, fields) => ({ [name]: fields })

mkdirSync(ROOT, { recursive: true })
console.log(`oracle root: ${ROOT}`)
console.log(`binary:      ${BIN} (${existsSync(BIN) ? "found" : "MISSING"})`)

// ---- tree ------------------------------------------------------------------
const xdg = p("xdg")
const home = p("home")
const cfgdir = p("cfgdir")
const repo = p("repo")
const web = p("repo", "packages", "web")
const plain = p("plain", "a", "b")
for (const dir of [xdg, p("home", ".opencode"), cfgdir, web, p("repo", ".opencode"), path.join(web, ".opencode"), plain]) mkdirSync(dir, { recursive: true })

writeJson(p("xdg", "opencode", "opencode.json"), {
  $schema: SCHEMA,
  agent: { ...agent("t5", { description: "global" }), ...agent("t7", { description: "global" }) },
  instructions: ["g.md"],
})
writeJson(p("home", ".opencode", "opencode.json"), {
  agent: { ...agent("t6", { description: "home-dot" }), ...agent("t7", { description: "home-dot" }) },
})
writeJson(p("cfgdir", "opencode.json"), {
  agent: { ...agent("t8", { description: "cfgdir" }), ...agent("t9", { description: "cfgdir" }) },
})
writeJson(p("repo", "opencode.json"), {
  $schema: SCHEMA,
  agent: {
    ...agent("t1", { description: "root-file" }),
    ...agent("t3", { description: "root-file" }),
    ...agent("t5", { description: "root-file" }),
    ...agent("t10", { description: "root" }),
    ...agent("t11", { options: { a: 1, b: 2 } }),
  },
  instructions: ["r.md"],
  disabled_providers: ["p-root"],
})
writeJson(p("repo", ".opencode", "opencode.json"), {
  agent: { ...agent("t2", { description: "root-dot" }), ...agent("t3", { description: "root-dot" }), ...agent("t6", { description: "root-dot" }) },
})
writeJson(path.join(web, "opencode.json"), {
  agent: {
    ...agent("t1", { description: "web-file" }),
    ...agent("t4", { description: "web-file" }),
    ...agent("t10", { model: "prov/model" }),
    ...agent("t11", { options: { b: 3 } }),
  },
  instructions: ["w.md"],
  disabled_providers: ["p-web"],
})
writeJson(path.join(web, ".opencode", "opencode.json"), {
  agent: { ...agent("t2", { description: "web-dot" }), ...agent("t4", { description: "web-dot" }), ...agent("t8", { description: "web-dot" }) },
})
writeJson(p("plain", "opencode.json"), { agent: agent("t12", { description: "plain-root" }) })
writeJson(p("plain", "a", "b", "opencode.json"), { agent: agent("t12", { description: "plain-b" }) })
try {
  execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore", timeout: 20000 })
  console.log("git repo initialised")
} catch (error) {
  console.log(`git init failed (non-fatal): ${error.message}`)
}

// ---- one scenario ----------------------------------------------------------
const baseEnv = {}
for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "COMSPEC", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramData", "HOMEDRIVE", "HOMEPATH", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"]) {
  if (process.env[key] !== undefined) baseEnv[key] = process.env[key]
}

async function scenario(name, cwd, extraEnv = {}) {
  const env = {
    ...baseEnv,
    XDG_CONFIG_HOME: xdg,
    XDG_DATA_HOME: p("xdg-data"),
    XDG_STATE_HOME: p("xdg-state"),
    XDG_CACHE_HOME: p("xdg-cache"),
    OPENCODE_TEST_HOME: home,
    OPENCODE_PASSWORD: PASSWORD,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    ...extraEnv,
  }
  const started = Date.now()
  const child = spawn(BIN, ["serve", "--port", "0", "--hostname", "127.0.0.1"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  let url
  child.stdout.on("data", (chunk) => {
    output += chunk
    if (!url) url = /https?:\/\/[^\s"']+/i.exec(output)?.[0]
  })
  child.stderr.on("data", (chunk) => {
    output += chunk
    if (!url) url = /https?:\/\/[^\s"']+/i.exec(output)?.[0]
  })
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)))
  const deadline = Date.now() + 60000
  let config
  let lastError
  while (Date.now() < deadline && !config) {
    if (child.exitCode !== null) break
    if (url) {
      try {
        const response = await fetch(`${url}/config`, {
          headers: { Authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}` },
          signal: AbortSignal.timeout(4000),
        })
        if (response.ok) config = await response.json()
        else lastError = `HTTP ${response.status}`
      } catch (error) {
        lastError = error.message
      }
    }
    if (!config) await new Promise((resolve) => setTimeout(resolve, 400))
  }
  try {
    execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 15000 })
  } catch {}
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))])
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const auth = { Authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}` }
  const get = async (route) => {
    let last
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const response = await fetch(`${url}${route}`, { headers: auth, signal: AbortSignal.timeout(5000) })
        return response.ok ? await response.json() : { __status: response.status }
      } catch (error) {
        last = { __error: error.message }
        await new Promise((resolve) => setTimeout(resolve, 600))
      }
    }
    return last
  }
  const pathInfo = config ? await get("/path") : undefined
  try {
    execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 15000 })
  } catch {}
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))])
  if (!config) {
    console.log(`\n=== ${name}: FAILED in ${seconds}s (${lastError ?? "no url"})`)
    console.log(output.split("\n").slice(-25).join("\n"))
    return undefined
  }
  console.log(`\n=== ${name} (cwd ${path.relative(ROOT, cwd)}, ${seconds}s)`)
  const strip = (value) => JSON.stringify(value ?? null).split(ROOT.split(path.sep).join(path.sep)).join("<root>").split(ROOT).join("<root>")
  const pick = pathInfo && typeof pathInfo === "object" && !pathInfo.__error && !pathInfo.__status ? { directory: pathInfo.directory, worktree: pathInfo.worktree } : pathInfo
  console.log(`  /path: ${strip(pick)}`)
  return config
}

const describe = (config, key) => {
  const entry = config?.agent?.[key]
  if (!entry) return "(absent)"
  return entry.description ?? entry.model ?? JSON.stringify(entry)
}

function report(config, keys) {
  const rows = {}
  for (const key of keys) rows[key] = describe(config, key)
  if (config?.agent?.t10) rows.t10 = `description=${config.agent.t10.description} model=${config.agent.t10.model}`
  if (config?.agent?.t11) rows.t11_options = JSON.stringify(config.agent.t11.options)
  rows.instructions = JSON.stringify(config?.instructions ?? null)
  rows.disabled_providers = JSON.stringify(config?.disabled_providers ?? null)
  console.log(JSON.stringify(rows, null, 2))
  return rows
}

const results = {}
const run1 = await scenario("run 1: git repo, opened in packages/web", web)
if (run1) {
  results.run1 = report(run1, ["t1", "t2", "t3", "t4", "t5", "t6", "t7"])
  results.run1_raw_agent_keys = Object.keys(run1.agent ?? {}).sort()
}
const run2 = await scenario("run 2: same + OPENCODE_CONFIG_DIR", web, { OPENCODE_CONFIG_DIR: cfgdir })
if (run2) results.run2 = report(run2, ["t8", "t9", "t2"])
const run3 = await scenario("run 3: non-git folder, opened in plain/a/b", plain)
if (run3) results.run3 = report(run3, ["t12"])
const run4 = await scenario("run 4: control, git repo opened at its root", repo)
if (run4) results.run4 = report(run4, ["t1", "t2", "t4"])

writeJson(p("results.json"), results)
console.log(`\nresults written: ${p("results.json")}`)
process.exit(0)
