# AGENTS.md

给在本仓库工作的 agent 的说明。先读这一份，再动手。

## 这是什么

DSH（DeepSeek Harness）的第三方插件：**插件照常加载，但按工作区（目录）把它们不该占的
提示词前缀摘掉**——工具 schema 与系统提示词段不再进入那个目录的模型上下文，无关项目
不必再为它们付 token。

两条动作路径都用 DSH 自己的机制，没有一处绕过去改 profile：

- 工具：`agent.ctx.tools.restrict({ deny })`——最弱机制，只减不加
- 提示词段：在 agent 作用域注册**同名空文本段**，遮蔽全局那一段

上游是 `M1r0er/dsh-workspace-gate`。本项目最初派生自它（议题 #1 的修复由此提出，PR #3），
**自 v0.3.0 起独立维护**，不再跟随上游版本节奏。上游仓库**只读**，不推。

**npm 包名是 `@anicomig/dsh-workspace-gate`**（无作用域的原名归上游所有，无法重发）；
而 DSH 侧的 bundle 标识 `dsh.id` 仍是 `dsh-workspace-gate`。这两个名字**不能混用**——
详见「已知的坑」里那条「改名后必须同步的三处引用」。

## 快速开始

```bash
npm run check   # node --check 三个入口文件，秒级
npm test        # 96 个用例，node --test "tests/*.test.mjs"
```

两个都必须绿。`check` 只查语法，不能替代测试。

在 DSH 沙箱里跑测试有两个坑（Windows）：

```bash
# ① node --test 默认要起子进程，沙箱里报 spawn EPERM → 必须加 --test-isolation=none
# ② mkdtempSync(tmpdir()) 在用户 AppData 下，沙箱里 EPERM → 必须把 TEMP/TMP 指到工作区
$env:TEMP="$PWD/.tmp-test"; $env:TMP=$env:TEMP; mkdir $env:TEMP -Force
node --test --test-isolation=none "tests/*.test.mjs"
```

本机从源码目录直接装（改完即生效，不必发包）：

```bash
dsh plugin --profile <profile> add link:<本目录绝对路径>
```

> ⚠️ **`link:` 装的不是发布物**。它指向源码目录，不看 npm 包内容，
> 所以「改名漏同步」那类问题（见「已知的坑」）在 link 模式下**完全测不出来**。
> 发布前务必用 npm 方式装一次验证：
>
> ```bash
> dsh plugin --profile <profile> remove @anicomig/dsh-workspace-gate
> dsh plugin --profile <profile> add @anicomig/dsh-workspace-gate@<版本>
> ```
>
> 判断装的是不是 npm 包：`(Get-Item <profile>/node_modules/@anicomig/dsh-workspace-gate -Force).LinkType`
> —— 空 = npm 包，`Junction` = link。

## 文件地图

| 文件 | 职责 |
|---|---|
| `lib/policy.mjs` | **纯逻辑层**，523 行。不碰 cordis、不碰 fs、不碰时钟，可在 node 里直接单测 |
| `lib/client-view.mjs` | 客户端策略判定的**副本**。`client.js` 读不到同包文件，只能手工同步——见「已知的坑」 |
| `index.js` | Host 半。读插件清单、建归属计划、绑 agent、自注册 HTTP 路由、注册 `workspace_gate` 工具 |
| `client.js` | Client 半。设置页的「按工作区」tab，同源 fetch Host 路由 |
| `locale/*.json` | **只有 `meta.title` / `meta.description`**，给插件管理页的标题与描述用 |
| `tests/*.test.mjs` | 9 个文件 96 个用例，按主题拆分（policy / routes / bind / client / packaging 等） |
| `docs/release-notes-v*.md` | 每个版本的变更与行为差异，发版时照此格式写 |
| `docs/superpowers/` | 设计文档（specs）、实现计划（plans）、审查报告（reviews） |

`policy.mjs` 单独拆出来是刻意的：**归属推断、策略判定这些容易出错的逻辑必须能脱离 DSH 单测**。
往 `index.js` 里加纯逻辑是错的方向。

**界面文案不在 `locale/*.json` 里**，而是 `client.js` 顶部的 `zh` / `en` 两个对象
（`client.js:24-83` / `client.js:85-144`）。改界面文字要改那里，并同步 `zh` 与 `en` 两份。

## 核心概念

### 三态策略（v0.2.0 起）

