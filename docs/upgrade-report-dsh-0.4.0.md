# DSH 0.4.0 升级适配调研报告

> **性质：只读调研。** 本次没有改动任何插件代码、没有改 profile、没有发包、没有装任何东西。
> 文中所有"兼容/不兼容"的判断，除标注「实测」者外，均来自对 0.4.0-rc.1 安装目录源码的逐项核对。

- 调研日期：2026-12-30
- 运行时 DSH：`0.4.0-rc.1`
- 本插件：`@anicomig/dsh-workspace-gate@0.3.1`

---

## 一、版本现状

### 1.1 本插件

| 项 | 值 |
|---|---|
| npm 包名 | `@anicomig/dsh-workspace-gate` |
| 版本 | **0.3.1**（仓库 `package.json` 与 profile 实际安装一致） |
| 安装形态 | npm 包（`node_modules/@anicomig/dsh-workspace-gate` 的 `LinkType` 为空，不是 `Junction`） |
| `dsh.id` | `dsh-workspace-gate`（bundle 标识，**不能**跟着包名改） |
| `engines.dsh` | `>=0.3.0-rc.1 <0.4.0-0` |
| 仓库 | `Anicomig/dsh-workspace-gate`，分支 `main`，HEAD `ac782c4` |
| 未提交改动 | `.gitignore`、`AGENTS.md`（与本次调研无关，未触碰） |

### 1.2 运行时

| 项 | 值 |
|---|---|
| DSH 版本 | **0.4.0-rc.1**（`cordis_inspect` → `Runtime.getVersion`） |
| 安装目录 | `F:\Users\Anicomig\npm-stack\global\node_modules\@deepseek-ai\dsh` |
| profile | `web`（插件位于 `C:\Users\Anicomig\.dsh\profiles\web\node_modules\@anicomig\`） |
| 升级指南索引 | `docs/upgrade-guide/README.md`，目录覆盖到 `v0.4.0-alpha.3` |

### 1.3 当前状态：被拒，且**完全未加载**

`plugin_manager list_bundles` 里该 bundle 的记录：

```json
{"name":"@anicomig/dsh-workspace-gate","version":"0.3.1","installed":true,
 "error":{"code":"incompatible-version","incompatible":[{
   "name":"@anicomig/dsh-workspace-gate","version":"0.3.1","runtimeVersion":"0.4.0-rc.1",
   "requirements":{"engines.dsh":">=0.3.0-rc.1 <0.4.0-0"}}]},
 "rows":[]}
```

`rows: []` = 该 bundle 的插件行**一条都没进运行时**。实测佐证：

- `Tool.listTools` 里**没有** `workspace_gate`；
- `GET http://127.0.0.1:3080/workspace-gate/state` → **404**；
- `/workspace-gate/state`、`/workspace-gate/*` 路由与 `workspace_gate` 工具都不存在。

> 同 profile 里另有两个插件同样被拒，可作旁证：
> `dsh-minimax-image`（`>=0.2.0-rc.1 <0.4.0-0`）、`dsh-comfyui`（`>=0.1.2-alpha.4 <0.3.0-0`）。
> 三者的拒绝原因完全同构——**都是 `engines.dsh` 的上限把 0.4 排除了**。

---

## 二、结论速览

| 结论 | 内容 |
|---|---|
| **核心机制仍然成立** | 工具门控（`agent.ctx.tools.restrict`）、提示词段遮蔽（agent 作用域同名空文本段）、插件清单读取、HTTP 路由、客户端面板——**逐项核对下来在 0.4.0-rc.1 上都还能用**。 |
| **必须改 2 处** | ① `engines.dsh` 版本范围（含一个容易踩空的 SemVer 预发布陷阱）；② `Workspace.path` 已被移除，两处读取失效。 |
| **失效形态是静默的** | `Workspace.path` 消失后不报错、不崩溃，只是"界面上工作区列表变空"和"某条兜底路径不再生效"——正是本仓库 AGENTS.md 里点名的「静默失效是最危险的失败形态」。 |
| **不能靠版本豁免糊过去** | 豁免只能让插件被加载，`Workspace.path` 依然是 `undefined`，等于"加载了但半个功能默默失灵"，比明确拒绝更难排查。 |

---

## 三、API 逐项核对

