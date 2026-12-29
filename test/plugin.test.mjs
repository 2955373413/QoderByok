import assert from "node:assert/strict"
import { test } from "node:test"
import { TokenRhythmAuthPlugin, _internal } from "../index.mjs"

const { CATALOG, BASE, KEYS_URL, RECHARGE_URL, WALLET_URL, parseModelIds, parseBalance, formatCny } = _internal

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

async function withFetch(handler, fn) {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => handler(String(input), init)
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

const apiAuth = { type: "api", key: "sk_test_123" }
const plugin = (extra = {}) => TokenRhythmAuthPlugin({ client: { app: { log: () => Promise.resolve() } }, ...extra })

test("catalog：每个对话模型都有合法的基础字段", () => {
  const entries = Object.entries(CATALOG)
  assert.ok(entries.length > 0)
  for (const [id, model] of entries) {
    assert.equal(typeof id, "string")
    assert.ok(model.name, `${id} 缺少 name`)
    assert.ok(model.limit.context > 0, `${id} 缺少 context`)
    assert.ok(model.limit.output > 0, `${id} 缺少 output`)
    assert.ok(model.modalities.input.includes("text"), `${id} 缺少 text 输入`)
    assert.deepEqual(model.modalities.output, ["text"])
    if (model.variants) {
      for (const effort of Object.keys(model.variants)) {
        assert.ok(["low", "medium", "high", "xhigh", "max"].includes(effort), `${id} 的推理强度 ${effort} 不在已知取值里`)
      }
    }
  }
})

test("catalog：已知模型的关键元数据", () => {
  assert.equal(CATALOG["deepseek-v4.1-flash-1214"].limit.context, 1000000)
  assert.equal(CATALOG["deepseek-v4.1-flash-1214"].tool_call, true)
  assert.deepEqual(Object.keys(CATALOG["deepseek-v4.1-flash-1214"].variants), ["low", "high", "max"])
  assert.equal(CATALOG["glm-5.3-flash"].limit.output, 65536) // 页面上最大输出为空，回退到默认值
  assert.equal(CATALOG["xing4.1-preview"].free, true)
  assert.equal(CATALOG["glm-5.1"].free, undefined)
})

test("parseModelIds：兼容多种 /v1/models 响应形状", () => {
  assert.deepEqual([...parseModelIds({ data: [{ id: "a" }, { id: "b" }] })], ["a", "b"])
  assert.deepEqual([...parseModelIds({ models: [{ model: "c" }, "d"] })], ["c", "d"])
  assert.deepEqual([...parseModelIds([{ model_id: "e" }])], ["e"])
  assert.equal(parseModelIds({ unexpected: true }), null)
  assert.equal(parseModelIds(null), null)
  assert.deepEqual([...parseModelIds({ data: [{ id: "" }, { name: "no-id" }] })], [])
})

test("parseBalance：解析钱包摘要里的可用余额", () => {
  assert.equal(parseBalance({ data: { availableBalanceCny: "12.34" } }), 12.34)
  assert.equal(parseBalance({ availableBalanceCny: 0 }), 0)
  assert.equal(parseBalance({ data: { balanceCny: "8.5" } }), 8.5)
  assert.equal(parseBalance({ data: {} }), null)
  assert.equal(parseBalance(null), null)
  assert.equal(parseBalance({ data: { availableBalanceCny: "abc" } }), null)
})

test("formatCny：人民币两位小数", () => {
  assert.equal(formatCny(12.5), "¥12.50")
  assert.equal(formatCny(1234.567), "¥1,234.57")
  assert.equal(formatCny(0), "¥0.00")
})

test("config 钩子：声明供应商与模型，不覆盖用户已有配置", async () => {
  const hooks = await plugin()
  const cfg = {}
  await hooks.config(cfg)
  const provider = cfg.provider.tokenrhythm
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.equal(provider.api, BASE)
  assert.deepEqual(Object.keys(provider.models), Object.keys(CATALOG))

  const custom = { provider: { tokenrhythm: { name: "Mine" } } }
  await hooks.config(custom)
  assert.equal(custom.provider.tokenrhythm.name, "Mine")
})

test("loader：注入 Bearer 并保留原有请求参数", async () => {
  const hooks = await plugin()
  const loader = await hooks.auth.loader(async () => apiAuth)
  assert.equal(loader.baseURL, BASE)

  let seen
  await withFetch(
    async (url, init) => {
      seen = { url, init }
      return jsonResponse({ ok: true })
    },
    () => loader.fetch(`${BASE}/chat/completions`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
  )
  assert.equal(seen.url, `${BASE}/chat/completions`)
  assert.equal(seen.init.method, "POST")
  assert.equal(seen.init.body, "{}")
  assert.equal(seen.init.headers.get("authorization"), "Bearer sk_test_123")
  assert.equal(seen.init.headers.get("content-type"), "application/json")
})

test("loader：未登录时返回空对象", async () => {
  const hooks = await plugin()
  assert.deepEqual(await hooks.auth.loader(async () => undefined), {})
})

test("authorize：校验 API Key", async () => {
  const method = (await plugin()).auth.methods[0]
  assert.equal(method.type, "api")
  assert.ok(method.prompts.some((p) => p.key === "apiKey" && p.type === "password"))
  assert.equal(method.prompts[0].validate("  "), "请粘贴 TokenRhythm API Key（在用户中心的 API Keys 页面创建，以 sk_ 开头）。")
  assert.equal(method.prompts[0].validate("sk_abc"), undefined)

  assert.deepEqual(await method.authorize({}), { type: "failed", error: "没有填写 API Key。" })

  const ok = await withFetch(
    async (url, init) => {
      assert.equal(url, `${BASE}/models`)
      assert.equal(init.headers.authorization, "Bearer sk_good")
      return jsonResponse({ data: [] })
    },
    () => method.authorize({ apiKey: "  sk_good  " }),
  )
  assert.deepEqual(ok, { type: "success", key: "sk_good" })

  const denied = await withFetch(
    () => jsonResponse({ error: { message: "未认证或登录已过期" } }, 401),
    () => method.authorize({ apiKey: "sk_bad" }),
  )
  assert.equal(denied.type, "failed")
  assert.match(denied.error, /HTTP 401/)
  assert.match(denied.error, /未认证或登录已过期/)

  const offline = await withFetch(
    async () => {
      throw new TypeError("fetch failed")
    },
    () => method.authorize({ apiKey: "sk_any" }),
  )
  assert.deepEqual(offline, { type: "success", key: "sk_any" })
})

test("usage：读取到余额时显示余额窗口", async () => {
  const hooks = await plugin()
  const usage = await withFetch(
    async (url, init) => {
      assert.equal(url, WALLET_URL)
      assert.equal(init.headers.authorization, "Bearer sk_test_123")
      return jsonResponse({ data: { availableBalanceCny: "12.3" } })
    },
    () => hooks.auth.usage(async () => apiAuth),
  )
  assert.equal(usage.plan, "按量计费")
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].balance, 12.3)
  assert.equal(usage.windows[0].balanceText, "¥12.30")
  assert.equal(usage.actions, undefined)
})

