import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

const pluginURL = new URL("./index.mjs", import.meta.url).href

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-discovery-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const log = path.join(root, "calls.log")
  const mock = path.join(root, "mock.cjs")
  const launcher = path.join(root, process.platform === "win32" ? "agy.cmd" : "agy")
  fs.writeFileSync(mock, String.raw`
const fs = require("node:fs")
const readline = require("node:readline")
const args = process.argv.slice(2)
const name = args.includes("--version") ? "version" : args.includes("acp") ? "acp" : "models"
fs.appendFileSync(process.env.FAKE_AGY_LOG, name + "\n")
if (name === "version") console.log("1.5.20")
if (name === "models") {
  if (process.env.FAKE_AGY_OLD_CLI && args.some(arg => arg.startsWith("--gemini_dir="))) {
    console.error("unknown option --gemini_dir")
    process.exit(1)
  }
  if (process.env.FAKE_AGY_FAIL) process.exit(1)
  setTimeout(() => console.log("gemini-test-low Gemini Test (Low)\ngemini-test-high Gemini Test (High)"), 300)
}
if (name === "acp") {
  if (process.env.FAKE_AGY_ACP_FAIL) process.exit(1)
  const catalogFailures = process.env.FAKE_AGY_CATALOG_FAILURES
  const testChat = args.includes("--agent") && catalogFailures !== undefined
  const rejected = testChat && fs.readFileSync(process.env.FAKE_AGY_LOG, "utf8")
    .split("\n").filter(call => call === "set_model:unknown").length < Number(catalogFailures)
  readline.createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line)
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }))
    let result = {}
    if (method === "initialize") result = { agentInfo: { version: "1.5.20" } }
    if (method === "session/new") result = {
      sessionId: "test", models: { availableModels: [{ modelId: "gemini-test-high", name: "Gemini Test (High)" }, { modelId: "claude-test", name: "Claude Test" }] },
    }
    if (testChat && method === "session/new" && !process.env.FAKE_AGY_ADVERTISE_MODELS && (rejected || catalogFailures === "0")) {
      result = { sessionId: "test", modes: { currentModeId: "agent" } }
    }
    if (testChat && method === "session/set_model") {
      fs.appendFileSync(process.env.FAKE_AGY_LOG, (rejected ? "set_model:unknown" : "set_model:ok") + "\n")
      if (rejected) {
        send({ id, error: { code: -32602, message: "Unknown model ID" } })
        return
      }
    }
    if (method === "session/prompt") {
      const dir = args.find(arg => arg.startsWith("--gemini_dir="))
      fs.appendFileSync(process.env.FAKE_AGY_LOG, "prompt:" + dir + "\n")
      send({ method: "session/update", params: { sessionId: "test", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "routed" },
      } } })
      result = { stopReason: "end_turn" }
    }
    if (id !== undefined) send({ id, result })
  })
}
`)
  fs.writeFileSync(launcher, process.platform === "win32"
    ? `@echo off\r\n"${process.execPath}" "${mock}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${mock}" "$@"\n`, { mode: 0o700 })
  const accounts = path.join(root, "accounts")
  function addAccount(name) {
    const profile = path.join(accounts, name, "antigravity-cli")
    fs.mkdirSync(profile, { recursive: true })
    fs.writeFileSync(path.join(profile, "antigravity-oauth-token"), "synthetic-token")
  }
  addAccount("work")
  const env = {
    ...process.env, AGY_PATH: launcher, AGY_BRIDGE_ACCOUNTS_DIR: accounts,
    AGY_BRIDGE_WSL_DISTRO: "", AGY_BRIDGE_STATE_FILE: path.join(root, "sessions.json"), FAKE_AGY_LOG: log,
  }
  function host({ refresh = false, fail = false, acpFail = false, oldCli = false, window, stateFile, requestModel,
    clockOffset = 0, catalogFailures, advertiseModels = false } = {}) {
    const code = `import { AntigravityBridgePlugin } from ${JSON.stringify(pluginURL)};
      const now = Date.now;
      Date.now = () => now() + ${clockOffset};
      const plugin = await AntigravityBridgePlugin();
      const models = await plugin.provider.models(undefined, { refresh: ${refresh} });
      const requestModel = ${JSON.stringify(requestModel)};
      let result = models;
      if (requestModel) {
        const { fetch } = await plugin.auth.loader();
        const response = await fetch("agy://local/messages", {
          method: "POST", signal: AbortSignal.timeout(20_000),
          body: JSON.stringify({ model: requestModel, stream: false, messages: [{ role: "user", content: "route test" }] }),
        });
        result = { status: response.status, body: await response.json() };
      }
      console.log(JSON.stringify(result)); process.exit(0);`
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
        env: { ...env, AGY_BRIDGE_CONTEXT_WINDOW: window ?? "", FAKE_AGY_FAIL: fail ? "1" : "",
          FAKE_AGY_ACP_FAIL: acpFail ? "1" : "", FAKE_AGY_OLD_CLI: oldCli ? "1" : "",
          AGY_BRIDGE_STATE_FILE: stateFile ?? env.AGY_BRIDGE_STATE_FILE,
          FAKE_AGY_CATALOG_FAILURES: catalogFailures?.toString(), FAKE_AGY_ADVERTISE_MODELS: advertiseModels ? "1" : "" },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = "", stderr = ""
      child.stdout.on("data", chunk => { stdout += chunk })
      child.stderr.on("data", chunk => { stderr += chunk })
      child.on("error", reject)
      child.on("close", code => {
        if (code !== 0) return reject(new Error(stderr || `Host exited with ${code}`))
        try { resolve(JSON.parse(stdout)) } catch (error) { reject(error) }
      })
    })
  }
  const calls = () => fs.readFileSync(log, "utf8").trim().split("\n")
  return { root, log, launcher, accounts, addAccount, host, calls }
}