| # | 插件用法 | 位置 | 0.4.0-rc.1 现状 | 结论 |
|---|---|---|---|---|
| 1 | `ctx.on('agent/created', ...)` | `index.js:765` | 事件改为经 `scopeTarget(agent, agent)` 在 agent 作用域分发（`dsh-agent/src/index.ts:528`）。但 `scopeTarget` 的过滤器对**未打作用域标签**的监听器一律放行（`dsh-scope/src/index.ts:173-181`），本插件是根级插件 → 照常收到 | ✅ |
| 2 | `ctx.on('agent/disposed', ...)` | `index.js:770` | 同一 carrier 分发，同上 | ✅ |
| 3 | `agent.ctx` | `index.js:683` | 仍存在，且是 `createScope(loopCtx, this)` 产生的**带作用域上下文**（`dsh-agent-loop/src/agent.ts:146`），`scopeOf(agent.ctx) === agent` | ✅ |
| 4 | `scope.tools.restrict({ deny: [name] })` | `index.js:707` | `deny` 仍接受任意名字（**只有 `allow` 会被校验**）；但新增硬要求：必须在带作用域上下文里调用，否则抛 `tools.restrict() requires a scoped context (agent.ctx)`。插件用的正是官方同款写法（`dsh-timeline/src/guidance.ts:167`、`dsh-exec-host-policy/src/switching.ts:47` 都是 `agent.ctx.tools.restrict`） | ✅ |
| 5 | `scope.get('systemPrompt').section({ name, order: 0, text: '' })` | `index.js:723` | 「同名段近作用域覆盖全局」规则未变（`dsh-system-prompt/src/index.ts:738-749`：全局层先写入、近作用域层后写入并覆盖）。agent 作用域的空文本段仍能顶掉全局段 → 遮蔽机制成立 | ✅ |
| 6 | `systemPrompt.assemble({ scope })` | `index.js:324` | 签名与返回形状未变：`{ sections: AssembledSection[], tools: ToolSchema[] }`；`ToolSchema` 仍是 `{ name, description, parameters, deferLoading? }` | ✅ |
| 7 | `ctx.tools.register({...})` | `index.js:986` | `ToolDefinition` 字段名未变（`name` / `description` / `parameters` / `output` / `deferLoading` / `execute`） | ✅ |
| 8 | `ctx.get('pluginManager').listPlugins()` / `.listBundles()` | `index.js:351-355` | 两个方法都还在，返回结构不变（`moduleName` / `entryId` / `patchId` / `rows` / `availability` / `official`） | ✅ |
| 9 | `ctx.get('agentPresets').list()` / `.remoteExportList()` / `.acquireScope(id)` | `index.js:506-510,1046-1047` | 三个都还在；`acquireScope()` 仍返回 `{ key: ScopeKey } & AsyncDisposable` | ✅ |
| 10 | `ctx.get('workingDirectory').get(session)` | `index.js:255` | 服务名与 `get(session)` 签名未变 | ✅ |
| 11 | `ctx.get('workspaceRegistry')` + **`ws.path`** | `index.js:269,273,802-808` | **`Workspace.path` 已移除**（0.4.0 起工作区持有一个 environment，目录在 `registry.environments.mainDirectory(ws.defaultEnvironmentId)`）。`WorkspaceEntity` 上已无 `path` getter | ❌ **两处失效** |
| 12 | `ctx.inject(['webServer'])` + `webServer.register({ kind:'prefix', path, auth, handler })` | `index.js:967-981` | 服务键 `webServer` 与 `WebRoute` 契约（`kind` / `path` / `handler` / `auth`）均未变 | ✅ |
| 13 | `ctx.provide('workspaceGate', { state, handle })` | `index.js:1189` | cordis `provide` 契约未变 | ✅ |
| 14 | `ctx.slots.inject('plugins.tab', ...)` | `client.js:1301` | slot 契约未变：`'plugins.tab': { kind: 'list', scope: 'root' }` | ✅ |
| 15 | `ctx.inject(['locale'])` + `locale.register(ns, dict)` / `locale.bind(ns)` | `client.js:1286-1290` | 均未变 | ✅ |
| 16 | `window.__ModuleLoader__.load({ id })` | `client.js:17` | 未变；未注册仍报 `loaded without registering "<id>"` | ✅ |
| 17 | `ctx.on(evt, cb)` 布尔 `prepend` 简写 | — | 本插件所有 `ctx.on` 都只传两个参数，未使用该简写 | ✅ 不适用 |

