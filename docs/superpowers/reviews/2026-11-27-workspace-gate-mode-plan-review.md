# 执行计划审查报告：工作区门控策略（mode）

- 审查对象：`docs/superpowers/plans/2026-11-27-workspace-gate-mode.md`（分支 `feat-workspace-mode`，commit `90a6a1d`）
- 需求来源：`docs/superpowers/specs/2026-11-27-workspace-gate-mode-design.md`（commit `8cf6df0`，状态「待批准」）
- 被审代码基线：`main` @ `8cf6df0`（v0.1.3）
- 审查日期：2026-11-27
- 方法：逐行对照设计文档 → 逐行对照 v1 实际代码 → 按计划文字**原样复刻**实现并跑计划自带的测试 → 在本机 DSH 所用的 `@deepseek-ai/cordis ~4.1.0` 上实测插件生命周期行为

> **状态：已修复（v0.2.0）。** 本报告审查的是**实现计划**，
> 审查对象是 v0.1.3 时代的代码。计划后来被修订并执行，v0.2.0 已发布
> （`main` @ `208bf5c`）。下面每条问题在 v0.2.0 中的实际处置见
> 文末的「修复状态对照表」。**请勿把本报告当作当前代码的缺陷清单。**

## 总体结论

**计划与设计文档在「做什么」这一层是一致的**：字段结构、执行优先级、v1 迁移方式、三态语义、`mode` 唯一决定行为、切换不清空清单——这几条设计文档的硬性要求，计划都覆盖到了，Task 1/2/3 的新测试我也逐条复刻跑过，**17 条全部通过**（详见「已验证通过的部分」）。

**但计划在「怎么做」这一层有 3 个阻断级缺陷，其中 1 个会让插件在生产环境直接整体失效。**另外有 5 个会导致功能做不出来或做歪的严重问题。

设计文档里列的三条「反目标」，其中一条会被计划**重新引入**（旧配置静默丢失）。

| 严重度 | 数量 | 编号 |
|---|---|---|
| P0 阻断 | 3 | E1、E2、E3 |
| P1 严重 | 5 | E4–E8 |
| P2 偏离/细节 | 9 | E9–E17 |
| P3 待确认 | 1 | E18 |
| 环境坑 | 1 | E19 |

---

## P0 — 阻断级（照计划执行就会出事）

### E1 `apply()` 返回 `{ state }` 会让整个插件被 cordis 拆掉

**计划原文**（Task 5 Step 3）：

> `apply()` 末尾加 `return { state };`（保持原有 `void refreshPlugins(true)` 不变）。
> 注意：`apply()` 当前**不返回任何值**……Step 3 要在末尾补 `return { state };`——测试需要这个出口。**Cordis 不读取 `apply` 的返回值，所以对生产行为无影响。**

**这句话是错的，而且后果是灾难性的。**

cordis 的 `Fiber._execute()` 会把 `apply()` 的返回值当作 **effect** 来处理（`cordis/lib/index.js:429-461`）：

```js
const effect = runner.execute.call(this);
if (typeof effect === "function") return runner.collect(effect);
else if (isNullable(effect)) {}                       // undefined / null → OK
else if (!isObject(effect)) throw new TypeError("Invalid effect");
else if ("then" in effect) return effect.then(safeCollect);   // Promise → OK
else if (Symbol.iterator in effect) { ... }            // 可迭代 → OK
else if (Symbol.asyncIterator in effect) { ... }
else throw new TypeError("Invalid effect");            // ← 我们的 { state } 走这里
```

普通对象既不是函数、也不是 null、不是 thenable、不是可迭代 → **抛 `TypeError: Invalid effect`**。

**本机实测**（用 DSH 实际依赖的 `@deepseek-ai/cordis`）：

```
[A-no-return]      errors=0  listenerFired=true
[B-return-object]  errors=1  first=TypeError: Invalid effect  listenerFired=false
[C-return-function] errors=0 listenerFired=true
[D-return-promise] errors=0  listenerFired=true
```