`mode` 是**唯一**决定行为的字段，`hidden` 只是数据。切走「custom」时清单原样保留、
只是不再生效，切回来继续用——所以不需要「先备份再切」。

判定顺序全在 `resolvePolicy()`（`policy.mjs:85`），**只在这一处定义**：

```
cwd 在 workspaces 里做最长祖先前缀匹配
  ├─ 命中且 mode=custom → 用它自己的 hidden
  ├─ 命中且 mode=all    → 隐藏 0 项（hidden 保留备用）
  └─ 命中且 mode=follow / 未命中 → 看全局：custom 用 global.hidden，否则隐藏 0 项
```

两个容易踩反的语义：

- **`follow` 只跟全局，不继承父工作区。** 父目录 `custom`、子目录**显式** `follow` 时，
  子目录套用全局清单。这是用户确认过的设计，不是 bug。
- **全局缺省即「全部启用」**：文件里没有 `global` 字段 = 放行。

`bind()` 和 `state()` 共用 `resolvePolicy()`——不要在别处重新实现一遍优先级。

注意「显式」两个字：子目录**完全没有条目**时，最长祖先前缀匹配会命中父目录的条目，
于是它跟着父目录的 `custom` 走（`source='workspace'`）。只有子目录自己写了
`mode:'follow'`，才会脱离父目录去套全局。这两种情况的结果完全不同，别混。

### spec 与归属

配置里存的是 spec 字符串，三种前缀（`policy.mjs:25-30`）：

```
plugin:<id>        → 展开成该插件的全部工具 + 全部段落
tool:<name>        → 单个工具
section:<name>     → 单个提示词段
```

归属推断（`attribute()`）从强到弱：段名冒号前命名空间 → 工具名前导 token 匹配 → 未归属。
**只有插件清单里的条目能成为组**——提示词段的命名空间（`app`、`harness`、`tool`）看着像插件，
其实是内置段落族，当成插件列出来会让界面被假插件淹没。

不做模糊打分、不做编辑距离：归属错了会隐藏错东西，宁可承认「我不知道」让它留在未归属，
由用户手动点名。

`assignments` 是用户手工归属，**永远赢过自动推断**（`applyAssignments()`）。

### 存储

`workspace-gate.json` 在 `<profile>/data/` 下，`STORE_VERSION = 2`：

```json
{
  "version": 2,
  "global": { "mode": "all|custom", "hidden": [...] },
  "workspaces": { "<归一化目录>": { "mode": "follow|all|custom", "hidden": [...] } },
  "assignments": { "tool:<name>": "<组名>", "section:<name>": "<组名>" }
}
```

v1 的 `overrides` 会被自动迁移（`normalizeStore()`，`policy.mjs:292-303`），配置不会丢。

## 必须遵守的约定

### 1. 读不到 = 全放行，绝不炸

这是整个插件的容错基调。`loadStore()`、`normalizeStore()`、`refreshPlugins()`、`bind()`
全都吞异常。理由写在 `normalizeStore()` 上方：**一个坏字段抛出 TypeError → catch 返回空存储
→ 用户全部配置静默消失**。

加代码时保持这个基调：配置坏了就退化成"什么都不隐藏"，而不是让会话开不起来——
`agent/created` 是串行且被 await 的，抛出去等于这个会话直接废掉。

### 2. `specList()` 的数组守卫不能删

```js
const specList = (value) =>
  [...new Set((Array.isArray(value) ? value : []).map(...))]
```

删掉 `Array.isArray` 守卫，一个非数组字段就会让整份配置消失。`policy.mjs:18-21` 有注释。

### 3. 静默失效是最危险的失败形态

用户配了隐藏却什么都没隐藏、且毫无提示——这是本插件最糟的状态，议题 #1 就是这样漏了几个月。
所以 `bind()` 在"配了但一条都没命中"时会 warn，并区分三种原因：

- 插件清单为空（读取失败 / `pluginManager` 不可用）
- 插件不存在（配置里写了个已卸载的名字）
- 插件存在但它的工具/段落都不在可见面

新增任何"提前 return"的分支时，问一句：**这条路静默失败，用户能发现吗？**

### 4. 写接口要返回 `effective`

`/apply`、`/mode`、`/global`、`action=set` 都返回这次实际生效的条数。给一个 `mode=all`
的目录写清单时它会返回 0，调用方当场就能发现"存了但没生效"，不必再查状态。
**不要只返回 `{ok:true}`**——那正是 0.1.x 保存后谎报成功的根源。

