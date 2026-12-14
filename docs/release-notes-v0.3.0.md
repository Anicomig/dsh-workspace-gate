# v0.3.0 · 适配 DSH 0.3.0，并转为独立维护

> 发布日期：2026-12-14
> 要求：`engines.dsh = >=0.3.0-rc.1 <0.4.0-0`（**不再支持 DSH 0.2.x**）

## 变更

### 1. 适配 DSH 0.3.0（不兼容旧版）

- **`engines.dsh` 从 `^0.2.1-rc.2` 改为 `>=0.3.0-rc.1 <0.4.0-0`**。
  旧范围的上界是 `<0.3.0-0`，会排除**所有** `0.3.0-*` 预发布，
  导致插件在 DSH 0.3.0 下被插件管理器直接拒绝加载（`incompatible-version`，bundle 被跳过）。
- **工具清单改从 `systemPrompt.assemble()` 读**。
  DSH 0.3.0 移除了 `ctx.tools.schemas()`
  （见官方 `upgrade-guide/v0.2.3-alpha.2/tool-registry-roots`：`schemas()` 与 `definitions()` **没有替代方法**）。
  投影后的 schema 现在只经 `assemble()` 的 `tools` 字段暴露，形状不变
  （`{ name, description, parameters, deferLoading? }`）。
  不改这一处，工具清单会恒空 → `deny` 恒空 → **工具门控静默失效**，
  而提示词段门控照常工作，用户只会看到「段被摘了、工具还在」。

### 2. 恢复「配了却没生效」的可观测性

DSH 0.3.0 起 `restrict({ deny })` **接受任何名字、不再校验**
（官方原文：「接受尚无任何来源提供的名称」）。于是「restrict 有没有抛错」
不再是「这个名字在不在可见面」的信号——旧代码的告警逻辑会变成死代码，
门控静默失效时用户完全看不见。

现在 `bind()` 会主动比对**该 agent 自己的可见面**：

- 名字不在可见面 → 记进 `skipped`，不调 `restrict`；
- 全部名字都无法门控 → 显式 warn（生效 0 条）；
- 部分失败 → warn 并列出每个名字的具体原因。

### 3. 启动期自检

`apply()` 末尾探一次全局可见面，为空就 warn。
防止宿主接口再变时又退化成静默失效。

### 4. HTTP 路由显式声明 `auth: 'anonymous'`

DSH 0.2.2-rc.2 起 `webServer` 路由默认 `auth: 'required'`。
本插件的路由只服务插件页里同源 fetch 的面板，没有跨站场景，
所以把意图写进代码而不是依赖默认值。

### 5. 客户端两处清理

- `t()` 传给宿主词典的参数改为模板对象（`{name}` 替换需要对象参数，
  传数字会在 `name in params` 处 TypeError）。
- 移除 `slots.register` 的 `inject: () => ({ t })`。
  它会覆盖宿主因 `locale: NS` 注入的 `t`（props 展开顺序 `{...kit} {...injected} ...`），
  导致切语言不刷新。`Panel` 的 `t` 是闭包捕获的，删除零功能影响。

## 项目形态变更

- **仓库脱离 fork**，自 v0.3.0 起独立维护，不再跟随上游版本节奏。
  来源与致谢仅在此 README 声明。
- **npm 包名改为 `@anicomig/dsh-workspace-gate`**。
  原无作用域名 `dsh-workspace-gate` 归上游维护者所有，无法重发。
  DSH 侧的 bundle 标识 `dsh.id` 仍为 `dsh-workspace-gate`，不受包名影响。

## 行为差异

| 项 | v0.2.0 | v0.3.0 |
|---|---|---|
| DSH 版本要求 | `^0.2.1-rc.2` | `>=0.3.0-rc.1 <0.4.0-0` |
| 工具清单来源 | `ctx.tools.schemas()` | `systemPrompt.assemble().tools` |
| 「配了没命中」告警 | 依赖 restrict 抛错 | 主动比对 agent 可见面 |
| 启动自检 | 无 | 可见面为空时 warn |
| npm 包名 | —（不发布） | `@anicomig/dsh-workspace-gate` |

存储格式、三态策略（`follow`/`all`/`custom`）、归属推断、
HTTP 路由路径、`workspace_gate` 工具的参数与语义**全部不变**。
从 v0.2.0 升级不需要迁移 `workspace-gate.json`。

## 安装

```bash
# 推荐：npm（可随版本更新）
dsh plugin --profile <profile> add @anicomig/dsh-workspace-gate

# 或：Git（必须用完整 40 位 commit，用 tag 装上后无法更新）
dsh plugin --profile <profile> add github:Anicomig/dsh-workspace-gate#<40位commit>
```

> ⚠️ **从 v0.2.0 升级必须重装，不能只重启**：
> 包名从 `dsh-workspace-gate` 变成 `@anicomig/dsh-workspace-gate`，
> 且 `engines.dsh` 范围已变。先移除旧包再装新的：
>
> ```bash
> dsh plugin --profile <profile> remove dsh-workspace-gate
> dsh plugin --profile <profile> add @anicomig/dsh-workspace-gate
> ```

## 测试

91 个用例全过（新增 1 条：`配了隐藏但工具不在 agent 可见面时：不 restrict，且必须告警`）。
这条用例经**回退验证**——移除可见面过滤后它确实变红，证明它真能抓住这个 bug。

## 已知限制

- **不再支持 DSH 0.2.x**。两条线的工具清单接口不兼容，无法同时支持。
- **PTC profile 下** `assemble().tools` 只含 `run_code`（官方指南明确），
  归属推断会退化；标准 preset 不受影响。
