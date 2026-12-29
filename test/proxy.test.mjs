import assert from "node:assert/strict"
import { createPrivateKey, X509Certificate } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import tls from "node:tls"
import { test } from "node:test"
import { CATALOG } from "../catalog.mjs"
import { ensureCertificates } from "../proxy/certs.mjs"
import { createHttpsMitmServer, createRelayServer } from "../proxy/relay.mjs"
import {
  buildClientResponseHeaders,
  buildUpstreamHeaders,
  buildUpstreamUrl,
  classifyPath,
  resolveModel,
  rewriteRequestBody,
} from "../proxy/rewrite.mjs"

const MITM_HOSTS = ["api.deepseek.com", "api.moonshot.cn"]
const certsDir = mkdtempSync(join(tmpdir(), "qoderbyok-certs-"))
const certs = ensureCertificates(certsDir, MITM_HOSTS)
process.on("exit", () => rmSync(certsDir, { recursive: true, force: true }))

function listen(server, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, host, () => resolve(server.address().port))
  })
}

function close(server) {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

function makeConfig(upstream) {
  return {
    upstream,
    apiKey: "sk_real_key",
    host: "127.0.0.1",
    port: 0,
    defaultModel: "deepseek-v4.1-flash-1214",
    models: { "deepseek-chat": "glm-5.1" },
    mitm: { enabled: false, port: 443, hosts: [...MITM_HOSTS] },
    dataDir: certsDir,
  }
}

async function startUpstream() {
  const requests = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString("utf8")
    let json = null
    try {
      json = JSON.parse(raw)
    } catch {}
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: json, raw })

    if (req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ object: "list", data: [{ id: "deepseek-v4.1-flash-1214" }] }))
      return
    }
    if (json?.model === "fail-model") {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } }))
      return
    }
    if (json?.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "content-encoding": "identity" })
      res.write('data: {"choices":[{"delta":{"content":"po"}}]}\n\n')
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"ng"}}]}\n\n')
        res.write("data: [DONE]\n\n")
        res.end()
      }, 10)
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        id: "chatcmpl-mock",
        model: json?.model,
        choices: [{ index: 0, message: { role: "assistant", content: "pong" } }],
      }),
    )
  })
  const port = await listen(server)
  return { server, requests, base: `http://127.0.0.1:${port}/v1` }
}

test("classifyPath：按后缀识别 Chat / Messages / Responses / Models", () => {
  assert.equal(classifyPath("/v1/chat/completions"), "chat")
  assert.equal(classifyPath("/chat/completions"), "chat")
  assert.equal(classifyPath("/api/v1/chat/completions/"), "chat")
  assert.equal(classifyPath("/v1/messages"), "messages")
  assert.equal(classifyPath("/anthropic/v1/messages"), "messages")
  assert.equal(classifyPath("/v1/responses"), "responses")
  assert.equal(classifyPath("/v1/models"), "models")
  assert.equal(classifyPath("/v1/embeddings"), null)
  assert.equal(classifyPath("/"), null)
})

test("resolveModel：别名表 > TokenRhythm 原生 ID > defaultModel > 原样透传", () => {
  const config = { models: { "deepseek-chat": "glm-5.1", "kimi-k2.6": "qwen3.8-max" }, defaultModel: "deepseek-v4.1-flash-1214" }
  assert.equal(resolveModel("deepseek-chat", config), "glm-5.1")
  assert.equal(resolveModel("kimi-k2.6", config), "qwen3.8-max")
  assert.ok(CATALOG["glm-5.1"])
  assert.equal(resolveModel("glm-5.1", config), "glm-5.1")
  assert.equal(resolveModel("some-preset-model", config), "deepseek-v4.1-flash-1214")
  assert.equal(resolveModel("some-preset-model", { models: {}, defaultModel: "" }), "some-preset-model")
})

test("buildUpstreamUrl：按类型拼接上游路径并保留查询串", () => {
  assert.equal(buildUpstreamUrl("https://tokenrhythm.studio/v1/", "chat"), "https://tokenrhythm.studio/v1/chat/completions")
  assert.equal(buildUpstreamUrl("https://tokenrhythm.studio/v1", "messages", "?beta=true"), "https://tokenrhythm.studio/v1/messages?beta=true")
  assert.equal(buildUpstreamUrl("https://tokenrhythm.studio/v1", "models"), "https://tokenrhythm.studio/v1/models")
})

