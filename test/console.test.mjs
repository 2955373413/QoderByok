import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { createConsole } from "../proxy/console.mjs"
import { createLogBus } from "../proxy/logbus.mjs"
import { enableQoderProxy, parseJsonc } from "../proxy/qoder.mjs"

const tmp = mkdtempSync(join(tmpdir(), "qoderbyok-console-"))
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }))

const config = {
  upstream: "https://tokenrhythm.studio/v1",
  apiKey: "sk_real_key_abcdefghijklmnop",
  host: "127.0.0.1",
  port: 0,
  defaultModel: "deepseek-v4.1-flash-1214",
  models: { "deepseek-chat": "glm-5.1" },
  mitm: { enabled: false, port: 443, hosts: ["api.deepseek.com"] },
  dataDir: tmp,
  configFile: null,
  console: true,
}

const logBus = createLogBus()
const stats = { mitm: { "api.deepseek.com": 3 }, tunnel: { "gateway.qoder.cn": 2 } }
const consoleHandler = createConsole({ config, version: "9.9.9", logBus, stats })

const servers = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve))
})

async function startConsole() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host}`)
    consoleHandler.handle(req, res, url).catch(() => res.end())
  })
  servers.push(server)
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve(server.address().port))
  })
  return server.address().port
}

function base(port) {
  return `http://127.0.0.1:${port}`
}

test("GET / 返回控制台页面，静态资源可访问", async () => {
  const port = await startConsole()
  const page = await fetch(`${base(port)}/`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get("content-type"), /text\/html/)
  assert.match(await page.text(), /QoderByok 控制台/)
  const csp = page.headers.get("content-security-policy") || ""
  assert.match(csp, /connect-src 'self' http:\/\/127\.0\.0\.1:\d+/)

  const js = await fetch(`${base(port)}/__qoderbyok/app.js`)
  assert.equal(js.status, 200)
  assert.match(js.headers.get("content-type"), /javascript/)
  const css = await fetch(`${base(port)}/__qoderbyok/style.css`)
  assert.equal(css.status, 200)
  assert.match(css.headers.get("content-type"), /css/)
})

test("GET /api/state：状态包含上游、掩码 Key、域名统计与信任命令", async () => {
  const port = await startConsole()
  const res = await fetch(`${base(port)}/__qoderbyok/api/state`)
  assert.equal(res.status, 200)
  const state = await res.json()
  assert.equal(state.ok, true)
  assert.equal(state.version, "9.9.9")
  assert.equal(state.upstream, "https://tokenrhythm.studio/v1")
  assert.equal(state.apiKey.set, true)
  assert.equal(state.apiKey.masked, "sk_…mnop")
  assert.equal(state.defaultModel, "deepseek-v4.1-flash-1214")
  assert.deepEqual(state.models, { "deepseek-chat": "glm-5.1" })
  assert.deepEqual(state.mitm.hosts, ["api.deepseek.com"])
  assert.deepEqual(state.stats.mitm, { "api.deepseek.com": 3 })
  assert.deepEqual(state.stats.tunnel, { "gateway.qoder.cn": 2 })
  assert.equal(state.consoleUrl, `http://127.0.0.1:${config.port}/`)
  assert.equal(state.caTrusted, false)
  assert.match(state.trustCommand, /^certutil -user -addstore Root/)
  assert.ok(state.catalog.length > 0)
})

test("GET /api/logs：按序号增量返回日志，可清空", async () => {
  const port = await startConsole()
  logBus.push("第一条")
  logBus.push("第二条")
  const first = await (await fetch(`${base(port)}/__qoderbyok/api/logs?since=0`)).json()
  assert.equal(first.entries.length, 2)
  assert.equal(first.lastSeq, 2)
  assert.equal(first.entries[0].message, "第一条")

  logBus.push("第三条")
  const second = await (await fetch(`${base(port)}/__qoderbyok/api/logs?since=2`)).json()
  assert.deepEqual(second.entries.map((e) => e.message), ["第三条"])

  await fetch(`${base(port)}/__qoderbyok/api/logs/clear`, { method: "POST" })
  const cleared = await (await fetch(`${base(port)}/__qoderbyok/api/logs`)).json()
  assert.equal(cleared.entries.length, 0)
})