`B` 场景里我还额外验证了：`apply()` 内部用 `ctx.effect(...)` 注册的清理函数**在报错后立刻被执行**（`DISPOSED effect ran` 打印出来了）。也就是说，cordis 判定 effect 非法 → 整个 fiber 进入错误态 → 已注册的所有东西被拆除：

- `ctx.on('agent/created', ...)` —— 门控不再绑定任何会话
- `ctx.on('agent/disposed', ...)` —— 泄漏
- `ctx.tools.register({ name: 'workspace_gate' })` —— 模型侧工具消失
- `ctx.inject(['webServer'], ...)` 注册的 `/workspace-gate/*` 路由 —— 设置页与工具全线 404

**影响**：上线后插件表面"已安装"，实际**一行都不执行**，而且没有任何用户可见的报错（只有宿主日志里一条 `Invalid effect`）。这恰好是本仓库历史上踩过两次的"静默失效"形态（见 `index.js:620` 注释与 `tests/gate-bind.test.mjs` 的 4 条时序测试）。

**修法**：`apply()` **不能返回普通对象**。测试要拿到 `state()`，用别的办法：

- 方案 A（推荐）：把 `state()` 挂到 `ctx` 上，例如 `ctx.provide?.('workspaceGate', { state })`，测试里 `harness.ctx.get('workspaceGate').state()`；
- 方案 B：测试直接构造一个 `http.Server` 请求打到 `handle()` 上，但 `handle` 现在是 `apply()` 内部闭包，需要先把它提成模块级导出；
- 方案 C：`apply()` 返回一个**函数**（cordis 视其为 disposer，等于告诉 cordis "我不需要清理"）——但这会误导后来人，不如 A。

无论选哪个，**计划里那句"对生产行为无影响"的断言必须删掉**。

---

### E2 `action='set'` / `action='status'` 仍读 `store.overrides`，v2 下必崩

**计划覆盖范围**：Task 6 只说「`enum` 加 `'mode'`、`'global'`……实现里 `action === 'mode'` 调 `withWorkspace`，`action === 'global'` 调 `withGlobal`」。**没有提到 `action='set'`、`action='status'`、`action='diagnose'` 这三处**。

但 v1 代码里这三处都在读 `store.overrides`（`index.js:932/937/906/944`）：

```js
// index.js:932  action='set'
const current = new Set(store.overrides[key] ?? []);   // ← store.overrides 已是 undefined
// index.js:937
return safeJson({ ok: true, dir: key, hidden: store.overrides[key] ?? [] });
// index.js:944  action='status'
configuredDirs: Object.keys(snapshot.overrides),        // ← state() 已不再返回 overrides
```

**实测**：

```
action=set on v2 store THREW: TypeError: Cannot read properties of undefined (reading 'd:/a')
Object.keys(undefined) THREW: TypeError: Cannot convert undefined or null to object
```

Task 5 Step 3 明确把 `overrides: store.overrides` 从 `state()` 返回值里**删掉**了，所以 `snapshot.overrides` 也是 undefined。

**影响**：模型侧工具 `workspace_gate` 的 `set`（README 里推荐给 agent 用的主力动作）与 `status` **直接抛异常**，整个工具不可用；`diagnose` 会静默少一个字段。

**修法**：Task 6 必须显式列出这三处的改写，并补测试：

```js
// action='set'
const current = new Set(store.workspaces[key]?.hidden ?? []);
store = withWorkspace(store, key, { hidden: [...current] });   // 不要用 withHidden，它会强制 mode='custom'
// action='status'
configuredDirs: Object.keys(snapshot.workspaces ?? {}),
```

> 附带一个未定语义：`action='set'` 到底该不该把 `mode` 改成 `'custom'`？旧 `withHidden` 语义就是"写隐藏清单 = 隐式自定义"，但 v2 里 mode 是唯一决定行为的字段，`mode='all'` 的工作区被 `action='set` 改一下就悄悄翻成 `custom` 会很反直觉。**计划必须写死这个语义**，我倾向：`action='set'` 只改 hidden、不动 mode；另加显式 `action='mode'` 来改 mode。

---

### E3 `specList` 丢了数组守卫 → 坏文件让**全部用户配置静默消失**

**计划原文**（Task 1 Step 3）：