---

## 四、升级指南适用性

### 4.1 用到的指南

| 指南 | 影响 |
|---|---|
| `v0.4.0-alpha.1/workspace-environment` | **唯一真正影响本插件的指南**。工作区存储域升到 v3，工作区不再记目录而是拥有 environment；`Workspace.path` 与 `Workspace.status()` 被移除；目录改读 `ctx.workspaceRegistry.environments.mainDirectory(id)`；「按目录找工作区」改用 `registry.resolveByPath(path)`（0.4.0 起多个工作区可共享同一主目录）。 |
| `v0.4.0-alpha.1/agent-carrier` | 本插件**未** import `agentCarrier`，无需迁移。但顺带据此确认了两件事：① 根级（未打标签）监听器仍会收到 agent 作用域分发的事件；② `agent/created` 的 payload 形状 `{ agent, source, signal? }` 未变（插件 `payload?.agent ?? payload` 的写法仍然成立）。 |

### 4.2 核对后跳过的指南（附原因）

- `v0.4.0-alpha.1/cordis-associate-colon`：关联服务键改用 `:`。本插件用的 `workspaceRegistry` / `workingDirectory` / `systemPrompt` / `pluginManager` / `agentPresets` 都是普通服务名，不是 `a.b` 形式的关联键 → 不受影响。
- `v0.4.0-alpha.1/cordis-event-options`：`ctx.on/once` 不再收布尔 `prepend`。本插件未使用 → 不受影响。
- `v0.4.0-alpha.1/` 其余条目（`auxiliary-models`、`compaction-pressure-trigger`、`job-registry-detach`、`new-file-preview-removal`、`pi-ai-1-11-model-catalog`、`subagent-parent-options`、`workspace-client-environments`、`workspace-identity-by-id`）：与本插件用到的面无交集。
- `v0.4.0-alpha.2/` 全部 16 条：`agent-loop-create`（本插件不用 `ctx.agentLoop.create`）、`cordis-std-timer`（不用 timer）、`forge-service-domains`、`session-search-*`、`workspace-session-stop-session-ids`、`transcript-width-variables` 等——均无交集。
- `v0.4.0-alpha.3/llm-type-map-declarations`：本插件不声明任何 LLM 映射表条目 → 不受影响。
- `v0.3.0-rc.1` ~ `v0.3.0-rc.4`：插件 v0.3.1 已按 DSH 0.3.0 适配完毕（`engines.dsh` 下界即 `0.3.0-rc.1`），这些指南在 v0.3.0 适配时已消化。

### 4.3 覆盖盲区（需留意）

目标版本 `0.4.0-rc.1` 之前只有 `v0.4.0-alpha.3` 这一层指南目录——**从 `alpha.3` 到 `rc.1` 之间没有独立的指南目录**。
按 `upgrading.md` 的规则，目标为预发布版本时本应额外检查 `upgrade-guide/v0.4.0-rc.1/`，但该目录在本机安装中不存在。因此 **alpha.3 → rc.1 之间若有变更，本次调研无从通过指南发现**，只能靠逐项核对源码兜底（第三节即为此而做）。

---

## 五、必须处理的两个问题

### 5.1 `engines.dsh`：一个容易踩空的 SemVer 预发布陷阱

`dsh-version.md` 的要求是「用运行版本做下界，预发布后缀原样带上」。但若想把支持范围同时覆盖 0.3.x 与 0.4.x，**光放宽上限是不够的**。

node-semver 的预发布规则：带预发布标签的版本，只有当范围中存在**同 `[major, minor, patch]` 元组**且带预发布标签的比较器时才被接受。
`0.4.0-rc.1` 的元组是 `(0,4,0)`，而 `>=0.3.0-rc.1` 的元组是 `(0,3,0)`——两者对不上。

**实测**（node `semver`，`DSH` 安装目录自带的 semver）：

| 候选范围 | 0.3.0-rc.1 | 0.3.9 | 0.4.0-rc.1 | 0.4.0-rc.2 | 0.4.0 | 0.4.9 | 0.5.0 |
|---|---|---|---|---|---|---|---|
| `>=0.3.0-rc.1 <0.4.0-0`（现状） | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `>=0.3.0-rc.1 <0.5.0-0`（**天真改法**） | ✅ | ✅ | **❌** | ❌ | ✅ | ✅ | ❌ |
| `>=0.4.0-rc.1 <0.5.0-0` | ❌ | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ |
| `>=0.3.0-rc.1 <0.4.0-0 \|\| >=0.4.0-rc.1 <0.5.0-0` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |

