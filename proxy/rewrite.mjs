import { CATALOG } from "../catalog.mjs"

const UPSTREAM_PATHS = {
  chat: "/chat/completions",
  messages: "/messages",
  responses: "/responses",
  models: "/models",
}

const STRIP_REQUEST = new Set([
  "host",
  "connection",
  "content-length",
  "accept-encoding",
  "proxy-connection",
  "proxy-authorization",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
])

const STRIP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"])

// 按路径后缀判断请求类型，兼容 Qoder 给 Base URL 自动拼接 /v1、/v1beta 等前缀
export function classifyPath(pathname) {
  const p = String(pathname || "").replace(/\/+$/, "")
  if (p.endsWith("/chat/completions")) return "chat"
  if (p.endsWith("/messages")) return "messages"
  if (p.endsWith("/responses")) return "responses"
  if (p.endsWith("/models")) return "models"
  return null
}

// 模型解析顺序：models 别名表 > 本身就是 TokenRhythm 模型 ID > defaultModel > 原样透传
export function resolveModel(requested, config) {
  const model = typeof requested === "string" ? requested.trim() : ""
  if (model && config.models && Object.prototype.hasOwnProperty.call(config.models, model)) {
    return String(config.models[model])
  }
  if (model && Object.prototype.hasOwnProperty.call(CATALOG, model)) return model
  if (config.defaultModel) return config.defaultModel
  return model
}

export function buildUpstreamUrl(upstream, kind, search = "") {
  const base = String(upstream).replace(/\/+$/, "")
  return `${base}${UPSTREAM_PATHS[kind]}${search || ""}`
}

// 改写 JSON 请求体里的 model，其余字段原样保留；非 JSON 或没有 model 字段时原样返回
export function rewriteRequestBody(body, config) {
  if (!body || body.length === 0) return { body, model: undefined }
  let json
  try {
    json = JSON.parse(body.toString("utf8"))
  } catch {
    return { body, model: undefined }
  }
  if (!json || typeof json !== "object" || Array.isArray(json) || typeof json.model !== "string") {
    return { body, model: undefined }
  }
  const model = resolveModel(json.model, config)
  if (!model || model === json.model) return { body, model: json.model }
  json.model = model
  return { body: Buffer.from(JSON.stringify(json), "utf8"), model }
}

// 发给上游的请求头：去掉客户端的占位 Key 和逐跳头，换成配置的 TokenRhythm Key
export function buildUpstreamHeaders(incoming, kind, config) {
  const headers = {}
  for (const [name, value] of Object.entries(incoming || {})) {
    const key = name.toLowerCase()
    if (STRIP_REQUEST.has(key)) continue
    if (key === "authorization" || key === "x-api-key") continue
    if (value === undefined) continue
    headers[key] = Array.isArray(value) ? value.join(", ") : String(value)
  }
  headers["accept-encoding"] = "identity"
  if (kind === "messages") {
    headers["x-api-key"] = config.apiKey
    if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01"
  } else {
    headers["authorization"] = `Bearer ${config.apiKey}`
  }
  return headers
}

// 返回给客户端的响应头：去掉会因为流式转发而失真的长度/编码头
export function buildClientResponseHeaders(upstreamHeaders) {
  const out = {}
  upstreamHeaders.forEach((value, name) => {
    if (STRIP_RESPONSE.has(name.toLowerCase())) return
    out[name] = value
  })
  return out
}