test("rewriteRequestBody：只改 model，其余字段原样保留", () => {
  const config = { models: { "deepseek-chat": "glm-5.1" }, defaultModel: "deepseek-v4.1-flash-1214" }
  const input = Buffer.from(
    JSON.stringify({
      model: "deepseek-chat",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read_file" } }],
      stream: true,
      temperature: 0.2,
    }),
  )
  const { body, model } = rewriteRequestBody(input, config)
  assert.equal(model, "glm-5.1")
  const parsed = JSON.parse(body.toString("utf8"))
  assert.equal(parsed.model, "glm-5.1")
  assert.equal(parsed.stream, true)
  assert.equal(parsed.temperature, 0.2)
  assert.equal(parsed.messages[0].content, "hi")
  assert.equal(parsed.tools[0].function.name, "read_file")

  const notJson = Buffer.from("plain text")
  assert.equal(rewriteRequestBody(notJson, config).body, notJson)
  const noModel = Buffer.from(JSON.stringify({ input: "hi" }))
  assert.equal(rewriteRequestBody(noModel, config).body, noModel)
})

test("buildUpstreamHeaders：替换占位鉴权、去掉逐跳头；Messages 用 x-api-key", () => {
  const config = { apiKey: "sk_real_key" }
  const chatHeaders = buildUpstreamHeaders(
    {
      authorization: "Bearer sk-placeholder",
      "x-api-key": "sk-placeholder",
      host: "api.deepseek.com",
      "content-length": "10",
      "accept-encoding": "gzip, br",
      "content-type": "application/json",
      "user-agent": "Qoder/1.0",
      connection: "keep-alive",
    },
    "chat",
    config,
  )
  assert.equal(chatHeaders.authorization, "Bearer sk_real_key")
  assert.equal(chatHeaders["x-api-key"], undefined)
  assert.equal(chatHeaders["accept-encoding"], "identity")
  assert.equal(chatHeaders.host, undefined)
  assert.equal(chatHeaders["content-length"], undefined)
  assert.equal(chatHeaders.connection, undefined)
  assert.equal(chatHeaders["user-agent"], "Qoder/1.0")
  assert.equal(chatHeaders["content-type"], "application/json")

  const anthropicHeaders = buildUpstreamHeaders(
    { "x-api-key": "sk-placeholder", authorization: "Bearer sk-placeholder", "anthropic-version": "2023-06-01" },
    "messages",
    config,
  )
  assert.equal(anthropicHeaders["x-api-key"], "sk_real_key")
  assert.equal(anthropicHeaders.authorization, undefined)
  assert.equal(anthropicHeaders["anthropic-version"], "2023-06-01")

  const defaultVersion = buildUpstreamHeaders({}, "messages", config)
  assert.equal(defaultVersion["anthropic-version"], "2023-06-01")
})

test("buildClientResponseHeaders：去掉长度和压缩相关响应头", () => {
  const upstream = new Headers({
    "content-type": "text/event-stream",
    "content-encoding": "gzip",
    "content-length": "123",
    "transfer-encoding": "chunked",
    "x-trace-id": "abc",
  })
  const out = buildClientResponseHeaders(upstream)
  assert.deepEqual(out, { "content-type": "text/event-stream", "x-trace-id": "abc" })
})

test("relay：改写模型与 Key 后转发，保留请求字段，响应原样返回", async (t) => {
  const upstream = await startUpstream()
  const config = makeConfig(upstream.base)
  const relay = createRelayServer(config, { getCerts: () => certs })
  const port = await listen(relay)
  t.after(async () => {
    await close(relay)
    await close(upstream.server)
  })

  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer sk-qoderbyok" },
    body: JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "ping" }], temperature: 0.5 }),
  })
  assert.equal(res.status, 200)
  const data = await res.json()
  assert.equal(data.choices[0].message.content, "pong")
  assert.equal(data.model, "glm-5.1")

  assert.equal(upstream.requests.length, 1)
  const seen = upstream.requests[0]
  assert.equal(seen.url, "/v1/chat/completions")
  assert.equal(seen.headers.authorization, "Bearer sk_real_key")
  assert.equal(seen.headers["accept-encoding"], "identity")
  assert.equal(seen.body.model, "glm-5.1")
  assert.equal(seen.body.temperature, 0.5)
  assert.equal(seen.body.messages[0].content, "ping")
})

test("relay：未知模型落到 defaultModel，TokenRhythm 原生 ID 保持不变", async (t) => {
  const upstream = await startUpstream()
  const config = makeConfig(upstream.base)
  const relay = createRelayServer(config, { getCerts: () => certs })
  const port = await listen(relay)
  t.after(async () => {
    await close(relay)
    await close(upstream.server)
  })

  for (const model of ["qoder-preset-unknown", "deepseek-v4.1-flash-1214"]) {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [] }),
    })
    assert.equal(res.status, 200)
  }
  assert.equal(upstream.requests[0].body.model, "deepseek-v4.1-flash-1214")
  assert.equal(upstream.requests[1].body.model, "deepseek-v4.1-flash-1214")
})

