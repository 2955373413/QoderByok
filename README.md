# QoderByok / opencode-tokenrhythm-auth

- **QoderByok**：本地 BYOK 代理，让 **Qoder CN** 和 **Qoder 国际版** 用上基元律动（[TokenRhythm](https://tokenrhythm.studio)）的按量计费聚合 API，也适用于任意 OpenAI 兼容上游。
- **Magpie / OpenCode 插件**：同一仓库里的供应商插件，把 TokenRhythm 接成 Magpie 供应商。

TokenRhythm 一把 API Key 即可使用 DeepSeek、GLM、Kimi、Qwen、MiniMax、Step、Seed、LongCat 等对话模型，创建地址：<https://tokenrhythm.studio/account/keys>。

---

## 一、QoderByok：Qoder CN / Qoder 国际版代理方案

Qoder CN 的自定义模型只能选固定服务商、不能改 Base URL；Qoder 国际版虽然支持自定义 OpenAI 兼容地址，也可以统一走本地代理来隐藏 Key、做模型映射。QoderByok 是一个本地 Node 服务，提供两种用法：

| 模式 | 适用 | 做法 |
| --- | --- | --- |
| **中转（relay）** | Qoder 国际版、Qoder CLI、任意 OpenAI 兼容客户端 | 把 Base URL 指向 `http://127.0.0.1:8787/v1`，API Key 随便填占位值，代理替换成真正的 TokenRhythm Key 并改写模型名 |
| **MITM 拦截** | Qoder CN IDE（预置服务商不能改 Base URL） | 代理伪装成 Qoder CN IDE 预置服务商的接口域名，解密请求后改写到 TokenRhythm。支持 Qoder CN IDE 的网络代理设置（CONNECT）或 hosts + 443 两种接法 |

两种模式共用同一套规则：**替换鉴权头**、**改写请求体里的 `model`**、**SSE 流式原样透传**、状态码与错误正文原样返回；支持 `/chat/completions`（OpenAI）、`/messages`（Anthropic）、`/responses`、`/models`。

### 快速开始

```bash
npm install                      # 只需要 node-forge
npx qoderbyok init               # 生成 qoderbyok.config.json
# 编辑 qoderbyok.config.json，填写 apiKey（或用环境变量 TOKENRHYTHM_API_KEY）
npx qoderbyok start              # 只启动本地中转与控制台，不改 Qoder 设置
```

### 一键脚本（推荐）

仓库根目录自带四个入口脚本，效果相同，双击或运行即可：

| 脚本 | 作用 |
| --- | --- |
| `on.cmd` / `on.sh` | **一键启用**：生成并信任本地 CA → 把 Qoder 的代理设置切到本地代理（先备份原值）→ 启动服务与 Web 控制台 |
| `pause.cmd` / `pause.sh` | **一键暂停**：停掉服务进程 → 把 Qoder 代理设置恢复为原来的官方配置 → 移除本地 CA |

```bash
# Windows（也可直接双击）
on.cmd          # 或 pause.cmd
# macOS / Linux
./on.sh         # 或 ./pause.sh
```

- `on` 会找到本机的 Qoder CN IDE 与 Qoder 国际版设置文件（`…\AppData\Roaming\QoderCN\User\settings.json` 等），把 `app.configAdvancedProxyMode` 改为 `manual`、`app.configAdvancedProxyURL` 填成本地代理地址，原值备份到 `<dataDir>/backup.json`，`qoderbyok status` 可查看，`pause` 一键还原。
- 重复运行 `on` 不会覆盖最早的原始值；`--no-qoder` 可跳过改 Qoder 设置，`--no-ca` 可跳过信任 CA。
- Qoder 需要重启或重新连接后生效；暂停后 Qoder 完全回到官方配置。

### Web 控制台

`start` / `on` 启动后打开 <http://127.0.0.1:8787/>（只允许本机访问）：

- 顶栏操作区：**服务状态**（运行中/uptime，连接不上变红）、**CA 状态**（`on` 时自动安装并信任，这里实时显示是否已信任）、**重启服务**、**一键恢复官方配置**（还原 Qoder 设置 → 停止服务 → 移除 CA，带确认）
- 状态卡片：上游地址、掩码后的 API Key、默认模型、监听地址；「测试上游」按钮直接验证连通性
- 域名拦截：已拦截（mitm.hosts）与已透传（tunnel 统计）两个列表，透传列表里点「加入拦截」立即生效
- 实时日志：终端日志同步显示，可清空
- 配置表单：在线修改 apiKey、上游地址、默认模型、模型映射、mitm.hosts，保存即写回配置文件
- 接入指引：CA 信任命令、代理地址、hosts 行，一键复制

控制台在同一个端口上提供（路径 `/`、`/__qoderbyok/*`），关掉 `console`（`"console": false`）即可停用。Magpie 的插件页面沙盒不能联网，所以「QoderByok 控制台」页面只负责展示状态并跳转到这里。

### Qoder 国际版（个人版）

Qoder 国际版 0.1.8+ 个人版支持自定义 OpenAI 兼容服务商，直接指向本地中转：

1. `npx qoderbyok start`
2. Qoder：**设置 → 模型 → + 添加 → 自定义服务商 → Custom → OpenAI Compatible**
3. 填写：
   - **Base URL**：`http://127.0.0.1:8787/v1`（不要带 `/chat/completions`）
   - **API Key**：任意占位值，例如 `sk-qoderbyok`
   - **Model ID**：TokenRhythm 模型名，例如 `deepseek-v4.1-flash-1214`；填别的名字会按 `models` 映射表或 `defaultModel` 转换
4. 点 **Validate and Add Model**，校验请求会经代理转发到 TokenRhythm。

### Qoder CN IDE（1.46.x）

Qoder CN IDE 的「添加模型」只支持 7 个预置服务商（阿里云百炼、QwenCloud、智谱、Kimi、MiniMax、DeepSeek、小米 MiMo），只能填 API Key，Base URL 由服务端下发、不可修改；Qoder 内置模型（Auto / Fast 等）走 Qoder 自己的后端，代理拦不到。**只有添加预置服务商模型（BYOK）后，本地 Go 后端（`QoderCN.exe`）发往供应商的请求才能被代理拦截改写。**

Qoder CN IDE 自带网络代理设置（高级设置 → 代理设置模式 / 代理服务器地址），该设置会传给本地 Go 后端，模型请求也会走这个代理，所以用 **HTTP 代理（CONNECT 拦截）** 最省事，不用改 hosts。

#### 方式 A：Qoder CN IDE 网络代理（推荐）

1. 信任本地 CA（首次需要，见下方「信任 CA」）
2. `npx qoderbyok start`（中转端口 8787 同时充当 HTTP 代理）
3. 打开 Qoder CN IDE：**设置 → 高级设置 → 代理设置模式** 选「手动」，**代理服务器地址** 填 `http://127.0.0.1:8787`（重启 IDE 或重新连接后生效）
4. Qoder CN IDE：**设置 → 模型 → + 添加**，选任意预置服务商（如 智谱、Kimi、DeepSeek、MiniMax），模型选任意一个，API Key 填任意占位值（如 `sk-qoderbyok`）
5. 在对话里选刚添加的模型发一条消息，看代理日志：
   - `mitm 拦截 <域名>`：域名在 `mitm.hosts` 里，请求已被改写到 TokenRhythm
   - `tunnel <域名>`：域名不在拦截名单里，被原样透传了；把它加进 `qoderbyok.config.json` 的 `mitm.hosts`，重启 `qoderbyok start` 再试
6. 代理只对 `mitm.hosts` 里的域名做 TLS 解密转发，其他域名（Qoder 登录、模型列表、插件市场、更新等）透明隧道透传，不受影响

> 预置服务商的实际 Base URL 由 Qoder 服务端下发，默认拦截名单已覆盖 7 家服务商的常见官方域名（见 `qoderbyok.config.example.json`），没覆盖到的按第 5 步的日志补上即可。

#### 方式 B：hosts + 443 拦截（备选）

1. 运行 `npx qoderbyok hosts`，把输出的行加入系统 hosts 文件（Windows：`C:\Windows\System32\drivers\etc\hosts`）
2. 信任本地 CA
3. `npx qoderbyok start --mitm`（同时监听 `127.0.0.1:443`）
4. Qoder CN IDE 里添加预置服务商模型，API Key 填占位值

> 注意：hosts 会影响整台机器上访问这些域名的其他程序；不想影响其他程序时用方式 A，或选一个你平时不用的预置服务商。不用时删掉 hosts 里的行即可恢复。
>
> 默认拦截域名见 `qoderbyok.config.example.json` 的 `mitm.hosts`。如果 Qoder CN IDE 实际请求的域名不在列表里，把它加进 `mitm.hosts` 后重新运行 `npx qoderbyok ca`（会自动重签服务器证书）。

#### 信任 CA

`npx qoderbyok ca` 会生成（或复用）本地 CA 并打印命令：

```bash
# Windows（推荐，当前用户信任）
certutil -user -addstore Root "%USERPROFILE%\.qoderbyok\ca.pem"

# macOS
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/.qoderbyok/ca.pem

# Linux
sudo cp ~/.qoderbyok/ca.pem /usr/local/share/ca-certificates/qoderbyok-ca.crt && sudo update-ca-certificates
```

取消信任（Windows）：`certutil -user -delstore Root "QoderByok Local CA"`。CA 私钥在同目录的 `ca-key.pem`，不要外传。

### 模型映射

代理收到请求里的 `model` 后按这个顺序决定发给 TokenRhythm 的模型：

1. `models` 别名表里有 → 用表里的值（例如 `"deepseek-chat": "glm-5.1"`）
2. 本身就是 TokenRhythm 模型 ID（见 `catalog.mjs`）→ 保持不变
3. 否则用 `defaultModel`（默认 `deepseek-v4.1-flash-1214`）
4. `defaultModel` 为空 → 原样透传

所以 Qoder 预置服务商里不管选什么模型名，都会落到你指定的 TokenRhythm 模型；想按名字细分时在 `models` 里加映射即可。`npx qoderbyok models` 可列出全部 TokenRhythm 对话模型。

### 配置

`qoderbyok.config.json`（查找顺序：`--config` 指定 > 当前目录 > `~/.qoderbyok/config.json`），模板见 `qoderbyok.config.example.json`：

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `upstream` | 上游 Base URL（OpenAI 兼容） | `https://tokenrhythm.studio/v1` |
| `apiKey` | 上游 API Key，可用环境变量 `TOKENRHYTHM_API_KEY` / `QODERBYOK_API_KEY` 覆盖 | 空 |
| `host` / `port` | 本地中转监听地址 / 端口 | `127.0.0.1` / `8787` |
| `defaultModel` | 未匹配到模型时使用的 TokenRhythm 模型 | `deepseek-v4.1-flash-1214` |
| `models` | 模型别名表 `{ "请求名": "TokenRhythm 模型 ID" }` | `{}` |
| `mitm.enabled` | 是否随 `start` 启动 443 拦截（等价 `start --mitm`） | `false` |
| `mitm.port` | 443 拦截服务端口 | `443` |
| `mitm.hosts` | 拦截（TLS 解密）的域名列表 | 见示例文件 |
| `dataDir` | CA 与证书保存目录 | `~/.qoderbyok` |

其他环境变量：`QODERBYOK_UPSTREAM`、`QODERBYOK_PORT`、`QODERBYOK_DEFAULT_MODEL`。

### 命令

```bash
qoderbyok init [--force]       # 生成 qoderbyok.config.json
qoderbyok start [--mitm]       # 启动中转（+ 443 拦截）；--port / --host / --config 可覆盖
qoderbyok ca                   # 生成并打印 CA 路径与信任命令
qoderbyok hosts                # 打印 hosts 需要添加的行
qoderbyok models               # 列出 TokenRhythm 对话模型
qoderbyok help
```

### 注意事项

- 代理只影响发往 `mitm.hosts` 域名或 `http://127.0.0.1:8787` 的请求；Qoder 内置模型、QBot 等云端任务走 Qoder 自己的后端，代理管不到。
- Qoder 界面里显示的仍是预置服务商的模型名，实际跑的是映射后的 TokenRhythm 模型，上下文/视觉/思考等能力标签以 Qoder 预设为准，尽量选能力接近的预置模型。
- 修改客户端流量可能违反 Qoder 的用户协议，且 Qoder 更新后域名或协议可能变化；请自行评估风险。

---

## 二、Magpie / OpenCode 插件

Magpie / OpenCode 供应商插件：接入基元律动（[TokenRhythm](https://tokenrhythm.studio)）的按量计费聚合 API。

### 功能

- **登录**：API Key（以 `sk_` 开头），在用户中心的 API Keys 页面创建：<https://tokenrhythm.studio/account/keys>。登录时插件会调用 `GET /v1/models` 校验 Key，填错会当场提示原因。
- **模型列表按账号过滤**：每个账号登录后，插件用该账号的 Key 请求 `https://tokenrhythm.studio/v1/models`，只保留插件收录且这个 Key 可用的对话模型。拉取失败时回退到默认列表并在账号下方说明原因；Key 失效（HTTP 401）会把账号标记为需要重新登录。
- **协议**：OpenAI Chat Completions（`@ai-sdk/openai-compatible`），基地址 `https://tokenrhythm.studio/v1`。TokenRhythm 的对话模型都支持该协议。
- **用量卡片**：显示套餐「按量计费」；并尽力通过用户中心钱包接口读取可用余额，显示为「余额 ¥x.xx」。该接口不是 TokenRhythm 公开的 API，如果 API Key 无权读取，就只显示套餐名，不影响聊天。
- **卡片操作**（Magpie v0.1.5169+）：`充值` 打开 <https://tokenrhythm.studio/account/recharge>，`API Keys` 打开 <https://tokenrhythm.studio/account/keys>。
- 不支持每日签到（TokenRhythm 没有签到活动）。

### 安装

```bash
# 本地文件夹（本仓库）
magpie plugin add ./tokenrhythm

# 发布到 npm 后
magpie plugin add opencode-tokenrhythm-auth

# GitHub（仓库打了 magpie-plugin topic 后）
magpie plugin add github:2955373413/QoderByok
```

在 Magpie 应用里：打开 **插件 → 添加插件**，填入文件夹路径或包名，然后在这个供应商那一行登录。

OpenCode：本包是 OpenCode v1 形式的插件，也可以直接加入 OpenCode；`usage`、`action`、`provider.models` 等 Magpie 专属钩子会被 OpenCode 忽略。

### 登录

```bash
magpie plugin login tokenrhythm
```

按提示粘贴 API Key。之后可以这样确认：

```bash
magpie plugin                      # 查看插件
magpie providers                   # 查看账号与模型数量
magpie quota                       # 查看套餐、余额与卡片操作
magpie provider test tokenrhythm   # 发一个很小的请求测试
```

### 使用

在 agent 里用 `tokenrhythm/<模型 ID>` 指代模型，例如：

```bash
magpie codex tokenrhythm/deepseek-v4.1-flash-1214
```

或在 Magpie 应用里直接选择 TokenRhythm 下的模型。

模型的上下文长度、最大输出、工具调用、推理强度（variants）、输入模态、是否免费来自官网模型页 <https://tokenrhythm.studio/models>，由脚本生成到 `catalog.mjs`。官网新增或下线模型后同步一次：

```bash
node scripts/sync-catalog.mjs
```

同步后重新加载插件（应用里把插件关掉再打开；终端命令每次都按当前内容加载）。

### 控制台页面（Magpie 窗口）

插件在 Magpie 侧边栏的「插件」分组里提供 **QoderByok 控制台** 页面：显示 TokenRhythm 供应商是否已登录、今日调用/Token/费用，并可跳转到本地 Web 控制台（`qoderbyok start` 的 http://127.0.0.1:8787/）查看域名拦截、实时日志并修改配置。Magpie 的插件页面沙盒不能直接访问网络，所以跳转由页面完成。

### 登录信息保存在哪里

由 Magpie 保存在它配置目录的 `plugin-auth.json`（`~/.config/magpie/plugin-auth.json`），插件本身不另存密钥。多个 API Key 可以登录多次，账号名显示为 `API key …` 加 Key 末四位。

---

## 目录结构

| 文件 | 作用 |
| --- | --- |
| `index.mjs` | Magpie/OpenCode 插件入口：`config`、`auth`（`authorize` / `loader` / `usage` / `action`）、`provider.models` |
| `catalog.mjs` | 自动生成的 TokenRhythm 对话模型目录（插件和代理共用） |
| `bin/qoderbyok.mjs` | QoderByok 命令行入口（`init` / `on` / `pause` / `status` / `start` / `ca` / `hosts` / `models`） |
| `on.cmd`、`on.sh`、`pause.cmd`、`pause.sh` | 一键启用 / 一键暂停入口脚本 |
| `console/` | Web 控制台页面（状态、域名拦截、实时日志、配置表单、上游测试） |
| `page/` | Magpie 窗口里的「QoderByok 控制台」页面（跳转到本地控制台，展示 TokenRhythm 供应商与今日用量） |
| `proxy/config.mjs` | 配置加载（文件 + 环境变量） |
| `proxy/rewrite.mjs` | 模型解析、请求/响应头改写 |
| `proxy/relay.mjs` | 转发核心：HTTP 中转 + CONNECT 代理 + HTTPS MITM（与控制台同端口） |
| `proxy/console.mjs` | 控制台后端：状态 / 日志 / 配置保存 / 上游测试 API |
| `proxy/logbus.mjs` | 内存日志环形缓冲 |
| `proxy/certs.mjs` | 本地 CA 与服务器证书生成（node-forge） |
| `proxy/qoder.mjs` | Qoder settings.json 的代理备份/恢复、CA 信任检查 |
| `qoderbyok.config.example.json` | 代理配置示例 |
| `scripts/sync-catalog.mjs` | 从官网模型页重新生成 `catalog.mjs` |
| `test/plugin.test.mjs`、`test/proxy.test.mjs`、`test/console.test.mjs`、`test/qoder.test.mjs` | 单元测试与集成测试 |

## 开发与测试

```bash
node --test
```

在沙箱里用 Magpie 验证插件（不会碰到你正在用的 Magpie）：

```bash
sb=$(mktemp -d)
m() { env HOME=$sb USERPROFILE=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }
m plugin add ./tokenrhythm </dev/null
m plugin --json        # 插件列出的内容：方式、模型、加载错误
m plugin login tokenrhythm
m provider test tokenrhythm
m quota
```

## 发布

1. 修改 `package.json` 的版本号后 `npm publish`。包名 `opencode-tokenrhythm-auth`，提供 `qoderbyok` 命令；keywords 已包含 `opencode`、`opencode-plugin`、`magpie`、`magpie-plugin`、`qoder`、`qoderbyok`。
2. 推到 GitHub，在仓库的 Topics 里加上 `magpie-plugin`，几分钟后会出现在 Magpie 的 **插件 → 发现 → 非官方插件 · GitHub**（Magpie 不审阅第三方插件）。
3. 仓库里不需要构建，`index.mjs`、`catalog.mjs`、`bin/`、`proxy/` 提交进仓库即可使用。

## 许可

MIT