test("usage：读不到余额时仍返回套餐名，不报错", async () => {
  const hooks = await plugin()
  const usage = await withFetch(
    () => jsonResponse({ code: "UNAUTHORIZED", message: "未认证或登录已过期" }, 401),
    () => hooks.auth.usage(async () => apiAuth),
  )
  assert.deepEqual(usage, { plan: "按量计费", windows: [] })
})

test("usage：新版 magpie 才列出卡片操作", async () => {
  const hooks = await plugin({ magpie: { cardActions: true } })
  const usage = await withFetch(
    () => jsonResponse({}, 500),
    () => hooks.auth.usage(async () => apiAuth),
  )
  assert.deepEqual(
    usage.actions.map((a) => a.id),
    ["top-up", "keys"],
  )
})

test("action：返回充值页与 API Key 页地址", async () => {
  const hooks = await plugin()
  assert.deepEqual(await hooks.auth.action(async () => apiAuth, {}, { id: "top-up" }), { url: RECHARGE_URL })
  assert.deepEqual(await hooks.auth.action(async () => apiAuth, {}, { id: "keys" }), { url: KEYS_URL })
  await assert.rejects(() => hooks.auth.action(async () => apiAuth, {}, { id: "nope" }), /没有这个操作/)
})

test("provider.models：只保留账号实际可用的对话模型", async () => {
  const hooks = await plugin()
  const provider = { models: { "glm-5.1": { id: "glm-5.1" }, "kimi-k2.6": { id: "kimi-k2.6" } } }
  const result = await withFetch(
    async (url, init) => {
      assert.equal(url, `${BASE}/models`)
      assert.equal(init.headers.authorization, "Bearer sk_test_123")
      return jsonResponse({ data: [{ id: "glm-5.1" }, { id: "bge-m3" }, { id: "wan3.0-video" }] })
    },
    () => hooks.provider.models(provider, { auth: apiAuth }),
  )
  assert.deepEqual(Object.keys(result), ["glm-5.1"])
})