### 5. 删除全局配置必须显式 `clear:true`

无参调用 `/global` 曾会静默清空整份全局配置并返回成功。这个坑已经堵上，别拆掉。

### 6. `apply()` 绝不能 `return` 普通对象

cordis 的 `Fiber._execute()` 把 `apply()` 的返回值当 **effect** 处理
（`cordis/lib/index.js:429-461`）。返回值只接受：函数 / null / thenable / 可迭代对象。
普通对象会抛 `TypeError: Invalid effect`，**整个 fiber 被拆掉**——`agent/created` 不再绑定、
工具消失、路由全 404，而且宿主只记一条日志，用户完全看不见。

所以 `state()` 是通过 `ctx.provide('workspaceGate', { state, handle })` 暴露的
（`index.js:1131-1138`），**不是** `return`。测试里用 `ctx.get('workspaceGate').state()` 取。

### 7. `client.js` 与 `lib/client-view.mjs` 是双实现，必须手工同步

浏览器的 `require` 只能解析 seed 模块与已注册模块，读不到同包文件，所以 `client.js`
里的策略判定无法 import `lib/client-view.mjs`。后者是**同一套判定的一份副本**，
它的 9 条单测只证明副本自洽，**证明不了浏览器里真正跑的那几十行**。

改 `client.js` 的 mode / locked / inherited 推导时，**必须同步改 `lib/client-view.mjs`**。
两边都有同一条警告注释，别忽略。

### 8. Client 端只能写主题 token

`client.js` 的颜色**只用** `--dsw-alias-*` 主题 token，字面颜色（`#fff`、`rgb(...)`）一概不写，
这样明暗主题自动跟随。视觉规格照官方插件管理页：单列行式列表，不用卡片、不堆药丸。

### 9. Client 端 inject 只能写 `['slots']`

```js
ctx.slots.inject('plugins.tab', () => ...)   // ✅
```

模块级 `inject` 只能写 `['slots']`；其他可选服务一律 `ctx.inject` 晚绑定。
原因：`ctx.get(name)` 默认 strict，只返回已激活的服务，同层插件 apply 顺序不确定 →
直接读会拿到 undefined → 静默退出。

## 已知的坑（都实测过）

### 工具清单来自 `systemPrompt.assemble()`，不是 `ctx.tools`

DSH 0.3.0 **删除了 `ctx.tools.schemas()`**（官方 `upgrade-guide/v0.2.3-alpha.2/tool-registry-roots`：
`schemas()` 与 `definitions()` 没有替代方法）。投影后的 schema 现在只经
`systemPrompt.assemble()` 的 `tools` 字段暴露，形状仍是 `{ name, description, parameters, deferLoading? }`。

`index.js` 的 `visibleSurface()` 就是唯一入口，一次 `assemble()` 同时取 `tools` 与 `sections`。
**不要退回 `ctx.tools.getAll()`**：它返回的是根注册表条目（含 `execute` 等函数字段），
token 估算会偏大；且在无根注册表时**抛** `ToolRegistryUnavailableError`，PTC 根下只有 `run_code`。

**本机实测量级（web profile）**——`inventoryToolCount` 若显著低于实际值，
说明可见面读取退化，先看日志里有没有 `[workspace-gate] 读取可见面失败`。
当前基线：28 个组 · 5 个 preset 作用域 · 169 个工具 · 26 个段落
（量级会随插件与 preset 变化，以 `/workspace-gate/state` 为准）。

完整的工具/段落分组对应表见 `.local-reports/分组对应表.md`
（本地存档，已被 `.gitignore` 排除，不进版本控制）。

### 验证插件是否真的在跑：直接打 HTTP 路由

比翻日志快，且能一次拿到全部关键读数：

```powershell
$j = (Invoke-WebRequest 'http://127.0.0.1:3080/workspace-gate/state' -UseBasicParsing).Content | ConvertFrom-Json
$j.storePath; $j.groups.Count; $j.presetScopeCount
```

> 路由是 `auth: 'anonymous'`，不需要 token。
> `storePath` 同时能回答「存储落在 `<profile>/data/` 还是别处」这个老问题。
>
> 注意 `cordis_inspect` 查不到 `workspaceGate` 服务是**正常的**——它由 `ctx.provide()` 提供，
> 没有 typert schema，不进 inspect 目录。判断插件是否加载要看 `Tool.listTools` 里有没有 `workspace_gate`。

