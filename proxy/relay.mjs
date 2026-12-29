import http from "node:http"
import https from "node:https"
import net from "node:net"
import tls from "node:tls"
import { Readable } from "node:stream"
import {
  buildClientResponseHeaders,
  buildUpstreamHeaders,
  buildUpstreamUrl,
  classifyPath,
  rewriteRequestBody,
} from "./rewrite.mjs"

function sendJson(res, status, payload) {
  if (res.headersSent) {
    res.end()
    return
  }
  const body = JSON.stringify(payload)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) })
  res.end(body)
}

function sendError(res, kind, status, message) {
  const payload =
    kind === "messages"
      ? { type: "error", error: { type: "api_error", message } }
      : { error: { message, type: "api_error", param: null, code: null } }
  sendJson(res, status, payload)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)
}

// 所有模式共用的转发核心：改写 model 与鉴权头，转发到上游，把状态码/响应头/流式正文原样送回
export async function handleProxyRequest(req, res, config, log = () => {}, { via = "relay" } = {}) {
  let url
  try {
    url = new URL(req.url || "/", "http://qoderbyok.local")
  } catch {
    sendJson(res, 400, { error: { message: "QoderByok: 无法解析请求地址", type: "invalid_request_error" } })
    return
  }
  const kind = classifyPath(url.pathname)
  if (!kind) {
    sendJson(res, 404, {
      error: {
        message: `QoderByok: 不支持的路径 ${url.pathname}（只转发 Chat Completions / Anthropic Messages / Responses / Models）`,
        type: "invalid_request_error",
      },
    })
    return
  }
  if (kind === "models" && req.method !== "GET") {
    sendJson(res, 405, { error: { message: "QoderByok: /models 只支持 GET", type: "invalid_request_error" } })
    return
  }

  const started = Date.now()
  let body = Buffer.alloc(0)
  let model
  if (req.method !== "GET" && req.method !== "HEAD") {
    try {
      const raw = await readBody(req)
      if (kind === "models") {
        body = raw
      } else {
        const rewritten = rewriteRequestBody(raw, config)
        body = rewritten.body
        model = rewritten.model
      }
    } catch (err) {
      sendJson(res, 400, { error: { message: `QoderByok: 读取请求体失败：${err?.message ?? err}`, type: "invalid_request_error" } })
      return
    }
  }

  const upstreamUrl = buildUpstreamUrl(config.upstream, kind, url.search)
  const headers = buildUpstreamHeaders(req.headers, kind, config)
  const controller = new AbortController()
  res.on("close", () => {
    if (!res.writableEnded) controller.abort()
  })

  let upstream
  try {
    upstream = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      signal: controller.signal,
      redirect: "manual",
    })
  } catch (err) {
    if (controller.signal.aborted) return
    log(`${via} ${req.method} ${url.pathname} 上游请求失败：${err?.message ?? err}`)
    sendError(res, kind, 502, `QoderByok: 无法连接上游 ${config.upstream}：${err?.message ?? err}`)
    return
  }

  const streaming = Boolean(upstream.headers.get("content-type")?.includes("event-stream"))
  log(
    `${via} ${req.method} ${url.pathname} model=${model ?? "-"} -> HTTP ${upstream.status}${streaming ? " (stream)" : ""} ${Date.now() - started}ms`,
  )
  res.writeHead(upstream.status, buildClientResponseHeaders(upstream.headers))
  if (!upstream.body || req.method === "HEAD") {
    res.end()
    return
  }
  const stream = Readable.fromWeb(upstream.body)
  stream.on("error", () => res.destroy())
  res.on("close", () => stream.destroy())
  stream.pipe(res)
}

function parseTarget(raw) {
  const value = String(raw || "").trim()
  if (!value) return null
  const index = value.lastIndexOf(":")
  if (index === -1) return { host: value.toLowerCase(), port: 443 }
  const host = value.slice(0, index).toLowerCase().replace(/^\[|\]$/g, "")
  const port = Number(value.slice(index + 1)) || 443
  return host ? { host, port } : null
}

export function createMitmHandler(config, log) {
  return (req, res) => {
    handleProxyRequest(req, res, config, log, { via: "mitm" }).catch((err) => {
      log(`mitm 处理失败：${err?.message ?? err}`)
      sendJson(res, 500, { error: { message: `QoderByok: ${err?.message ?? err}`, type: "api_error" } })
    })
  }
}

// hosts 方案：把预置服务商域名指到 127.0.0.1 后，直接由这个 HTTPS 服务接管
export function createHttpsMitmServer(config, certs, { log = () => {} } = {}) {
  return https.createServer({ key: certs.keyPem, cert: certs.certPem }, createMitmHandler(config, log))
}

// 本地中转服务：既是 OpenAI 兼容接口（relay），也是 HTTP 代理（CONNECT）：
// 拦截名单里的域名做 TLS 解密转发，其余域名原样隧道透传，不影响 Qoder 的其他网络请求
// console 是 createConsole 返回的 { matches, handle }，用来在同一个端口提供本地控制台
export function createRelayServer(config, { log = () => {}, getCerts, onHost, console: consoleHandler } = {}) {
  const mitmHttp = http.createServer(createMitmHandler(config, log))
  const tunneled = new Set()
  const server = http.createServer((req, res) => {
    const fail = (err) => {
      log(`relay 处理失败：${err?.message ?? err}`)
      sendJson(res, 500, { error: { message: `QoderByok: ${err?.message ?? err}`, type: "api_error" } })
    }
    let url = null
    try {
      url = new URL(req.url || "/", "http://qoderbyok.local")
    } catch {}
    if (consoleHandler && url && consoleHandler.matches(url)) {
      consoleHandler.handle(req, res, url).catch(fail)
      return
    }
    handleProxyRequest(req, res, config, log, { via: "relay" }).catch(fail)
  })

  server.on("connect", (req, clientSocket, head) => {
    const target = parseTarget(req.url)
    if (!target) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n")
      return
    }
    const { host, port } = target
    if (!config.mitm.hosts.includes(host)) {
      onHost?.("tunnel", host)
      if (!tunneled.has(host)) {
        tunneled.add(host)
        log(`tunnel ${host}:${port}（不在 mitm.hosts 中，原样透传；若这是模型接口域名，把它加入 mitm.hosts 并重启即可拦截）`)
      }
      const upstream = net.connect(port, host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head?.length) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.on("error", () => {
        try {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
        } catch {}
      })
      clientSocket.on("error", () => upstream.destroy())
      return
    }
    if (typeof getCerts !== "function") {
      clientSocket.end("HTTP/1.1 500 Internal Server Error\r\n\r\n")
      return
    }
    let certs
    try {
      certs = getCerts()
    } catch (err) {
      log(`生成证书失败：${err?.message ?? err}`)
      clientSocket.end("HTTP/1.1 500 Internal Server Error\r\n\r\n")
      return
    }
    onHost?.("mitm", host)
    log(`mitm 拦截 ${host}:${port}（HTTPS 已解密，转发到 ${config.upstream}）`)
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      secureContext: tls.createSecureContext({ key: certs.keyPem, cert: certs.certPem }),
    })
    tlsSocket.on("error", () => clientSocket.destroy())
    if (head?.length) tlsSocket.unshift(head)
    mitmHttp.emit("connection", tlsSocket)
  })

  return server
}