test("provider.models：免费模型在返回的模型上标出 free", async () => {
  const hooks = await plugin()
  const provider = { models: { "xing4.1-preview": { id: "xing4.1-preview" }, "glm-5.1": { id: "glm-5.1" } } }
  const result = await withFetch(
    () => jsonResponse({ data: [{ id: "xing4.1-preview" }, { id: "glm-5.1" }] }),
    () => hooks.provider.models(provider, { auth: apiAuth }),
  )
  assert.equal(result["xing4.1-preview"].free, true)
  assert.equal(result["glm-5.1"].free, undefined)
})

test("provider.models：401 抛出 signIn expired", async () => {
  const hooks = await plugin()
  const provider = { models: { "glm-5.1": { id: "glm-5.1" } } }
  await withFetch(
    () => jsonResponse({ code: "UNAUTHORIZED" }, 401),
    async () => {
      await assert.rejects(
        () => hooks.provider.models(provider, { auth: apiAuth }),
        (err) => err.signIn === "expired",
      )
    },
  )
})

test("provider.models：服务端异常或网络失败时回退到默认列表并说明原因", async () => {
  const hooks = await plugin()
  const models = { "glm-5.1": { id: "glm-5.1" } }

  for (const handler of [
    () => jsonResponse({ code: "SERVICE_BUSY" }, 503),
    async () => {
      throw new TypeError("fetch failed")
    },
  ]) {
    const result = await withFetch(handler, () => hooks.provider.models({ models }, { auth: apiAuth }))
    assert.deepEqual(result, models)
    assert.equal(result[Symbol.for("magpie.fellBack")], true)
    assert.equal(typeof result[Symbol.for("magpie.fellBackWhy")], "string")
  }
})

test("provider.models：账号没有可用对话模型时回退并说明原因", async () => {
  const hooks = await plugin()
  const models = { "glm-5.1": { id: "glm-5.1" } }
  const result = await withFetch(
    () => jsonResponse({ data: [{ id: "bge-m3" }] }),
    () => hooks.provider.models({ models }, { auth: apiAuth }),
  )
  assert.deepEqual(result, models)
  assert.equal(result[Symbol.for("magpie.fellBack")], true)
  assert.match(result[Symbol.for("magpie.fellBackWhy")], /没有可用的对话模型/)
})

test("provider.models：未登录时原样返回", async () => {
  const hooks = await plugin()
  const models = { "glm-5.1": { id: "glm-5.1" } }
  assert.equal(await hooks.provider.models({ models }, { auth: undefined }), models)
  assert.equal(await hooks.provider.models({ models }), models)
})