> ⚠️ 第二行是最大的坑：**只把上限从 `0.4.0-0` 放宽到 `0.5.0-0`，在 0.4.0 正式版上能过，在当前的 0.4.0-rc.1 上依然被拒**——
> 而且正式版能过会让人误以为"改好了"，直到下一次 rc 才暴露。

**建议取值**：

- 同时支持 0.3.x 与 0.4.x：`">=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0"`
- 只支持 0.4.x：`">=0.4.0-rc.1 <0.5.0-0"`
- **不要**用 `^0.4.0`（会拒 `0.4.0-rc.1`）

### 5.2 `Workspace.path` 已被移除（两处）

| 位置 | 现在的代码 | 0.4.0 的实际行为 |
|---|---|---|
| `index.js:269-275`（`agentCwd()` 的兜底反查） | `if (typeof ws.path === 'string' && ws.path) return ws.path;` | `ws.path` 为 `undefined` → 该分支永不命中 → 兜底返回空串 → 该 agent 走 fail-open（不干预） |
| `index.js:802-813`（`state()` 的工作区清单） | `const key = normalizeDir(ws?.path); if (!key) continue;` | `normalizeDir(undefined)` 得空串 → `continue` → **界面上「DSH 工作区」列表整个变空**（只剩手工配置过的目录） |

**正确改法**（0.4.0 口径）：

```js
// 取工作区的主目录
const dir = registry.environments.mainDirectory(ws.defaultEnvironmentId)
// 反过来「某目录属于哪个工作区」
const ws = registry.resolveByPath(dir)
```

`registry.list()`、`registry.create(path)`、`registry.resolveByPath(path)`、`registry.environments.mainDirectory(id)` 在 0.4.0 都还在（`dsh-workspace/src/index.ts:513 / 968`、`src/environments.ts:163`）。

> 若打算**同时**支持 0.3.x 与 0.4.x，建议抽一个 `workspaceDir(ws, registry)` 辅助函数：
> 有 `defaultEnvironmentId` 就走 `environments.mainDirectory(...)`，否则回退旧的 `ws.path`。这样一份代码两边都能跑。

---

## 六、建议方案

### 方案 A —— 最小适配（推荐先落地）

**目标**：让插件在 0.4.0-rc.1 上重新跑起来，改动面小、可快速验证。

| 步骤 | 内容 | 文件 |
|---|---|---|
| A1 | 改 `engines.dsh` 为 `">=0.3.0-rc.1 <0.4.0-0 \|\| >=0.4.0-rc.1 <0.5.0-0"` | `package.json` |
| A2 | 抽 `workspaceDir(ws, registry)`：`ws.defaultEnvironmentId` 存在 → `registry.environments.mainDirectory(...)`，否则回退 `ws.path` | `index.js` |
| A3 | `agentCwd()` 的兜底反查：先试 `registry.resolveByPath(cwd)`，再用 `sessionIds` 反查 | `index.js` |
| A4 | `state()` 的工作区清单改用 `workspaceDir(...)` 取目录 | `index.js` |
| A5 | 补测试：`workspaceDir()` 的新旧两种分支；`packaging.test.mjs` 增加 `engines.dsh` 范围断言（防止又被写窄或写宽） | `tests/` |
| A6 | `npm pack` 后核对 tarball 三处引用（`package.json.name` / `cordis.patch.yml.name` / `client.js` 的 `id`），并确认 `dsh.id` 仍是无作用域旧名 | 发版前 |
| A7 | 发 `v0.3.2` | — |

**规模**：3 个文件、约 60–90 行。**风险**：低。

### 方案 B —— 完整适配（在 A 之上利用 0.4.0 新能力）

按性价比排序：