```js
const specList = (value) => [...new Set((value ?? []).map((v) => String(v ?? '').trim()).filter(Boolean))].sort();
```

并规定"`global`：`hidden` 用 `specList`；`workspaces`：……`hidden` 用 `specList`"。

**问题**：`value` 不是数组时 `.map` 不存在，直接抛异常。

**实测**：

```
specList(string) THREW: TypeError: (value ?? []).map is not a function
specList(number) THREW: TypeError: (value ?? []).map is not a function
specList(object) THREW: TypeError: (value ?? []).map is not a function
```

**为什么致命**：v1 的 `normalizeStore` 一直有这道守卫（`lib/policy.mjs:233`）：

```js
if (!dir || !Array.isArray(value)) continue;    // ← v1 有，计划把它丢了
```

计划在改写 `normalizeStore` 时**没有保留**这个守卫。于是：

1. 用户手改过 `workspace-gate.json`，或者某个版本写坏了 `"hidden": "tool:x"`（字符串）；
2. `loadStore()` 的 `try/catch`（`index.js:160-166`）捕获异常 → **返回 `emptyStore()`**；
3. 结果：**用户所有工作区配置全部消失，门控静默失效**，而宿主日志里只有一条被吞掉的异常。

这正是设计文档 line 33 明列的反目标：

> 旧 `workspace-gate.json` 读进来丢配置

**v1 不会因为一个坏条目丢掉全部配置，v2 会。**这是计划引入的**回归**。

**修法**：`specList` 必须自己兜住：

```js
const specList = (value) => (Array.isArray(value) ? value : [])
  .map((v) => String(v ?? '').trim())
  .filter(Boolean);
```

或者在 `normalizeStore` 调用前先 `Array.isArray` 判断。同时**补一条回归测试**：喂一个 `{ workspaces: { 'd:/a': { mode: 'custom', hidden: 'oops' } } }`，断言 `normalizeStore` 不抛、且 `workspaces['d:/a'].hidden` 是 `[]`。

---

## P1 — 严重（功能做不出来 / 做歪）

### E4 计划的 Step 4 改写规则与它自己的 Step 3 实现矛盾 → 照字面改测试必失败

Task 1 Step 3 说：

> v1 `overrides`：仅当 `raw.workspaces` 不存在时处理，每条转成 `{ mode: "custom", hidden: specList(value) }`；**空数组也保留条目**。

Task 1 Step 4 说：

> 断言「空」的（第 181、189 行）→ `deepEqual(store.workspaces, {})`（`normalizeStore` 对空数组仍不建条目）

这两句直接打架。而第 170 行那条测试的输入里就有 `'C:\\Work': []`（`tests/policy.test.mjs:165`），按 Step 3 的实现会产出 `c:/work: { mode:'custom', hidden:[] }`，按 Step 4 的改写规则却被排除。

**实测**（我按计划把该测试改写后跑）：

```
✖ [改写] normalizeStore：逐条清洗、去重、排序、归一化键
  {
+   'c:/work': { hidden: [], mode: 'custom' },
    'd:/projects/api': { hidden: [ 'tool:a', 'tool:b' ] },
  }
```

**修法**：计划必须二选一并写死。倾向"保留条目"（与设计文档 line 68「`custom` | 数组（可为空）」一致，也和"空数组 = 显式空清单"的新语义自洽），然后把 Step 4 的改写规则改成明确包含 `'C:\\Work': []` → `{ mode:'custom', hidden:[] }`；同时 `'C:\\Bad': 'not-an-array'` 这个用例要明确期望值（丢弃整个条目 or 保留成空 hidden）。

---

### E5 `/apply` 接受 `mode` 却不校验 → 非法值直接写进磁盘

计划的 Global Constraints 写着：

> 非法 `mode` 值一律退回默认（全局 `all`、工作区 `follow`），不抛异常

但这只在**读**的路径（`normalizeStore`）成立。**写**的路径没有校验：

```js
// 计划 Task 6 Step 1
if (typeof body?.mode === 'string') patch.mode = body.mode;   // ← 原样进 store
store = withWorkspace(store, dir, patch);
```

