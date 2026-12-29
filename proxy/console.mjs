import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { CATALOG } from "../catalog.mjs"
import { disableQoderProxy, isCaTrusted, untrustCa } from "./qoder.mjs"

const PREFIX = "/__qoderbyok"
const CONSOLE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "console")
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

const ASSETS = {
  [`${PREFIX}/app.js`]: ["app.js", "text/javascript; charset=utf-8"],
  [`${PREFIX}/style.css`]: ["style.css", "text/css; charset=utf-8"],
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
  })
  res.end(body)
}

async function readJsonBody(req, limit = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error("请求体过大")
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

function isLoopbackAddress(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1"
}

// 只允许本机访问，并校验 Host 头，防止 DNS rebinding 把控制台暴露给网页
function isLocalRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false
  const host = String(req.headers.host || "").toLowerCase()
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "")
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1"
}

function maskKey(key) {
  if (!key) return ""
  if (key.length <= 8) return "已设置"
  return `${key.slice(0, 3)}…${key.slice(-4)}`
}

function trustCommand(caPath) {
  if (process.platform === "win32") return `certutil -user -addstore Root "${caPath}"`
  if (process.platform === "darwin") {
    return `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${caPath}"`
  }
  return `sudo cp "${caPath}" /usr/local/share/ca-certificates/qoderbyok-ca.crt && sudo update-ca-certificates`
}

const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/