1. **guidance 段自动联动**（最有价值）
   0.4.0 起，工具被 `restrict({ deny })` 之后，它的 `guidance` 提示词段**对该 agent 自动停止渲染**（`dsh-tools/README.zh.md:92`）。
   本插件目前要用户在界面上手工 `section:` 点名才能隐掉段落；改成"限制工具时顺带隐掉它的 guidance 段"，可以省掉大部分手工配置。
   ⚠️ 但要注意：本插件的"提示词段"清单来自 `systemPrompt.assemble()`，与 `guidance` 段的归属是两套来源，需先在 0.4.0 上跑一次基线，确认 `guidance` 段的段名在 `assemble()` 里长什么样，再决定怎么自动配对。

2. **`allow` 白名单模式**
   0.4.0 的 `restrict()` 新增 `allow`（只保留列出的）。可以给 `custom` 模式加一个"白名单"子模式。
   ⚠️ `allow` 里的名字**必须是继承来的工具名**（会被校验并抛错），`deny` 才不校验——两者语义不对称，配置层要分开处理。

3. **改用 `tools/change` 事件刷新缓存**
   取代现在的 15s TTL 猜刷新，工具注册表一变就重建 inventory。

4. **重跑基线并更新 AGENTS.md**
   AGENTS.md 里记的基线（28 组 / 5 preset 作用域 / 169 工具 / 26 段落）是 **0.3.0 口径**；0.4.0 插件更多，量级必然变。别把旧数字当断言。

### 方案 C —— 暂缓 / 只做版本豁免

**不推荐**。理由：

- 版本豁免是"接受风险"而不是修复（`dsh-upgrade-plugin` 技能明确写了这一点）。
- 豁免后插件会被加载，但 `Workspace.path` 依然是 `undefined`——界面上的工作区列表仍然是空的，
  等于"加载了但半个功能静默失效"，**比明确拒绝更难排查**。
- 如果确实需要在 0.4.0 上临时用起来：先做方案 A 的 A2–A4（纯代码修复），豁免只当兜底。

---

## 七、发版前验证清单

1. `npm run check && npm test` 全绿。
   > Windows 沙箱里跑测试有两个坑：`node --test` 必须加 `--test-isolation=none`；
   > `TEMP`/`TMP` 必须指到工作区（如 `$env:TEMP="$PWD/.tmp-test"`），否则 `mkdtempSync` 报 EPERM。
2. **必须用 npm 包安装验证，不能用 `link:`**——`link:` 装的是源码目录，看不出包名三处引用的同步问题。
   装完用 `(Get-Item <profile>/node_modules/@anicomig/dsh-workspace-gate -Force).LinkType` 确认：
   空 = npm 包，`Junction` = link。
3. `dsh plugin --profile web list`（或 `plugin_manager list_bundles`）确认该 bundle **不再带 `incompatible-version`**、`rows` 非空。
4. `Tool.listTools` 里能看到 `workspace_gate`。
5. 打 `http://127.0.0.1:3080/workspace-gate/state`，确认：`storePath` 有值、`groups.Count` 非 0、`presetScopeCount` 非 0，且 `dirs[]` 里**能看到 DSH 工作区**（这条专门验 `Workspace.path` 的修复）。
6. `workspace_gate(action:"diagnose")` 看 `inventoryToolCount` / `inventorySectionCount`——**用 0.4.0 的实际量级做基线，不要拿 AGENTS.md 里的 0.3.0 数字当断言**。
7. 新开一个会话，确认被隐藏的工具确实不在该会话的可见面里，且 `workspace_gate(action:"status")` 里有对应记录。
8. `npm pack` 后解包核对三处引用，确认 `dsh.id` 仍是无作用域旧名。
9. 发布后 `npm view` 可能要等约 2 分钟才可见（`PUT 202` = 已接受）；**不要因为 404 就判定发布失败**。

---

## 八、本次调研的边界

- 只核对了 **0.4.0-rc.1** 这一个运行版本。0.4.0 正式版的指南目录在本机安装里还没有（索引到 `v0.4.0-alpha.3` 为止），正式版发布后需重跑一遍第三节的核对表。
- **没有实际把插件跑起来验证**——它当前被拒绝加载，所以"兼容"结论来自源码逐项核对，不是运行时实测。
  方案 A 落地后的实测验证才是最终结论。
- `alpha.3 → rc.1` 之间无指南目录（见 4.3），这段变更只能靠读源码发现。
- 未交叉验证 npm 上是否有别家插件已经适配 0.4.0 并给出更好的 `engines.dsh` 写法（可作为方案 A1 的旁证）。