test("relay：流式 SSE 原样透传", async (t) => {
  const upstream = await startUpstream()
  const config = makeConfig(upstream.base)
  const relay = createRelayServer(config, { getCerts: () => certs })
  const port = await listen(relay)
  t.after(async () => {
    await close(relay)
    await close(upstream.server)
  })

  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek-chat", stream: true, messages: [] }),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  assert.equal(res.headers.get("content-length"), null)
  const text = await res.text()
  assert.match(text, /"content":"po"/)
  assert.match(text, /"content":"ng"/)
  assert.match(text, /data: \[DONE\]/)
})

test("relay：上游错误状态码和正文原样透传", async (t) => {
  const upstream = await startUpstream()
  const config = makeConfig(upstream.base)
  config.models = { "fail-model": "fail-model" }
  const relay = createRelayServer(config, { getCerts: () => certs })
  const port = await listen(relay)
  t.after(async () => {
    await close(relay)
    await close(upstream.server)
  })

  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fail-model", messages: [] }),
  })
  assert.equal(res.status, 429)
  const data = await res.json()
  assert.equal(data.error.message, "rate limited")
})

test("relay：GET /v1/models 转发并带上上游 Key", async (t) => {
  const upstream = await startUpstream()
  const config = makeConfig(upstream.base)
  const relay = createRelayServer(config, { getCerts: () => certs })
  const port = await listen(relay)
  t.after(async () => {
    await close(relay)
    await close(upstream.server)
  })

  const res = await fetch(`http://127.0.0.1:${port}/v1/models`)
  assert.equal(res.status, 200)
  const data = await res.json()
  assert.equal(data.data[0].id, "deepseek-v4.1-flash-1214")
  assert.equal(upstream.requests[0].headers.authorization, "Bearer sk_real_key")
})

test("relay：不支持的路径返回 404，非 GET 的 /models 返回 405", async (t) => {
  const config = makeConfig("http://127.0.0.1:9/v1")
  const relay = createRelayServer(config, { getCerts: () => certs })
  const port = await listen(relay)
  t.after(() => close(relay))

  const notFound = await fetch(`http://127.0.0.1:${port}/v1/embeddings`, { method: "POST", body: "{}" })
  assert.equal(notFound.status, 404)
  assert.equal((await notFound.json()).error.type, "invalid_request_error")

  const wrongMethod = await fetch(`http://127.0.0.1:${port}/v1/models`, { method: "POST", body: "{}" })
  assert.equal(wrongMethod.status, 405)
})

test("relay：上游不可达时返回 502 和错误说明", async (t) => {
  const config = makeConfig("http://127.0.0.1:9/v1")
  const relay = createRelayServer(config, { getCerts: () => certs })
  const port = await listen(relay)
  t.after(() => close(relay))

  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek-chat", messages: [] }),
  })
  assert.equal(res.status, 502)
  const data = await res.json()
  assert.match(data.error.message, /QoderByok/)
})

test("relay：Anthropic Messages 请求改用 x-api-key 并改写模型", async (t) => {
  const upstream = await startUpstream()
  const config = makeConfig(upstream.base)
  const relay = createRelayServer(config, { getCerts: () => certs })
  const port = await listen(relay)
  t.after(async () => {
    await close(relay)
    await close(upstream.server)
  })

  const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "sk-placeholder", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "deepseek-chat", max_tokens: 16, messages: [{ role: "user", content: "ping" }] }),
  })
  assert.equal(res.status, 200)
  const seen = upstream.requests[0]
  assert.equal(seen.url, "/v1/messages")
  assert.equal(seen.headers["x-api-key"], "sk_real_key")
  assert.equal(seen.headers.authorization, undefined)
  assert.equal(seen.headers["anthropic-version"], "2023-06-01")
  assert.equal(seen.body.model, "glm-5.1")
  assert.equal(seen.body.max_tokens, 16)
})