// 校验并应用控制台提交的配置改动，返回 { ok, errors?, changedHosts? }
export function applyConfigPatch(config, patch) {
  const errors = []
  const next = {}
  const p = patch && typeof patch === "object" ? patch : {}

  if (p.upstream !== undefined) {
    const value = String(p.upstream).trim().replace(/\/+$/, "")
    try {
      const parsed = new URL(value)
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol")
      next.upstream = value
    } catch {
      errors.push("upstream 必须是 http:// 或 https:// 开头的地址")
    }
  }
  if (p.apiKey !== undefined && String(p.apiKey).trim() !== "") next.apiKey = String(p.apiKey).trim()
  if (p.defaultModel !== undefined) next.defaultModel = String(p.defaultModel).trim()
  if (p.models !== undefined) {
    if (!p.models || typeof p.models !== "object" || Array.isArray(p.models)) {
      errors.push("models 必须是 { 请求模型名: TokenRhythm 模型 ID } 形式的对象")
    } else {
      const models = {}
      for (const [key, value] of Object.entries(p.models)) {
        const name = String(key).trim()
        const target = String(value ?? "").trim()
        if (name && target) models[name] = target
      }
      next.models = models
    }
  }
  if (p.mitm !== undefined) {
    const mitm = p.mitm && typeof p.mitm === "object" ? p.mitm : {}
    next.mitm = {}
    if (mitm.hosts !== undefined) {
      if (!Array.isArray(mitm.hosts)) {
        errors.push("mitm.hosts 必须是域名数组")
      } else {
        const hosts = []
        for (const item of mitm.hosts) {
          const host = String(item).trim().toLowerCase()
          if (!host) continue
          if (!HOST_PATTERN.test(host)) errors.push(`无效域名：${item}`)
          else if (!hosts.includes(host)) hosts.push(host)
        }
        next.mitm.hosts = hosts
      }
    }
    if (mitm.enabled !== undefined) next.mitm.enabled = Boolean(mitm.enabled)
    if (mitm.port !== undefined) {
      const port = Number(mitm.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push("mitm.port 必须是 1-65535 的端口")
      else next.mitm.port = port
    }
  }

  if (errors.length > 0) return { ok: false, errors }

  let changedHosts = false
  if (next.upstream !== undefined) config.upstream = next.upstream
  if (next.apiKey !== undefined) config.apiKey = next.apiKey
  if (next.defaultModel !== undefined) config.defaultModel = next.defaultModel
  if (next.models !== undefined) config.models = next.models
  if (next.mitm) {
    if (next.mitm.hosts !== undefined) {
      changedHosts = next.mitm.hosts.join(",") !== config.mitm.hosts.join(",")
      config.mitm.hosts = next.mitm.hosts
    }
    if (next.mitm.enabled !== undefined) config.mitm.enabled = next.mitm.enabled
    if (next.mitm.port !== undefined) config.mitm.port = next.mitm.port
  }
  return { ok: true, changedHosts }
}

function persistConfig(config) {
  const target = config.configFile || join(config.dataDir, "config.json")
  mkdirSync(dirname(target), { recursive: true })
  const data = {
    upstream: config.upstream,
    apiKey: config.apiKey,
    host: config.host,
    port: config.port,
    defaultModel: config.defaultModel,
    models: config.models,
    mitm: { enabled: Boolean(config.mitm.enabled), port: config.mitm.port, hosts: config.mitm.hosts },
    dataDir: config.dataDir,
    console: config.console !== false,
  }
  writeFileSync(target, JSON.stringify(data, null, 2) + "\n")
  config.configFile = target
  return target
}

export function createConsole({ config, version = "0.0.0", logBus, stats = { mitm: {}, tunnel: {} }, startedAt = new Date(), exit = () => process.exit(0) }) {
  const caPath = join(config.dataDir, "ca.pem")
  const pidFile = join(config.dataDir, "server.pid")
  let caTrustCache = { at: 0, value: false }
  function caTrustedCached(path) {
    if (!existsSync(path)) return false
    if (Date.now() - caTrustCache.at < 30_000) return caTrustCache.value
    caTrustCache = { at: Date.now(), value: isCaTrusted(path) }
    return caTrustCache.value
  }

  function buildState() {
    const key = config.apiKey || ""
    const shownHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host
    return {
      ok: true,
      version,
      pid: process.pid,
      startedAt: startedAt.toISOString(),
      upstream: config.upstream,
      defaultModel: config.defaultModel,
      models: { ...config.models },
      mitm: { enabled: Boolean(config.mitm.enabled), port: config.mitm.port, hosts: [...config.mitm.hosts] },
      apiKey: { set: Boolean(key), masked: maskKey(key) },
      configFile: config.configFile || null,
      dataDir: config.dataDir,
      caPath,
      caExists: existsSync(caPath),
      // certutil 调用有开销，30 秒内复用缓存结果
      caTrusted: caTrustedCached(caPath),
      trustCommand: trustCommand(caPath),
      relay: { host: config.host, port: config.port },
      consoleUrl: `http://${shownHost}:${config.port}/`,
      stats: { mitm: { ...stats.mitm }, tunnel: { ...stats.tunnel } },
      catalog: Object.entries(CATALOG).map(([id, model]) => ({ id, name: model.name, context: model.limit.context })),
    }
  }

  async function testUpstream() {
    const started = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10000)
    try {
      const res = await fetch(`${config.upstream}/models`, {
        headers: { authorization: `Bearer ${config.apiKey || ""}`, accept: "application/json" },
        signal: controller.signal,
      })
      const latencyMs = Date.now() - started
      let models = null
      try {
        const json = await res.json()
        const list = Array.isArray(json) ? json : (json?.data ?? json?.models)
        if (Array.isArray(list)) models = list.length
      } catch {}
      return { ok: res.ok, status: res.status, latencyMs, models, message: res.ok ? "上游连接正常" : `上游返回 HTTP ${res.status}` }
    } catch (err) {
      return { ok: false, status: 0, latencyMs: Date.now() - started, models: null, message: `连接失败：${err?.message ?? err}` }
    } finally {
      clearTimeout(timer)
    }
  }

  function serveIndex(req, res) {
    const html = readFileSync(join(CONSOLE_DIR, "index.html"), "utf8")
    const origin = `http://${req.headers.host || `${config.host}:${config.port}`}`
    const csp = `default-src 'none'; script-src 'self' ${origin}; style-src 'self' ${origin}; connect-src 'self' ${origin}; img-src 'self' data:; base-uri 'none'; form-action 'none'`
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": csp,
      "access-control-allow-origin": "*",
    })
    res.end(html)
  }

  function serveAsset(req, res, pathname) {
    const asset = ASSETS[pathname]
    const body = readFileSync(join(CONSOLE_DIR, asset[0]))
    res.writeHead(200, { "content-type": asset[1], "content-length": body.length, "cache-control": "no-store", "access-control-allow-origin": "*" })
    res.end(body)
  }

  function matches(url) {
    return url.pathname === "/" || url.pathname === "/console" || url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`)
  }

  async function handle(req, res, url) {
    if (!isLocalRequest(req)) {
      sendJson(res, 403, { ok: false, error: "控制台只允许在本机通过 127.0.0.1 / localhost 访问" })
      return
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type",
      })
      res.end()
      return
    }

    const { pathname } = url
    if (req.method === "GET" && (pathname === "/" || pathname === "/console" || pathname === `${PREFIX}/` || pathname === `${PREFIX}/index.html`)) {
      serveIndex(req, res)
      return
    }
    if (req.method === "GET" && ASSETS[pathname]) {
      serveAsset(req, res, pathname)
      return
    }

    const api = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) : ""
    if (api === "/api/state" && req.method === "GET") {
      sendJson(res, 200, buildState())
      return
    }
    if (api === "/api/logs" && req.method === "GET") {
      const since = Number(url.searchParams.get("since")) || 0
      sendJson(res, 200, { ok: true, ...logBus.list(since) })
      return
    }
    if (api === "/api/logs/clear" && req.method === "POST") {
      logBus.clear()
      sendJson(res, 200, { ok: true })
      return
    }
    if (api === "/api/test" && req.method === "POST") {
      sendJson(res, 200, { ok: true, ...(await testUpstream()) })
      return
    }
    if (api === "/api/action" && req.method === "POST") {
      let body
      try {
        body = await readJsonBody(req)
      } catch (err) {
        sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err?.message ?? err}` })
        return
      }
      const type = String(body.type ?? "")
      if (type === "restart") {
        const runtime = config.__runtime || {}
        const args = [process.execPath, join(PLUGIN_ROOT, "bin", "qoderbyok.mjs"), runtime.command || "start"]
        if (runtime.configFile) args.push("--config", runtime.configFile)
        if (runtime.mitm) args.push("--mitm")
        try {
          const child = spawn(args[0], args.slice(1), { detached: true, stdio: "ignore", windowsHide: true })
          child.unref()
          writeFileSync(pidFile, `${child.pid}\n`)
          logBus.push(`已重启服务（新进程 ${child.pid}）`)
          sendJson(res, 200, { ok: true, message: `服务已在新进程启动（pid ${child.pid}），本进程即将退出` })
        } catch (err) {
          sendJson(res, 500, { ok: false, error: `重启失败：${err?.message ?? err}` })
        }
        setTimeout(() => exit(), 500)
        return
      }
      if (type === "pause") {
        const result = disableQoderProxy({ dataDir: config.dataDir })
        let caRemoved = false
        if (existsSync(caPath)) {
          const untrust = untrustCa(caPath)
          caRemoved = Boolean(untrust.removed)
          if (!untrust.ok) logBus.push(`移除 CA 失败：${untrust.message}`)
        }
        try {
          rmSync(pidFile, { force: true })
        } catch {}
        logBus.push("已从控制台执行一键恢复：Qoder 代理设置已还原，本地服务即将停止")
        sendJson(res, 200, {
          ok: true,
          missingBackup: result.missingBackup,
          restored: result.restored.map((entry) => ({ id: entry.id, file: entry.file, ok: entry.ok, error: entry.error })),
          caRemoved,
        })
        setTimeout(() => exit(), 500)
        return
      }
      sendJson(res, 400, { ok: false, error: "未知的操作类型（支持 restart / pause）" })
      return
    }
    if (api === "/api/config" && req.method === "POST") {
      let patch
      try {
        patch = await readJsonBody(req)
      } catch (err) {
        sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err?.message ?? err}` })
        return
      }
      const applied = applyConfigPatch(config, patch)
      if (!applied.ok) {
        sendJson(res, 400, { ok: false, errors: applied.errors })
        return
      }
      let savedTo
      try {
        savedTo = persistConfig(config)
      } catch (err) {
        sendJson(res, 500, { ok: false, error: `配置已生效但写入文件失败：${err?.message ?? err}` })
        return
      }
      logBus.push(`控制台更新了配置（已写入 ${savedTo}）`)
      sendJson(res, 200, { ok: true, savedTo, changedHosts: applied.changedHosts, state: buildState() })
      return
    }
    sendJson(res, 404, { ok: false, error: "未知的控制台接口" })
  }

  return { matches, handle }
}