`withWorkspace`（计划 Task 2 Step 3）也只说"`patch` 里没有的键不动"，**没有**对 `patch.mode` 做 `WORKSPACE_MODES` 校验。

结果：`POST /apply {dir:'d:/a', mode:'bogus'}` → 磁盘文件里写入 `"mode": "bogus"`；`state()` 返回 `entry.mode`（`store` 在内存里就是坏的）→ 客户端 `snapshot.workspaces?.[dir]?.mode ?? 'follow'` 得到 `'bogus'` → **三个 radio 一个都不选中，UI 进入无法恢复的状态**（除非用户手工再点一次覆盖）。

Task 6 Step 2 只对 `/mode` 路由说了"非法值返回 400"，`/apply` 和工具的 `action='mode'` 都没说。

**修法**：
- `withWorkspace` / `withGlobal` 内部对 `mode` 做白名单校验，非法值退回默认（`follow` / `all`）而不是原样写入；
- `/apply` 收到非法 `mode` 时返回 400（与 `/mode` 一致）；
- 补测试：`POST /apply {mode:'bogus'}` → 400 或落盘为 `follow`。

---

### E6 全局的 hidden 清单在 UI 里根本存不进去

计划 Task 6 定义了 `POST /global`，接受 `{ mode?, hidden? }`。但 Task 7 Step 5 的保存逻辑是：

> `save()` 改为 `post('/apply', { dir, mode, hidden })`；`mode !== 'custom'` 时只发 `{ dir, mode }`

**没有任何一句提到 `dir === '__global__'` 时要改打 `/global`。**于是用户在「全局配置」面板里勾选插件组 → 点保存 → 发出的是 `POST /apply {dir:'__global__', mode:'custom', hidden:[...]}` → `withWorkspace` 归一化 `__global__` 后**造出一个名叫 `__global__` 的假工作区**，真正的 `global.hidden` 一个字节都没写进去。

**影响**：全局策略里"隐藏哪几个插件"这一半功能，**在 UI 上完全无法配置**。全局只能选 `all` / `custom` 两个模式，但 `custom` 模式的清单永远存不进去 → 选 `custom` 等于选了个空清单。

**修法**：Task 7 Step 5 必须分支：

```js
const save = () => {
  if (dir === '__global__') post('/global', { mode, hidden });
  else post('/apply', { dir, mode, hidden });
};
```

并补一条"全局勾选 → 保存 → `GET /state` 的 `global.hidden` 确实变了"的验证。

---

### E7 `withGlobal` 新建全局段时的默认 mode 未定义 → `action='global hide ...` 可能静默无效

计划 Task 2 只规定了：

> `withGlobal(store, patch) => store`……`patch` 为空对象时删除 `global`

**没有规定** `patch` 只带 `hidden`（不带 `mode`）、且 `store` 里原本没有 `global` 时，新建的 global 段 `mode` 应该是什么。

设计文档 line 58 明确：

> 全局有 `hidden` 但 `mode` 是 `all` | `global: { mode:"all", hidden:[...] }` | **按 all 执行，`hidden` 保留不动**

也就是说：如果实现时默认 `mode:'all'`，那么工具的 `action='global'` + `hide:['plugin:x']` 会写成 `{mode:'all', hidden:['plugin:x']}` → **hidden 是惰性数据，一个都藏不住**，用户以为配好了其实没生效。这正是本插件最危险的失败形态（`index.js:620` 那段注释）。

**修法**：计划写死"新建 global 段时 `mode` 默认 `'custom'`"（有 hidden 就是有意的自定义），或者要求 `action='global` 必须同时给 `mode`。

---

### E8 客户端 `savedJson` 没跟着改 → 「清空」按钮永远存不下去

`client.js:330-334`：

```js
const savedJson = React.useMemo(() => {
  const specs = (snapshot && snapshot.overrides && snapshot.overrides[dir]) || [];
  return JSON.stringify([...specs].sort());
}, [snapshot, dir]);
const dirty = JSON.stringify([...hidden].sort()) !== savedJson;
```

Task 5 把 `overrides` 从 `state()` 里删了，但 Task 7 **只提到改 `useEffect`（client.js:307）那一处**，没提 302 行和 331 行。