test("certs：生成 CA 与覆盖拦截域名的服务器证书，域名变化时只重签服务器证书", () => {
  const ca = new X509Certificate(certs.caPem)
  const leaf = new X509Certificate(certs.certPem)
  assert.match(ca.subject, /QoderByok Local CA/)
  assert.equal(ca.ca, true)
  assert.match(leaf.subject, /QoderByok Proxy/)
  assert.ok(leaf.verify(ca.publicKey), "服务器证书应由本地 CA 签发")
  assert.ok(leaf.checkPrivateKey(createPrivateKey(certs.keyPem)), "私钥应与证书匹配")
  for (const host of MITM_HOSTS) assert.match(leaf.subjectAltName, new RegExp(`DNS:${host.replace(/\./g, "\\.")}`))
  assert.match(leaf.subjectAltName, /DNS:api\.moonshot\.cn/)

  const again = ensureCertificates(certsDir, MITM_HOSTS)
  assert.equal(again.caPem, certs.caPem, "重复调用应复用已有 CA")
  assert.equal(again.certPem, certs.certPem, "域名未变时应复用服务器证书")

  const changed = ensureCertificates(certsDir, [...MITM_HOSTS, "open.bigmodel.cn"])
  assert.equal(changed.caPem, certs.caPem, "域名变化不应重新生成 CA")
  assert.notEqual(changed.certPem, certs.certPem)
  assert.match(new X509Certificate(changed.certPem).subjectAltName, /DNS:open\.bigmodel\.cn/)
})

test("mitm（hosts 方案）：HTTPS 请求被解密并转发到上游", async (t) => {
  const upstream = await startUpstream()
  const config = makeConfig(upstream.base)
  const mitm = createHttpsMitmServer(config, certs)
  const port = await listen(mitm)
  t.after(async () => {
    await close(mitm)
    await close(upstream.server)
  })

  const payload = JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "ping" }] })
  const result = await new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/chat/completions",
        method: "POST",
        servername: "api.deepseek.com",
        ca: certs.caPem,
        headers: { host: "api.deepseek.com", "content-type": "application/json", authorization: "Bearer sk-placeholder", "content-length": Buffer.byteLength(payload) },
      },
      (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }))
      },
    )
    req.on("error", reject)
    req.end(payload)
  })
  assert.equal(result.status, 200)
  assert.match(result.body, /pong/)
  assert.equal(upstream.requests[0].headers.authorization, "Bearer sk_real_key")
  assert.equal(upstream.requests[0].body.model, "glm-5.1")
})

test("mitm（CONNECT 代理方案）：拦截名单域名被解密转发，其他域名原样隧道", async (t) => {
  const upstream = await startUpstream()
  const echo = http.createServer((req, res) => res.end("tunnel-ok"))
  const echoPort = await listen(echo)
  const logs = []
  const config = makeConfig(upstream.base)
  const relay = createRelayServer(config, { getCerts: () => certs, log: (line) => logs.push(line) })
  const port = await listen(relay)
  t.after(async () => {
    await close(relay)
    await close(upstream.server)
    await close(echo)
  })

  // 1) 拦截名单里的域名：CONNECT 后做 TLS 解密，再转发到上游
  const intercepted = await new Promise((resolve, reject) => {
    const connectReq = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: "api.deepseek.com:443" })
    connectReq.on("connect", (res, socket) => {
      assert.equal(res.statusCode, 200)
      const tlsSocket = tls.connect({ socket, servername: "api.deepseek.com", ca: certs.caPem })
      tlsSocket.on("error", reject)
      tlsSocket.on("secureConnect", () => {
        const body = JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "ping" }] })
        tlsSocket.write(
          `POST /v1/chat/completions HTTP/1.1\r\nHost: api.deepseek.com\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        )
        const chunks = []
        tlsSocket.on("data", (c) => chunks.push(c))
        tlsSocket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
      })
    })
    connectReq.on("error", reject)
    connectReq.end()
  })
  assert.match(intercepted, /HTTP\/1\.1 200/)
  assert.match(intercepted, /pong/)
  assert.equal(upstream.requests[0].headers.authorization, "Bearer sk_real_key")
  assert.equal(upstream.requests[0].body.model, "glm-5.1")

  // 2) 不在拦截名单里的地址：透明隧道，不改内容
  const tunneled = await new Promise((resolve, reject) => {
    const connectReq = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: `127.0.0.1:${echoPort}` })
    connectReq.on("connect", (res, socket) => {
      assert.equal(res.statusCode, 200)
      socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\nConnection: close\r\n\r\n`)
      const chunks = []
      socket.on("data", (c) => chunks.push(c))
      socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
      socket.on("error", reject)
    })
    connectReq.on("error", reject)
    connectReq.end()
  })
  assert.match(tunneled, /tunnel-ok/)
  assert.equal(upstream.requests.length, 1, "隧道流量不应到达上游")
  assert.ok(logs.some((line) => line.includes("mitm 拦截 api.deepseek.com")), "应记录被拦截的域名")
  assert.ok(logs.some((line) => line.includes("tunnel 127.0.0.1")), "未拦截的域名应以 tunnel 记录，便于发现模型接口域名")
})
