# v0.3.1 · 修复改名后的两处静默失效

> 发布日期：2026-12-14
> 要求：`engines.dsh = >=0.3.0-rc.1 <0.4.0-0`

## 为什么要发这个版本

v0.3.0 把包名从 `dsh-workspace-gate` 改成 `@anicomig/dsh-workspace-gate`，
但**有两处引用的仍是旧包名**，导致装上后插件完全不工作——而且三处检查全都正常：

- `engines.dsh` 版本检查通过；
- `--dump-config` 不报错（bundle 没被跳过）；
- 插件页显示已安装、已启用。

**只有真正去用才会发现什么都没发生。**

## 修复

### 1. `cordis.patch.yml` 的 `name` 用了旧包名

```yaml
- insert:
    - id: workspace-gate
      name: 'dsh-workspace-gate'        # ← 旧包名
```

DSH 的 Loader 按**包名**解析这一行要加载的模块。旧名在 profile 的
`node_modules` 里不存在 → 该行静默不加载 → `workspace_gate` 工具、
HTTP 路由、`agent/created` 监听全都不存在。

改成 `'@anicomig/dsh-workspace-gate'`。

### 2. `client.js` 的 `__ModuleLoader__.load({ id })` 用了旧 id

浏览器侧报：

```
client-modules: could not load "@anicomig/dsh-workspace-gate":
  plugins/??@anicomig/dsh-workspace-gate/client.js&rev=...:
  loaded without registering "@anicomig/dsh-workspace-gate" via __ModuleLoader__.load
```

`dsh-client-modules` 拿**包名**去 `factories.has(id)` 核对注册结果，
而 `client.js` 注册的 id 是 `dsh-workspace-gate`，对不上 → 插件页的
「按工作区」tab 不出现，控制台只有这一条错误。

改成 `id: '@anicomig/dsh-workspace-gate'`。

## 新增防护测试

这两处都是「改名后引用点没同步」，且**单测和 `link:` 安装都发现不了**
（link 指向源码目录，不看 npm 包内容）。所以加了 `tests/packaging.test.mjs`：

| 用例 | 抓什么 |
|---|---|
| `cordis.patch.yml` 的 name 必须等于包名 | Host 侧行不被加载 |
| `client.js` 的 module id 必须等于包名 | 浏览器侧 tab 不出现 |
| patch 的 name 不是无作用域旧名 | 防退回上游占用的名字 |
| `dsh.id` 与包名解耦 | 防止跟着包名改，导致已装用户出现重复 bundle |

两条关键用例都做过**回退验证**：把包名改回旧值，它们立刻变红。

## 行为差异

无功能变化。纯修复安装后不工作的问题。

## 安装

```bash
# 从 v0.3.0 升级（必须先移除再装，包内 patch 变了）
dsh plugin --profile <profile> remove @anicomig/dsh-workspace-gate
dsh plugin --profile <profile> add @anicomig/dsh-workspace-gate@0.3.1

# 或从 Git
dsh plugin --profile <profile> add github:Anicomig/dsh-workspace-gate#<40位commit>
```

装完**必须重启 DSH**（bundle patch 只在启动时读取）。

## 验证

```bash
dsh --profile <profile> --dump-config | grep -A1 workspace-gate
```

应看到 `name: '@anicomig/dsh-workspace-gate'`。

启动后让 agent 调 `workspace_gate(action:"diagnose")`，
`inventoryToolCount` 应回到数十的量级（本机实测 59）；
若为 0，说明可见面读取失败，看日志里的 `[workspace-gate]` 警告。