- 331 行 → `savedJson` 恒为 `'[]'`；
- `dirty` 恒等于 `hidden.length > 0`；
- 用户点「清空」→ `hidden=[]` → `dirty=false` → **保存按钮被禁用**（`disabled: busy || !dir || !dirty`）→ **用户永远无法把已存的清单清空**；
- 反过来，用户保存了一个非空清单后，`dirty` 永远为 true，保存按钮永远亮着、也永远提示"有未保存改动"。

**修法**：Task 7 Step 2 之外，补一条"`savedJson` 改读 `snapshot.workspaces?.[dir]?.hidden`（全局面板读 `snapshot.global?.hidden`）"，并把 `client.js:302` 的 `Object.keys(snapshot.overrides || {})` 改成 `Object.keys(snapshot.workspaces || {})`（否则"优先选中已配置目录"的行为静默丢失）。

---

## P2 — 偏离设计 / 细节（建议一并修）

| # | 问题 | 位置 | 建议 |
|---|---|---|---|
| E9 | **设计文档要求 `bind()` 与 `state()` 共用 `resolvePolicy`**（设计 line 101）。计划的 Task 5 `state()` 只是把原始 store 倒出去，优先级逻辑被推给了客户端重新实现（"继承自全局：已关 N 组"那个计数）。 | 计划 Task 5 | 要么按设计文档让 `state()` 也调 `resolvePolicy`（比如给每个 dir 附一个 `effective` 字段），要么在设计文档里显式记一笔"此为有意偏离"。现在两头不落。 |
| E10 | `bind()` 的"一条都没命中"告警在 `source='global'` 时 `policy.key === ''`，文案会变成"工作区  配了 3 条隐藏……"（空目录名）。 | 计划 Task 4 Step 3 | 告警按 `policy.source` 分措辞：`workspace` 说"工作区 X"，`global` 说"全局策略"。 |
| E11 | `bind()` 新增早退 `if (!policy.hidden.length) return;` **不写 `bound`**。凡是命中了工作区但没藏任何东西的会话，从 `state().recent` 和工具 `status` 的 `recentSessions` 里消失，`bound` 的可观测性下降。 | 计划 Task 4 Step 3 | 早退前也 `bound.set(agent.id, { cwd, key, deny: [], sections: [], skipped: [], at: Date.now() })`，保持"命中即有记录"。 |
| E12 | Task 4 Step 3 的代码片段里 `agentCwd(ctx, agent)` 被调用了**两次**，而紧接着的注释写着"注意：`agentCwd` 只调一次"。注释和代码自相矛盾；`agentCwd` 兜底路径要遍历 `workspaceRegistry`，不便宜。 | 计划 Task 4 Step 3 | 片段改成 `const cwd = agentCwd(ctx, agent); const policy = resolvePolicy(store, cwd);` |
| E13 | 状态行 `hasOwnOverride ? '· 有单独配置' : '· 跟随全局'`（`client.js:977`）语义过期：`mode='all'` 的工作区会被显示成"跟随全局"，实际上它是"全部启用"。 | 计划 Task 7 | 改成按 `mode` 三态显示（跟随全局 / 全部启用 / 自定义 N 组）。 |
| E14 | Task 7 Step 1 把 `inherited` 定义成静态字符串 `'继承自全局：已关 N 组'`，但 Step 4 要 `t('inherited', 数量)`。`t()` 只对**函数型**文案插参，静态字符串里的 `N` 永远不会被替换。设计文档 line 116 要求显示真实组数。 | 计划 Task 7 Step 1/4 | 定义成函数：`inherited: (n) => \`继承自全局：已关 ${n} 组\`` |
| E15 | README 的存储示例仍是 `"version": 1` + `"overrides": {...}`（`README.md:225-235`、`README.en.md:245`），Task 8 只让"加一节策略说明"，没让更新示例。 | 计划 Task 8 | 一并把 JSON 示例换成 v2 结构。 |
| E16 | 客户端 `addDir()`（`client.js:423`）的 key 归一化是 `replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase()`，**不折叠重复分隔符**，与服务端 `normalizeDir()`（折叠 `//`）不一致。用户输入 `D:\Projects//api` 时：服务端把 workspace 键存成 `d:/projects/api`，客户端本地 `dir` 仍是 `d:/projects//api` → `snapshot.workspaces?.[dir]` 命中不到 → UI 显示"配置丢了"。v1 下只是隐藏清单读不到，v2 下 mode 也一起读不到。 | 计划 Task 7 | 顺手把 `addDir` 改成与服务端同一套归一化（最好直接由服务端回传权威 key）。 |
| E17 | `action='set'` 是否应把 `mode` 隐式改成 `'custom'`，计划未定义。 | 计划 Task 6 | 见 E2 的建议：`action='set'` 只改 hidden，mode 交给 `action='mode'`。 |