test("model catalog is shared by concurrent and replacement plugin hosts", async t => {
  const { root, log, launcher, accounts, addAccount, host, calls } = fixture(t)
  const [first, concurrent] = await Promise.all([host(), host()])
  assert.deepEqual(concurrent, first)
  assert.deepEqual(Object.keys(first).sort(), ["work/claude-test", "work/gemini-test"])
  assert.deepEqual(first["work/gemini-test"].variants, { low: {}, high: {} })
  assert.equal(first["work/gemini-test"].api.id, "work/gemini-test")
  assert.deepEqual(calls(), ["models", "acp"])

  const replacement = await host({ window: "128000" })
  assert.equal(replacement["work/gemini-test"].limit.context, 128000)
  assert.deepEqual(calls(), ["models", "acp"])
  assert.deepEqual(await host({ clockOffset: 24 * 60 * 60_000 }), first)
  assert.deepEqual(calls(), ["models", "acp"])

  assert.deepEqual(await host({ refresh: true }), first)
  assert.deepEqual(calls(), ["models", "acp", "models", "acp"])
  const beforeFailure = calls().length
  assert.deepEqual(await host({ refresh: true, fail: true }), first)
  assert.deepEqual(calls().slice(beforeFailure), ["models"])
  const failedRefresh = calls().length
  assert.deepEqual(await host(), first)
  assert.equal(calls().length, failedRefresh)

  assert.deepEqual(await host({ refresh: true, acpFail: true }), first)
  assert.deepEqual(calls().slice(failedRefresh), ["models", "acp"])
  assert.deepEqual(await host(), first)
  assert.equal(calls().length, failedRefresh + 2)
  assert.deepEqual(await host({ stateFile: path.join(log, "sessions.json") }), first)

  const beforeAdd = calls().length
  addAccount("personal")
  assert.ok((await host())["personal/gemini-test"])
  assert.deepEqual(calls().slice(beforeAdd).sort(), ["acp", "acp", "models", "models"])
  fs.rmSync(path.join(accounts, "work"), { recursive: true })
  assert.ok(!("work/gemini-test" in await host()))

  const beforeCliChange = calls().length
  const { atime, mtimeMs } = fs.statSync(launcher)
  fs.utimesSync(launcher, atime, new Date(mtimeMs + 10_000))
  assert.ok((await host())["personal/gemini-test"])
  assert.deepEqual(calls().slice(beforeCliChange), ["models", "acp"])

  const beforeRequest = calls().length
  const routed = await host({ requestModel: "antigravity-bridge/personal/gemini-test" })
  assert.equal(routed.status, 200, JSON.stringify(routed.body))
  assert.ok(routed.body.content.some(part => part.text === "routed"))
  assert.deepEqual(calls().slice(beforeRequest), ["models", "acp", `prompt:--gemini_dir=${path.join(accounts, "personal")}`])

  const beforeOldCli = calls().length
  const legacy = await host({ oldCli: true, stateFile: path.join(root, "legacy", "sessions.json") })
  assert.deepEqual(Object.keys(legacy).sort(), ["claude-test", "gemini-test"])
  assert.deepEqual(calls().slice(beforeOldCli), ["models", "models", "acp"])
})

async function catalogChat(t, catalogFailures, advertiseModels = false) {
  const { accounts, host, calls } = fixture(t)
  await host()
  const beforeChat = calls().length
  const response = await host({ requestModel: "antigravity-bridge/work/gemini-test", catalogFailures, advertiseModels })
  return { ...response, calls: calls().slice(beforeChat), prompt: `prompt:--gemini_dir=${path.join(accounts, "work")}` }
}

test("retries a missing catalog before sending the chat prompt once", async t => {
  const response = await catalogChat(t, 2)
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.ok(response.body.content.some(part => part.text === "routed"))
  assert.deepEqual(response.calls, ["models", "acp", "set_model:unknown", "acp", "set_model:unknown", "acp", "set_model:ok", response.prompt])
})

test("returns the model error after three failed starts and sends no prompt", async t => {
  const response = await catalogChat(t, 3)
  assert.equal(response.status, 400)
  assert.match(response.body.error.message, /Unknown model ID/)
  assert.deepEqual(response.calls, ["models", "acp", "set_model:unknown", "acp", "set_model:unknown", "acp", "set_model:unknown"])
})

test("accepts legacy mode-only sessions that can still select a model", async t => {
  const response = await catalogChat(t, 0)
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.deepEqual(response.calls, ["models", "acp", "set_model:ok", response.prompt])
})

test("returns a model rejection without restarting a session that advertised models", async t => {
  const response = await catalogChat(t, 3, true)
  assert.equal(response.status, 400)
  assert.match(response.body.error.message, /Unknown model ID/)
  assert.deepEqual(response.calls, ["models", "acp", "set_model:unknown"])
})
