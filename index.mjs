import { CATALOG } from "./catalog.mjs"

const PROVIDER = "tokenrhythm"
const ORIGIN = "https://tokenrhythm.studio"
const BASE = `${ORIGIN}/v1`
const KEYS_URL = `${ORIGIN}/account/keys`
const RECHARGE_URL = `${ORIGIN}/account/recharge`
const WALLET_URL = `${ORIGIN}/api/wallet/summary`
const SERVICE = "tokenrhythm"

const FELL_BACK = Symbol.for("magpie.fellBack")
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy")

function makeLogger(input) {
  const appLog = input?.client?.app?.log
  return (level, message) => {
    if (typeof appLog !== "function") return
    void Promise.resolve(appLog({ level, message, service: SERVICE })).catch(() => {})
  }
}

function jsonHeaders(key) {
  return { authorization: `Bearer ${key}`, accept: "application/json" }
}

// GET /v1/models 的响应可能是 OpenAI 的 { data: [...] }、{ models: [...] } 或裸数组，统一取出模型 id
function parseModelIds(json) {
  const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : null
  if (!list) return null
  const ids = new Set()
  for (const item of list) {
    const id = typeof item === "string" ? item : (item?.id ?? item?.model ?? item?.model_id)
    if (typeof id === "string" && id) ids.add(id)
  }
  return ids
}