---

## P3 — 语义待确认（不是缺陷，但建议在实现前跟用户敲定）

### E18 「跟随全局」不是「跟随父工作区」

设计文档 line 66 的工作区表写着「缺省 / `follow` | 任意（保留） | 套用全局策略」，计划 `resolvePolicy` 的实现忠实照做了。但由此产生的行为是：

> 父目录 `D:/Proj` = `custom`（藏了 5 组），子目录 `D:/Proj/api` = `follow` → 子目录**不继承父目录那 5 组**，而是去套全局清单。

`follow` 的字面意思（"跟随全局"）确实只说了全局，不含父目录；但从用户视角，"给这个子目录设成跟随"最自然的期望是"别给我特殊对待"（即继承父目录）。当前语义下，把一个子目录设成 `follow` 反而会**解除**父目录的门控。

**建议**：在 UI 上把 `follow` 标注为「跟随全局」，并在灰字提示里写明"父目录的清单不继承"；或者把语义改成"跟随最深的父工作区，没有则跟全局"（后者更符合直觉，但会改动设计文档的优先级表）。**这一条必须先问用户**，不要由实现者默默决定。

---

## E19 环境坑（本机 DSH 沙箱内跑测试会失败，与计划无关但会浪费执行者时间）

实测在本会话的沙箱（workspace-write）里：

- `node --test "tests/*.test.mjs"` → `Error: spawn EPERM`（默认进程隔离需要起子进程）。**必须加 `--test-isolation=none`**。
- `mkdtempSync(join(tmpdir(), ...))` → `EPERM / Access is denied`（默认 `TEMP` 在用户 AppData 下）。**必须把 `TEMP`/`TMP` 指到工作区内的可写目录**。

我在审查中用这两招跑通了 v1 基线（policy 24 条 + gate-bind 4 条全绿），所以计划里的测试命令在**普通终端**里是好的，但在 DSH 沙箱里要加参数。建议把可跑的命令直接写进计划：

```bash
TEMP=./.tmp-test node --test --test-isolation=none "tests/*.test.mjs"
```

---

## 已验证通过的部分

为了排除"计划整体不可用"，我按计划文字**原样复刻**了 `lib/policy.mjs` 的新实现，并跑了计划 Task 1/2/3 给出的 **17 条新测试**：

```
✔ normalizeStore：v1 overrides 迁移为 workspaces[dir].mode=custom
✔ normalizeStore：没有 global 字段时不写 global（缺失即 all）
✔ normalizeStore：global.mode 非法值退回 all，hidden 仍保留
✔ normalizeStore：工作区 mode 非法值退回 follow
✔ normalizeStore：mode=custom 且 hidden 为空数组时条目必须保留
✔ normalizeStore：global 坏数据丢弃但不影响 workspaces
✔ withWorkspace：只改 mode 时保留 hidden
✔ withWorkspace：只改 hidden 时保留 mode
✔ withWorkspace：新建条目默认 follow
✔ withGlobal：设置与删除
✔ withAssignments：透传 global 与 workspaces
✔ resolvePolicy：未配置任何东西 → none，不隐藏
✔ resolvePolicy：工作区 custom 优先于全局 custom
✔ resolvePolicy：工作区 all 覆盖全局 custom
✔ resolvePolicy：工作区 follow 时套用全局
✔ resolvePolicy：父子目录取最深匹配，子目录 all 压过父目录 custom
✔ resolvePolicy：mode=custom 且 hidden 为空 → source=workspace，不回落全局
```

