# v0.3.2 · 适配 DSH 0.4.0

> 发布日期：2026-12-30
> 要求：`engines.dsh = >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`

## 为什么要发这个版本

DSH 升到 **0.4.0-rc.1** 后，v0.3.1 被整条拒绝：

```
error.code = "incompatible-version"
requirements = { "engines.dsh": ">=0.3.0-rc.1 <0.4.0-0" }
rows = []
```

`rows` 为空 = 该 bundle 的插件行**一条都没进运行时**：
`workspace_gate` 工具不存在、`/workspace-gate/*` 路由全部 404、插件页的
「按工作区」tab 不出现。插件页仍显示"已安装、已启用"——又是一次静默失效。

## 变更

### 1. `engines.dsh` 放宽到 0.4.x

```
- ">=0.3.0-rc.1 <0.4.0-0"
+ ">=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0"
```

⚠️ **必须写成两段并集，不能只放宽上限。**

node-semver 的预发布规则：带预发布标签的版本，只有当范围里存在**同一个
`[major, minor, patch]` 元组**且带预发布标签的比较器时，才会被范围接受。
`0.4.0-rc.1` 的元组是 `(0,4,0)`，而 `>=0.3.0-rc.1` 的元组是 `(0,3,0)`——对不上。

于是「只把上限从 `0.4.0-0` 放宽到 `0.5.0-0`」这种天真改法：

| 范围 | `0.4.0-rc.1` | `0.4.0` 正式版 |
|---|---|---|
| `>=0.3.0-rc.1 <0.5.0-0` | ❌ 仍被拒 | ✅ 能过 |

正式版能过、rc 阶段不能过，会让人误以为"已经改好了"，直到下一次 rc 才暴露。

`tests/packaging.test.mjs` 加了静态防护，防止范围又被写窄或写成会骗人的单段形式。

### 2. 适配 DSH 0.4.0 的工作区 environment 形态

DSH 0.4.0 起工作区不再记一个目录，改为**拥有一个 environment**
（官方 `upgrade-guide/v0.4.0-alpha.1/workspace-environment`）：
`Workspace.path` 与 `Workspace.status()` 被移除，目录改从
`registry.environments.mainDirectory(defaultEnvironmentId)` 读。

旧代码直接读 `ws.path`，在 0.4.0 上拿到的是 `undefined`。它**不报错、不崩溃**，
只是让界面上「DSH 工作区」列表整个变空、cwd 兜底反查失效——
正是本插件最怕的静默失效形态。

新增 `policy.workspaceDir(ws, registry)`：

- 有 `defaultEnvironmentId` → 走 `registry.environments.mainDirectory()`
- 否则 → 回退旧的 `ws.path`（0.3.x 及更早）
- 都读不到 → 返回空串（fail-open，调用方据此不干预而不是抛错）

`index.js` 两处改用它：`agentCwd()` 的工作区反查兜底、`state()` 的工作区清单。

## 行为差异

- **0.3.x 上行为完全不变**（`workspaceDir` 会回退到 `ws.path`）。
- 0.4.0 上界面上多出一列原本取不到的「DSH 工作区」目录。
- 其余无变化：工具门控、提示词段遮蔽、插件清单读取、HTTP 路由、客户端面板
  在 0.4.0-rc.1 上逐项核对后均照常工作。

## 安装

```bash
# 从 v0.3.1 升级
dsh plugin --profile <profile> remove @anicomig/dsh-workspace-gate
dsh plugin --profile <profile> add @anicomig/dsh-workspace-gate@0.3.2

# 或从 Git（必须完整 40 位 commit）
dsh plugin --profile <profile> add github:Anicomig/dsh-workspace-gate#<40位commit>
```

装完**必须重启 DSH**（bundle patch 只在启动时读取）。

## 验证

```bash
# 1. bundle 不再被拒、rows 非空
dsh plugin --profile <profile> list

# 2. 工具在、路由通
curl http://127.0.0.1:3080/workspace-gate/state

# 3. 工作区列表非空（这条专门验 Workspace.path 的修复）
```

第 3 条的 `dirs[]` 里应当能看到 DSH 注册表里的工作区目录；
若只剩手工配置过的目录，说明 environment 那条路没走通。

另外，AGENTS.md 里记的基线（27 个插件组 / 5 个 preset 作用域 / 144 工具 / 26 段落）
是 **0.3.0 口径**。0.4.0 插件更多，量级必然变——用
`workspace_gate(action:"diagnose")` 的实际读数做新基线，别拿旧数字当断言。