// 钱包摘要（用户中心 /api/wallet/summary）里的可用余额，单位人民币元
function parseBalance(json) {
  const wallet = json?.data ?? json
  const raw = wallet?.availableBalanceCny ?? wallet?.balanceCny ?? wallet?.available_balance_cny
  if (raw === undefined || raw === null || raw === "") return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

function formatCny(value) {
  return `¥${value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

async function fetchModelIds(key, signal) {
  const res = await fetch(`${BASE}/models`, { headers: jsonHeaders(key), signal })
  if (res.status === 401) {
    throw Object.assign(new Error("TokenRhythm 拒绝了这个 API Key（401），请重新登录。"), { signIn: "expired" })
  }
  if (!res.ok) return { ids: null, status: res.status }
  const ids = parseModelIds(await res.json().catch(() => null))
  return { ids, status: res.status }
}

async function fetchBalance(key) {
  try {
    const res = await fetch(WALLET_URL, { headers: jsonHeaders(key) })
    if (!res.ok) return null
    return parseBalance(await res.json())
  } catch {
    return null
  }
}

// 告诉 magpie 保留默认模型列表，并在账号的模型下面说明原因
function fellBack(models, why) {
  const list = { ...models }
  Object.defineProperty(list, FELL_BACK, { value: true })
  Object.defineProperty(list, FELL_BACK_WHY, { value: why })
  return list
}

async function probeKey(key, signal) {
  try {
    const res = await fetch(`${BASE}/models`, { headers: jsonHeaders(key), signal })
    if (res.ok) return { ok: true }
    if (res.status === 401 || res.status === 403) {
      const body = await res.json().catch(() => null)
      return { ok: false, status: res.status, message: body?.error?.message ?? body?.message ?? "" }
    }
    return { ok: true } // 服务端临时异常不应阻止登录
  } catch (err) {
    if (err?.name === "AbortError") return { ok: false, message: "登录已取消。" }
    return { ok: true } // 网络不通时先保存，真正发请求时再报错
  }
}

export const TokenRhythmAuthPlugin = async (input = {}) => {
  const log = makeLogger(input)
  const magpie = input?.magpie

  return {
    // 声明供应商；models 是插件收录的全部对话模型，provider.models 会按账号再过滤
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "TokenRhythm",
        npm: "@ai-sdk/openai-compatible",
        api: BASE,
        models: structuredClone(CATALOG),
      }
    },

    auth: {
      provider: PROVIDER,
      keysUrl: KEYS_URL,
      methods: [
        {
          type: "api",
          label: "TokenRhythm API Key",
          placeholder: "sk_…",
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "TokenRhythm API Key",
              placeholder: "sk_…",
              validate: (value) =>
                typeof value === "string" && value.trim() ? undefined : "请粘贴 TokenRhythm API Key（在用户中心的 API Keys 页面创建，以 sk_ 开头）。",
            },
          ],
          async authorize(inputs, ctx) {
            const key = typeof inputs?.apiKey === "string" ? inputs.apiKey.trim() : ""
            if (!key) return { type: "failed", error: "没有填写 API Key。" }
            const result = await probeKey(key, ctx?.signal)
            if (result.ok) return { type: "success", key }
            const detail = result.message ? `：${result.message}` : ""
            return { type: "failed", error: `TokenRhythm 拒绝了这个 API Key（HTTP ${result.status ?? "?"}）${detail}` }
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        const key = auth.key
        return {
          baseURL: BASE,
          async fetch(input, init) {
            const headers = new Headers(init?.headers)
            headers.set("authorization", `Bearer ${key}`)
            return fetch(input, { ...init, headers })
          },
        }
      },

      // magpie 自己的钩子：按量计费，尽力读取用户中心钱包余额；读不到就只显示套餐名
      async usage(getAuth) {
        const auth = await getAuth().catch(() => undefined)
        const result = { plan: "按量计费", windows: [] }
        if (auth?.type === "api" && auth.key) {
          const balance = await fetchBalance(auth.key)
          if (balance != null) {
            result.windows.push({ name: "余额", balance, balanceText: formatCny(balance), unit: "CNY" })
          }
        }
        if (magpie?.cardActions) {
          result.actions = [
            { id: "top-up", label: "充值", labels: { en: "Top up", ja: "チャージ", de: "Aufladen" } },
            { id: "keys", label: "API Keys", labels: { en: "API Keys", ja: "APIキー", de: "API-Schlüssel" } },
          ]
        }
        return result
      },

      async action(getAuth, provider, { id } = {}) {
        if (id === "top-up") return { url: RECHARGE_URL }
        if (id === "keys") return { url: KEYS_URL }
        throw new Error(`TokenRhythm 插件没有这个操作：${id}`)
      },
    },

    provider: {
      id: PROVIDER,
      // 向 TokenRhythm 查询这个账号实际可用的模型，只保留插件收录的对话模型
      async models(provider, ctx) {
        const models = provider?.models ?? {}
        const auth = ctx?.auth
        if (auth?.type !== "api" || !auth.key) return models

        let result
        try {
          result = await fetchModelIds(auth.key)
        } catch (err) {
          if (err?.signIn === "expired") throw err
          log("warn", `模型列表获取失败：${err?.message ?? err}`)
          return fellBack(models, "暂时连不上 TokenRhythm，先显示插件的默认模型列表。")
        }
        if (!result.ids) {
          log("warn", `GET /v1/models 返回 HTTP ${result.status}`)
          return fellBack(models, `TokenRhythm 的模型列表暂时不可用（HTTP ${result.status}），先显示默认模型列表。`)
        }

        const picked = {}
        for (const [id, model] of Object.entries(models)) {
          if (!result.ids.has(id)) continue
          // config 钩子里的 free 会被归一化丢掉，magpie 只从 models 钩子返回的模型上读取它
          picked[id] = CATALOG[id]?.free ? { ...model, free: true } : model
        }
        if (Object.keys(picked).length === 0) {
          return fellBack(models, "这个 API Key 目前没有可用的对话模型，请检查 TokenRhythm 用户中心里的模型权限。")
        }
        return picked
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  ORIGIN,
  BASE,
  KEYS_URL,
  RECHARGE_URL,
  WALLET_URL,
  CATALOG,
  parseModelIds,
  parseBalance,
  formatCny,
  fetchModelIds,
  fetchBalance,
  probeKey,
  fellBack,
}