即：**设计的核心语义逻辑（优先级矩阵、v1 迁移、三态保留）是自洽且可实现的**，问题集中在 Host 侧接线、客户端接线、以及计划文本自身的若干处不自洽。

复刻实现放在 `.tmp-review/plan-impl.mjs`（审查临时文件，已清理）。

---

## 建议的最小改动清单（按顺序）

1. **先定 E18**（`follow` 的语义），它会影响 `resolvePolicy` 的实现，定了再动代码。
2. 改 Task 1 Step 3：`specList` 加数组守卫；明确 v1 空数组条目的去留，并把 Step 4 的改写规则与之对齐（E3、E4）。
3. 改 Task 2 Step 3：`withWorkspace` / `withGlobal` 对 `mode` 做白名单校验；写死 `withGlobal` 新建时的默认 mode（E5、E7）。
4. 改 Task 4 Step 3：`agentCwd` 只调一次；早退前写 `bound`；告警按 `source` 分措辞（E10–E12）。
5. 改 Task 5 Step 3：**删掉 `return { state };`**，换成 `ctx.provide('workspaceGate', { state })` 或把 `handle` 提成模块级导出供测试直连（E1）。
6. 改 Task 6：补 `action='set'` / `action='status'` / `action='diagnose'` 三处的 `store.overrides` → `store.workspaces` 改写，并补测试；定死 `action='set'` 不动 mode（E2）。
7. 改 Task 7：`save()` 按 `dir === '__global__'` 分流到 `/global`；修 `savedJson` 与 `client.js:302`；`inherited` 改成函数型文案；状态行按三态显示（E6、E8、E13、E14）。
8. 改 Task 8：更新 README 的 JSON 示例（E15）。
9. 在计划里补一条"DSH 沙箱内跑测试要加 `--test-isolation=none` 并重定向 `TEMP`"（E19）。
10. 补一条 E16 的归一化对齐，或明确写"不在本次范围"。

---

## 审查证据索引

| 证据 | 位置 |
|---|---|
| cordis 对 `apply()` 返回值的处理 | `@deepseek-ai/cordis/lib/index.js:429-461`（`Invalid effect` 抛出于 :460） |
| cordis 报错后拆除 fiber | 同上 `:668-692`（`_reload` 的 catch → `epoch = INACTIVE`）+ `:369-380`（dispose 清理） |
| `apply()` 返回对象的实测 | 4 场景对照：不返回 / 返回对象 / 返回函数 / 返回 Promise |
| `specList` 非数组抛异常 | 实测：string / number / object 三种输入均 `TypeError` |
| v1 原有守卫 | `lib/policy.mjs:233` `if (!dir || !Array.isArray(value)) continue;` |
| `loadStore` 吞异常 | `index.js:160-166` |
| `store.overrides` 的 7 处消费者 | `index.js:598, 612, 623, 755, 780, 906, 932, 937, 944`；`client.js:302, 309, 331` |
| 计划改写规则的实测失败 | 按计划改写的 `normalizeStore：逐条清洗…` 用例失败（多出 `c:/work` 条目） |
| v1 基线测试 | policy 24 条 + gate-bind 4 条，在沙箱内用 `--test-isolation=none` + 重定向 `TEMP` 全绿 |

---

## 修复状态对照表（v0.2.0，`main` @ `208bf5c`）

本节由 2026-12-14 复核时补写，用于回答"这些缺陷还在不在"。