### 改名后必须同步的三处引用（v0.3.0 线上踩过）

包名从 `dsh-workspace-gate` 改成 `@anicomig/dsh-workspace-gate` 时，**有三处**写的是包名，
漏掉任何一处都是**静默失效**——`engines.dsh` 检查通过、`--dump-config` 不报错、
插件页显示已启用，但插件根本没在工作：

| 位置 | 写错的表现 |
|---|---|
| `package.json` 的 `name` | 本源 |
| `cordis.patch.yml` 的 `name:` | Loader 按包名解析不到模块 → **整行不加载**，`workspace_gate` 工具/路由/`agent/created` 监听全不存在 |
| `client.js` 的 `__ModuleLoader__.load({ id })` | 浏览器报 `loaded without registering "<包名>"`，插件页 tab **不出现**，只有控制台一行错误 |

而 `package.json` 的 `dsh.id`（`dsh-workspace-gate`）**不能跟着改**——它是 profile 里
bundle 的标识，改了会让已装用户出现「旧 bundle 与新 bundle 并存」的重复行。

`tests/packaging.test.mjs` 就是为这三条加的静态防护。**单测和 `link:` 安装都发现不了这类问题**
（link 指向源码目录，不看 npm 包内容），所以必须靠读文件比对。

### `apply()` 末尾的 `refreshPlugins(true)` 是 fire-and-forget

而 `agent/created` 几乎紧接着就来。不自己 await 清单就会用空数组建计划，
`resolveHidden()` 按 id 查不到组就静默跳过，`deny = []`。

`bind()` 里那段守卫（`index.js:618-627`）就是修这个的，**不要简化成无条件 `force`**：
`buildPlan()` 的 inventory 有自己的 15s 缓存，而插件清单读取是"每次调用都直读 Loader"、
没有缓存（`readPluginInventory` 明确写了不设第二层缓存）。无条件强制刷新会让每个新会话
都付一次全量读取。

同时注意 `loadPlugins()` 失败时**不推进 `pluginFetchedAt`**——否则一次瞬时读取失败
会被 TTL 放大成 15 秒的静默失效。

### 工具清单不在 profile 里，在 DSH 安装目录

内置插件（`dsh-tool-fs`、`dsh-tool-pwsh` 等）装在 DSH 安装目录的 `node_modules` 下，
不在 `~/.dsh/profiles/<profile>/node_modules`。查工具归属时两处都要扫，
只扫 profile 会得出"所有内置工具都没来源"的错误结论。

### 静态扫包的固有误判

`scanAttribution()` 靠包源码里的 `name: 'xxx'` 字面量认领工具。**被打包进依赖副本的
工具体会误判**——实测 `dsh-pet` 的 `node-*.js` 里含有 `bash/read/write/edit/glob/grep`
一整串，于是 `edit/glob/grep` 曾被错认成 `dsh-pet` 的工具，实际属于 `dsh-tool-fs` 与
`dsh-tool-fs-search`。

所以只在**唯一命中**时才采纳；多个包都含这个名字就留在未归属。

### MCP 工具归属看 `serverName`，不看工具名前缀

`mcp__windows__*` 属于桥接它的插件（`dsh-windows-mcp`），`mcp__wincu__*` 属于
`dsh-computer-use-win`。判断依据是 profile `cordis.patch.yml` 里那条桥接的 `serverName`，
不是包名——`wincu` 甚至不是本机安装的包名。

### 手动改配置文件不会生效

`store` 只在 `apply()` 时从磁盘读一次（`index.js:270` 的 `let store = loadStore()`），之后常驻内存。
**改 `workspace-gate.json` 必须走 HTTP 路由**（`POST /apply|/mode|/global|/assign`），
它们会同时更新内存与落盘。直接改文件，运行中的实例完全感知不到。

`POST /assign` 中 `group` 传空串等于删除该条（`policy.mjs:437`）。

### `section:` 只能门控提示词段，管不到技能

曾有配置写 `section:bcdp-browser`，但 `bcdp-browser` 其实是个 skill
（`skills/bcdp-browser/SKILL.md`），不是提示词段。这种 spec 永远不生效、还会在界面上
产生指向空组的幽灵项。**配之前确认名字真的是可见面上的段落。**

### `state()` 的 `dirs[].source` 有两个含义，靠 `dir.effective` 区分