test("POST /api/config：非法上游或域名返回 400 并带错误列表；合法配置写入文件", async () => {
  const port = await startConsole()

  const badUpstream = await fetch(`${base(port)}/__qoderbyok/api/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ upstream: "ftp://bad.example.com" }),
  })
  assert.equal(badUpstream.status, 400)
  const badBody = await badUpstream.json()
  assert.equal(badBody.ok, false)
  assert.ok(badBody.errors.some((message) => message.includes("upstream")))

  const badHost = await fetch(`${base(port)}/__qoderbyok/api/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mitm: { hosts: ["bad host name!"] } }),
  })
  assert.equal(badHost.status, 400)
  const badHostBody = await badHost.json()
  assert.ok(badHostBody.errors.some((message) => message.includes("无效域名")))

  const good = await fetch(`${base(port)}/__qoderbyok/api/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      upstream: "http://127.0.0.1:18099/v1/",
      defaultModel: "glm-5.1",
      models: { "kimi-k2.6": "qwen3.8-max", "bad": "" },
      mitm: { hosts: ["api.deepseek.com", "open.bigmodel.cn"], port: 443 },
    }),
  })
  assert.equal(good.status, 200)
  const goodBody = await good.json()
  assert.equal(goodBody.ok, true)
  assert.equal(goodBody.changedHosts, true)
  assert.equal(config.upstream, "http://127.0.0.1:18099/v1")
  assert.equal(config.defaultModel, "glm-5.1")
  assert.deepEqual(config.models, { "kimi-k2.6": "qwen3.8-max" })
  assert.deepEqual(config.mitm.hosts, ["api.deepseek.com", "open.bigmodel.cn"])
  assert.equal(config.mitm.port, 443)
  assert.equal(config.configFile, join(tmp, "config.json"))
  const saved = JSON.parse(readFileSync(join(tmp, "config.json"), "utf8"))
  assert.equal(saved.upstream, "http://127.0.0.1:18099/v1")
  assert.deepEqual(saved.mitm.hosts, ["api.deepseek.com", "open.bigmodel.cn"])
})

test("POST /api/test：上游可达时返回延迟与模型数，不可达时说明原因", async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ object: "list", data: [{ id: "a" }, { id: "b" }] }))
  })
  servers.push(upstream)
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const upstreamPort = upstream.address().port
  config.upstream = `http://127.0.0.1:${upstreamPort}/v1`

  const port = await startConsole()
  const ok = await (await fetch(`${base(port)}/__qoderbyok/api/test`, { method: "POST" })).json()
  assert.equal(ok.ok, true)
  assert.equal(ok.status, 200)
  assert.equal(ok.models, 2)
  assert.ok(ok.latencyMs >= 0)

  config.upstream = "http://127.0.0.1:9/v1"
  const fail = await (await fetch(`${base(port)}/__qoderbyok/api/test`, { method: "POST" })).json()
  assert.equal(fail.ok, false)
  assert.match(fail.message, /连接失败/)
})

test("POST /api/action：pause 按备份恢复 Qoder 设置并调用注入的退出函数", async () => {
  const qoderTmp = mkdtempSync(join(tmpdir(), "qoderbyok-action-"))
  process.on("exit", () => rmSync(qoderTmp, { recursive: true, force: true }))
  const settingsFile = join(qoderTmp, "settings.json")
  const original = JSON.stringify({ app: { configAdvancedProxyMode: "system", configAdvancedProxyURL: "" } }, null, 4)
  writeFileSync(settingsFile, original)
  const dataDir = join(qoderTmp, "data")
  enableQoderProxy({ proxyUrl: "http://127.0.0.1:18788", files: [{ id: "qoder-cn", file: settingsFile }], dataDir })

  config.dataDir = dataDir
  let exited = false
  const handler = createConsole({ config, version: "9.9.9", logBus, stats, exit: () => { exited = true } })
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host}`)
    handler.handle(req, res, url).catch(() => res.end())
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/__qoderbyok/api/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "pause" }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.restored[0].id, "qoder-cn")
    assert.equal(body.restored[0].ok, true)
    assert.equal(body.missingBackup, false)
    assert.deepEqual(JSON.parse(readFileSync(settingsFile, "utf8")), parseJsonc(original))
    assert.equal(existsSync(join(dataDir, "backup.json")), false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  // pause 通过 setTimeout(500) 延迟退出，等待它执行
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.equal(exited, true)
})

test("POST /api/action：未知操作返回 400", async () => {
  const port = await startConsole()
  const res = await fetch(`${base(port)}/__qoderbyok/api/action`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "nope" }),
  })
  assert.equal(res.status, 400)
})