| 编号 | 问题 | v0.2.0 现状 | 位置 |
|---|---|---|---|
| E1 | `apply()` 返回 `{ state }` 触发 `Invalid effect` | ✅ **已修**。改为 `ctx.provide('workspaceGate', { state, handle })`，代码里有注释说明为什么不能 `return` | `index.js:1131-1138` |
| E2 | `action=set/status/diagnose` 仍读 `store.overrides` | ✅ **已修**。全部改读 `store.workspaces`；`action=set` 还额外返回 `applied` 布尔 | `index.js:1041`、`index.js:1120` |
| E3 | `specList` 丢数组守卫 | ✅ **已修**。`Array.isArray` 守卫保留，并加了注释说明它为什么不能删 | `lib/policy.mjs:22-23` |
| E4 | 计划 Step 3 与 Step 4 自相矛盾 | ✅ **已解**。实现采用"空数组保留条目"，与设计文档一致 | `lib/policy.mjs:300-301` |
| E5 | 写接口不校验 `mode` | ✅ **已修**。`withWorkspace`/`withGlobal` 校验白名单；`/mode`、`/global` 非法值返回 400 | `lib/policy.mjs` `withWorkspace`/`withGlobal`；`index.js:890-892` |
| E6 | 全局 hidden 在 UI 存不进去 | ✅ **已修**。`save()` 按 `dir === '__global__'` 分流到 `/global` | `client.js:433-437` |
| E7 | `withGlobal` 新建时默认 mode 未定义 | ✅ **已修**。新建全局段默认 `mode:'custom'` | `lib/policy.mjs` `withGlobal` |
| E8 | `savedJson` 没跟着改 | ✅ **已修**。改读 `snapshot.workspaces[dir].hidden` / `snapshot.global.hidden` | `client.js:355-364` |
| E9 | `state()` 未共用 `resolvePolicy` | ✅ **已修**。`state()` 逐目录算 `effective`/`source`，客户端直接读 | `index.js:781-790` |
| E10 | 告警在 `source='global'` 时印出空目录名 | ✅ **已修**。按 `source` 分措辞（"全局策略" vs "工作区 X"） | `index.js:641-642` |
| E11 | 早退不写 `bound` | ✅ **已修**。早退前仍记一条 `bound` | `index.js:611-616` |
| E12 | `agentCwd` 被调两次 | ✅ **已修**。只调一次并存入 `cwd` | `index.js:602` |
| E13 | 状态行不区分三态 | ✅ **已修**。按 mode 显示「自定义 N 组」/「全部启用」/「跟随全局」 | `client.js:1169-1174` |
| E14 | `inherited` 是静态串、`N` 不会被替换 | ✅ **已修**。改成函数型文案，并区分继承自全局/父工作区 | `client.js:77-78`、`client.js:1158-1160` |
| E15 | README 的存储示例仍是 v1 | ✅ **已修**。示例已换成 v2 结构 | `README.md`「数据存放」 |
| E16 | `client.js` 的 `addDir` 归一化与服务端不一致 | ⚠️ **部分**。客户端仍不折叠重复分隔符（`D:\Projects//api` 与服务端键不一致），但服务端返回权威键，实际影响已很小 |
| E17 | `action=set` 是否隐式改 mode | ✅ **已定**。`action=set` **只改清单不动 mode**，改策略用 `action=mode` | `index.js:1039-1044` |
| E18 | `follow` 的语义 | ✅ **已定**（用户确认）。`follow` 只跟全局；但子目录**无条目**时仍继承父目录条目，界面分别标注继承来源 | `lib/policy.mjs:85` `resolvePolicy`；`client.js:1158-1160` |
| E19 | DSH 沙箱内跑测试的坑 | ✅ **已记**。`AGENTS.md` 与两份 README 都写了 `--test-isolation=none` + 重定向 `TEMP` | `AGENTS.md`「快速开始」 |

### 后续遗留

1. **E16 未彻底修**：客户端 `addDir()` 的 key 归一化仍与服务端 `normalizeDir()` 不同。
   影响面小（服务端返回权威键），但用户手动输入带重复分隔符的路径时，
   界面上的目录键与落盘键可能不一致。建议后续把归一化收到服务端。
2. **已发布 release notes 的安装命令用的是 tag**（`#v0.2.0`），
   照抄的用户装上后无法自动更新（`pinnedGitOrigin` 只认 40 位 commit）。
   README 已改成 commit，但 `docs/release-notes-v0.2.0.md` 与 GitHub 上已发布的
   Release 正文仍是 tag，下次发版时统一改成 commit。
3. **npm 包名归上游所有**，`dsh-workspace-gate@0.1.1` 是上游版本、不含 mode 功能。
   fork 不重发该包名，README 已明确指向 GitHub 安装。