`dirs[]` 里每一项同时带两个和「来源」有关的字段，容易看混：

- `dir.source` = **策略来源**：`workspace`（命中某个工作区条目）| `global`（跟全局）| `none`（全放行）
- `dir.effective` = **实际生效的条数**，由 `resolvePolicy()` 算出

客户端判断"继承自父工作区还是继承自全局"靠的是 `dir.source === 'workspace'`。
这个值是 `policy.source`，**不是**注册表意义上的"这是个真工作区"。

### 新增目录默认是 `custom` 而不是 `follow`

手动「添加目录」的意图必然是"我要单独配置它"。若默认 `follow`，用户在面板里勾了插件
再保存时走的是「只切策略、不带清单」的分支，**勾选全部丢失且零生效**。

所以 `withWorkspace()` 里有一条特判：**新建条目 + 写了 hidden + 没显式给 mode → `custom`**。
但**空 patch**（`{}`）建出来的是 `follow`。这两个默认值不同，别当成一回事。

### `action=set` 只改清单，不动 `mode`

v2 里 `mode` 是唯一决定行为的字段。`action=set` 悄悄把 `mode=all` 的工作区翻成 `custom`
会很反直觉，所以它只写 `hidden`。要改 `mode` 请用 `action=mode`。

`action=set` 还返回一个 `applied` 布尔：`resolved.source === 'workspace'` 才为 true。
`follow` 的目录 `effective` 数的是全局继承来的条目，**只看 effective 会被误导**——
你自己写的清单一条都没生效。

## 改代码的工作流

1. **先跑基线**：`npm run check && npm test`，确认 96 个用例本来就是绿的。
2. **纯逻辑进 `policy.mjs`**，并在 `tests/policy.test.mjs` 补用例——这是本仓库测试的主战场。
3. **改行为前先想清楚静默失败的样子**，见「约定 3」。
4. **改完必须验证测试真的能抓住这个 bug**：把修复回退，确认对应用例变红。
   只跑绿是不够的——写一个恒绿的用例等于没写。
5. 提交按类型分：`fix:` / `feat:` / `docs:` / `chore:`，说明写**为什么**而不是复述 diff。

## 发版

**本仓库是独立仓库**（v0.3.0 起已脱离 fork），版本号、tag、Release、npm 都发在这里。
上游 `M1r0er/dsh-workspace-gate` 是**只读参考**，不推、不发版。

1. 改 `package.json` 的 `version`
2. 照 `docs/release-notes-v0.3.0.md` 的格式写 `docs/release-notes-v<ver>.md`（变更 / 行为差异 / 安装）
3. `git tag -a v<ver>` → 推 tag → `gh release create v<ver> --notes-file docs/release-notes-v<ver>.md`
4. `npm publish`（包名 `@anicomig/dsh-workspace-gate`）

### npm publish 的两个实操细节

**① 需要 OTP，会打印一个一次性链接**

```
Authenticate your account at:
https://www.npmjs.com/auth/cli/<uuid>
Press ENTER to open in the browser...
```

**这个链接必须由用户本人在浏览器打开**，agent 不要索取密码或 recovery code
（recovery code 解决不了 OTP，而且会永久留在对话记录里）。
在**前台终端**里跑 `npm publish` 用户能直接看到完整链接，是最省事的方式。

**② 发布是异步的，`+ pkg@ver` 不代表 registry 已可见**

终端打出 `+ @anicomig/dsh-workspace-gate@0.3.1` 之后，registry 可能还要约 **2 分钟**
才查得到（日志里先出现 `PUT 202`，202 = 已接受）。**不要因为 `npm view` 返回 404
就判定发布失败**，等一下再查：

```powershell
(Invoke-WebRequest 'https://registry.npmjs.org/@anicomig%2Fdsh-workspace-gate' -UseBasicParsing).Content
```

**③ 发完必须验证 tarball 内容，而不是只看版本号**

`npm view version` 只能证明「发上去了」，证明不了「包内容对」。改名漏同步那类 bug
只有在解包后才看得见：

```powershell
npm pack @anicomig/dsh-workspace-gate@<ver>
tar -xzf anicomig-dsh-workspace-gate-<ver>.tgz
# 核对这三处
Get-Content package/cordis.patch.yml | Select-String "name: '@anicomig"
Get-Content package/client.js        | Select-String "^  id: '@anicomig"
(Get-Content package/package.json -Raw | ConvertFrom-Json).dsh.id   # 应仍是无作用域旧名
```

**npm 与 Git 两条安装路径并存**：

```bash
# npm（首选，可随版本更新）
dsh plugin --profile <profile> add @anicomig/dsh-workspace-gate

# Git（必须用完整 40 位 commit）
dsh plugin --profile <profile> add github:Anicomig/dsh-workspace-gate#<40位commit>
```

**Git 的 tag 与安装 spec 是两回事**：tag 是给人看的 Release 标记，
但**给用户复制的安装命令要用完整 40 位 commit**。

原因：DSH 的 `pinnedGitOrigin()` 只认完整 commit
（`FULL_COMMIT = /^[0-9a-f]{40}$/i`，见 `dsh-plugin-manager/lib/index.js:211`），
用 tag 会让 `planGitUpdate()` 判定为 `invalid-spec`：
"installed from Git and updates only to a Git spec pinned to a full commit"，
于是装上后**永远无法更新**，也失去失败自动回滚能力。

> ⚠️ 已发布的 `v0.1.1` / `v0.1.3` / `v0.2.0` 三份 release notes 里写的是 tag。
> 那几条命令装上后不可更新。**v0.3.0 起已改为 40 位 commit**，别再退回 tag。

## 与上游 PR #2 的关系（历史背景）

> **自 v0.3.0 起本节只是背景**：本仓库已脱离 fork、放弃 0.2.x 兼容，
> 不再计划跟随上游。除非有人要重新对齐上游，否则不需要看这节。

上游 PR #2（`feat: 增加「按插件」的生效工作区规则`）与本插件是**互补而非冲突**：
它加 `rules`（"这个插件只在哪几个工作区生效"），本仓库的修复加"启动时等清单"。
两者在 `bind()` 里有两处代码冲突，语义上可干净合并。合并时注意：

- 保留 PR #2 的 `rules` 并集（v2 里 `overrides` 已改名为 `workspaces[dir].hidden`）
- 它的退避重试作为兜底，不该替代"首次就不拿空清单"
- 它的 `buildPlan(attempt > 0)` 会连带 `inventory(force)` 失效（重建约 3.5s），
  本仓库的做法只刷清单不碰 inventory，更省

截至 v0.2.0，上游 `main` 仍停在 v0.1.1，PR #2 **尚未合入**。
本仓库的 v2 存储改造（`global` + `workspaces`）也会让 PR #2 的 `rules` 需要重新对齐，
合并前先按本仓库的三态策略重做一遍。

## 不要做的事

- 不要在 `index.js` 里加可单测的纯逻辑（放 `policy.mjs`）
- 不要删 `normalizeStore()` / `specList()` 里的类型守卫
- 不要在 `apply()` 末尾 `return` 普通对象（cordis 会拆掉整个 fiber）
- 不要只改 `client.js` 的策略判定而不改 `lib/client-view.mjs`（双实现会漂移）
- 不要在 `client.js` 写真颜色
- 不要只返回 `{ok:true}` 而不管是否生效
- 不要手工改 `workspace-gate.json` 后期待生效
- 不要把 `follow` 改成继承父工作区（用户已确认的语义）
- 不要给已发布的 tag 强行移动指针（会让已安装的人困惑）
- **做「回退验证」时不要用 `git checkout -- <file>`**：它会把该文件里**所有**未提交改动
  一起丢掉（v0.3.0 适配时就这样丢了 Task 2/3 的全部改动，只能重做）。
  正确做法是先 `Copy-Item <file> <file>.bak`，验证完 `Move-Item` 回来。

## 回退验证的正确姿势（工作流第 4 步的具体操作）

「把修复回退、确认用例变红」是硬要求，但操作方式容易自伤：

```powershell
# ✅ 备份 → 改坏 → 跑测试 → 还原
Copy-Item index.js index.js.bak -Force
# ...把要验证的那段改回去...
node --test --test-isolation=none "tests/*.test.mjs"
Move-Item index.js.bak index.js -Force

# ❌ 不要这样：会丢掉该文件所有未提交改动
git checkout -- index.js
```

改坏时优先**按行号精确删除**（`Get-Content` → 过滤行 → `Set-Content`），
不要用正则去匹配多行片段——换行符 `\r\n` / `\n` 不一致时正则静默不匹配，
你会以为「回退了」其实文件没变，测试照绿，得出错误结论。
