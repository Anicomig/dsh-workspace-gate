/**
 * dsh-workspace-gate —— Host 侧。
 *
 * 一句话：插件照常加载，但在每个 agent 建立的那一刻，按这个 agent 的工作区
 * 把它不该看见的工具 schema 和系统提示词段从"模型可见面"上摘掉。
 *
 * 两条动作路径，都是 DSH 自己的机制，没有一处绕过去改 profile：
 *   - 工具：`agent.ctx.tools.restrict({ deny })`（最弱机制，只减不加）；
 *   - 提示词段：在 agent 作用域注册一个**同名空文本段**，遮蔽全局那一段。
 *
 * 两个坑（都已实测确认，写在这里免得后人再踩）：
 *   1. 绝大多数工具**不在全局视图里**——它们由 agent preset 在自己的作用域注册，
 *      所以只看全局作用域只能看到 19 个，而 agent 实际看得见 59 个。
 *      要拿全量清单，得按 preset 逐个 `agentPresets.acquireScope(id)` 再查。
 *   2. `systemPrompt.assemble()` 是 **async** 的，不 await 只会拿到一个空对象。
 *   3. DSH 0.3.0 移除了 `ctx.tools.schemas()`，投影后的 schema 现在只经
 *      `systemPrompt.assemble()` 的 `tools` 字段暴露（形状不变）。
 *
 * 人类操作的界面在 client.js（插件页的「按工作区」tab）；
 * 它和这里通过本插件自注册的 HTTP 路由通信，因为第三方插件的 Host 服务
 * 无法凭空长出一个 remote namespace。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

import {
  applyAssignments,
  attribute,
  emptyStore,
  GLOBAL_MODES,
  normalizeDir,
  normalizeStore,
  resolveHidden,
  resolvePolicy,
  workspaceDir,
  WORKSPACE_MODES,
  clearGlobal,
  withAssignments,
  withGlobal,
  withWorkspace,
} from './lib/policy.mjs';

export const name = 'workspace-gate';
export const inject = ['tools'];

const TOOL_NAME = 'workspace_gate';
const ROUTE = '/workspace-gate';
/** 这两个名字永远不许被隐藏：run_code 是传输层，workspace_gate 是本插件自己的入口。 */
const RESERVED = new Set(['run_code', TOOL_NAME]);
/** 这些"组"是插件自己，不该出现在可勾选列表里。 */
/**
 * 这些"组"是插件自己，不该出现在可勾选列表里。
 *
 * 三个名字都要列：组 id 取自 patchId（`workspace-gate`），但手工归属或
 * 归属推断有可能用包名建组。包名 v0.3.0 起带作用域，所以新旧两种写法都保留，
 * 少一个就会在界面上冒出一个「勾了也不生效」的幽灵组。
 */
const RESERVED_GROUPS = new Set([
  'workspace-gate',
  'dsh-workspace-gate',
  '@anicomig/dsh-workspace-gate',
]);
const INVENTORY_TTL_MS = 15_000;

function dataDir() {
  const root = process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh');
  return join(root, 'data');
}

function storeFile() {
  return join(dataDir(), 'workspace-gate.json');
}

/** 静态扫描的硬上限：单个入口文件超过这个大小就不读，避免被大包拖慢。 */
const SCAN_MAX_BYTES = 2 * 1024 * 1024;
/**
 * 只认"工具定义位"的字面量：`name: 'tool_name'`。
 * 宽松地匹配任意引号字符串会把 `'read'`、`'write'` 这种别处的用法也算进来
 * （实测 dsh-context 源码里就出现过这几个词），所以必须收紧。
 */
const NAME_DEF = /name\s*:\s*['"]([a-z][a-z0-9_.-]{1,48})['"]/g;

/**
 * 宿主进程里 `DSH_PROFILE_DIR` 不一定设着，所以按"枚举 profile 目录 + 若干兜底"
 * 找包的安装位置。
 */
function packageRoots() {
  const roots = [];
  const home = homedir();
  const base = join(home, '.dsh', 'profiles');
  try {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(base, entry.name));
    }
  } catch {
    /* 没有 profiles 目录也不要紧 */
  }
  roots.push(join(home, '.dsh'));
  try {
    roots.push(process.cwd());
  } catch {
    /* ignore */
  }
  return roots;
}

/** 包名 → 安装目录；找不到返回空串。 */
function resolvePackageDir(packageName) {
  const segments = String(packageName ?? '').split('/').filter(Boolean);
  if (!segments.length) return '';
  for (const root of packageRoots()) {
    const dir = join(root, 'node_modules', ...segments);
    try {
      if (statSync(join(dir, 'package.json')).isFile()) return dir;
    } catch {
      /* 下一个 */
    }
  }
  return '';
}

/**
 * 包目录 → 候选源文件。`deep` 时把 lib / lib/tools 里的模块也纳入
 * （有的插件把工具拆在兄弟文件里定义，只看入口会漏）。
 */
function packageSources(dir, deep) {
  const files = [];
  const push = (file) => {
    if (!files.includes(file)) files.push(file);
  };
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    let main = typeof pkg.main === 'string' ? pkg.main : '';
    const exp = pkg.exports;
    if (!main && typeof exp === 'string') main = exp;
    if (!main && exp && typeof exp === 'object') {
      const dot = exp['.'] ?? exp;
      if (typeof dot === 'string') main = dot;
      else if (dot && typeof dot === 'object') main = dot.import ?? dot.default ?? dot.require ?? '';
    }
    if (main) push(join(dir, main));
  } catch {
    /* 元数据坏了就只试默认位置 */
  }
  push(join(dir, 'lib', 'index.js'));
  push(join(dir, 'index.js'));
  push(join(dir, 'dist', 'index.js'));

  if (deep) {
    // 递归收 js（有的包把工具定义在 dist/agent/*.js、lib/lib/*.js 这种深层目录里），
    // 深度与文件数都设上限，避免被大包拖死
    collectJsFiles(dir, 0, files, 40);
  }
  return files;
}

/** 递归收集 .js/.mjs/.cjs，跳过 node_modules，深度与数量双限。 */
function collectJsFiles(dir, depth, out, max) {
  if (depth > 3 || out.length >= max) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= max) return;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') collectJsFiles(full, depth + 1, out, max);
    } else if (/\.(m?js|cjs)$/.test(entry.name)) {
      if (!out.includes(full)) out.push(full);
    }
  }
}

function loadStore() {
  try {
    return normalizeStore(JSON.parse(readFileSync(storeFile(), 'utf8')));
  } catch {
    return emptyStore();
  }
}

function saveStore(next) {
  const file = storeFile();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

function json(res, code, value) {
  const body = JSON.stringify(value);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** 工具返回值必须是无损 JSON：宿主对象（含 prototype/Map）直接回传会被校验拒掉。 */
function safeJson(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return { error: '返回值无法序列化为 JSON' };
  }
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 插件行的展示名：`meta.title` 是 {en,zh} 字典，优先中文；不像人话就退回 patchId。 */
function pluginTitle(entry, fallbackId) {
  const title = entry?.meta?.title;
  let text = '';
  if (typeof title === 'string') text = title;
  else if (title && typeof title === 'object') text = title.zh || title.en || '';
  if (!text) return '';
  const moduleName = String(entry?.moduleName ?? '');
  // 有些行的 meta.title 直接就是包名，显示出来比 id 还难看，退回 id
  if (text === moduleName || text.startsWith('@') || text.includes('/')) return '';
  if (fallbackId && text === fallbackId) return '';
  return text;
}

/**
 * 找出这个 agent 的 cwd。`Agent` 的公开接口只有 `{ id }`，所以按从直觉到兜底
 * 挨个试；全都不中时用 workspaceRegistry 的 sessionIds 反查。
 * 查不到就返回空串 —— 调用方据此不干预（fail-open）。
 */
function agentCwd(ctx, agent) {
  const attempts = [
    () => agent?.session?.header?.cwd,
    () => agent?.session?.cwd,
    () => agent?.ctx?.session?.header?.cwd,
    () => agent?.ctx?.get?.('session')?.header?.cwd,
    () => {
      const wd = agent?.ctx?.get?.('workingDirectory') ?? ctx.get('workingDirectory');
      const session = agent?.session ?? agent?.ctx?.get?.('session');
      return session ? wd?.get?.(session) : undefined;
    },
  ];
  for (const attempt of attempts) {
    try {
      const value = attempt();
      if (typeof value === 'string' && value) return value;
    } catch {
      /* 下一个 */
    }
  }
  try {
    const registry = ctx.get('workspaceRegistry');
    const id = agent?.id;
    for (const ws of registry?.list?.() ?? []) {
      if (Array.isArray(ws?.sessionIds) && id && ws.sessionIds.includes(id)) {
        // DSH 0.4.0 起 Workspace.path 被移除，目录改从 environment 读（见 workspaceDir）。
        const dir = workspaceDir(ws, registry);
        if (dir) return dir;
      }
    }
  } catch {
    /* 放弃 */
  }
  return '';
}

export function apply(ctx) {
  let store = loadStore();
  let pluginList = [];
  let bundleList = [];
  let pluginFetchedAt = 0;
  /** 正在飞的清单读取：并发的 agent/created 共用同一次，不各拉一遍。 */
  let pluginLoading = null;
  let inventoryCache = null;
  let inventoryAt = 0;
  let attributionCache = null;
  const disposers = new Map();
  const bound = new Map();

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`[workspace-gate] ${message}`);
    } catch {
      /* 日志也不能把门控弄挂 */
    }
  };

  const get = (service) => {
    try {
      return ctx.get(service);
    } catch {
      return undefined;
    }
  };

  /**
   * 读某个作用域的「模型可见面」：工具 schema + 提示词段。
   *
   * 0.3.0 起 `ctx.tools.schemas()` 已被移除（见 upgrade-guide/v0.2.3-alpha.2/tool-registry-roots）：
   * 投影后的 schema 只经 `systemPrompt.assemble()` 的 `tools` 字段暴露，形状仍是
   * `{ name, description, parameters, deferLoading? }`。
   *
   * assemble 是 async —— 不 await 只会拿到一个空对象，这是踩过的坑。
   */
  const visibleSurface = async (scope) => {
    const prompt = get('systemPrompt');
    if (!prompt?.assemble) return { tools: [], sections: [] };
    try {
      const assembly = await prompt.assemble(scope === undefined ? {} : { scope });
      const rawTools = Array.isArray(assembly?.tools) ? assembly.tools : [];
      const rawSections = Array.isArray(assembly?.sections) ? assembly.sections : [];
      return {
        tools: rawTools
          .filter((s) => s && typeof s.name === 'string')
          .map((s) => ({ name: s.name, schema: s })),
        sections: rawSections
          .filter((s) => s && typeof s.name === 'string' && String(s.text ?? '').trim())
          .map((s) => ({ name: s.name, chars: String(s.text).length })),
      };
    } catch (error) {
      warn(`读取可见面失败：${error?.message ?? error}`);
      return { tools: [], sections: [] };
    }
  };

  /** 只看工具（兼容旧调用点）。 */
  const schemasFor = async (scope) => (await visibleSurface(scope)).tools;

  /** 只看提示词段。 */
  const sectionsFor = async (scope) => (await visibleSurface(scope)).sections;

  const loadPlugins = async () => {
    attributionCache = null;
    let ok = false;
    try {
      const manager = get('pluginManager');
      const list = manager?.listPlugins ? await manager.listPlugins() : [];
      pluginList = Array.isArray(list) ? list : [];
      // bundle 清单用来判来源：availability=profile 就是用户装的，installation 是随 dsh 来的
      const bundles = manager?.listBundles ? await manager.listBundles() : [];
      bundleList = Array.isArray(bundles) ? bundles : [];
      ok = true;
    } catch (error) {
      warn(`读取插件清单失败：${error?.message ?? error}`);
      pluginList = [];
      bundleList = [];
    }
    // 失败时**不**推进时间戳：否则一次瞬时错误会被 TTL 放大成 15 秒的静默失效。
    // 保持旧时间戳，下一次调用会立刻重试，而不是继续拿空清单建计划。
    if (ok) pluginFetchedAt = Date.now();
    return pluginList;
  };

  const refreshPlugins = async (force = false) => {
    if (!force && Date.now() - pluginFetchedAt < INVENTORY_TTL_MS) return pluginList;
    const inFlight = pluginLoading;
    if (inFlight) {
      // 在飞的那次已经能覆盖这次请求就直接共用（并发建立多个 agent 时只读一次）。
      if (!force || inFlight.forced) return inFlight.promise;
      // 这次要强制、飞着的却是普通读取：等它落地，再看是否仍然需要重读。
      await inFlight.promise.catch(() => {});
      if (Date.now() - pluginFetchedAt < INVENTORY_TTL_MS) return pluginList;
    }
    const entry = { forced: force, promise: null };
    entry.promise = loadPlugins().finally(() => {
      if (pluginLoading === entry) pluginLoading = null;
    });
    pluginLoading = entry;
    return entry.promise;
  };

  /** 一条插件行属于哪个 bundle（按 moduleName，其次 entryId）。 */
  const bundleFor = (entry) => {
    const mod = String(entry?.moduleName ?? '');
    const entryId = String(entry?.entryId ?? '');
    for (const bundle of bundleList) {
      for (const row of bundle?.rows ?? []) {
        if ((mod && row?.moduleName === mod) || (entryId && row?.entryId === entryId)) return bundle;
      }
    }
    return undefined;
  };

  /**
   * 来源判定（实测口径）：
   *   availability === 'profile'     → 用户自装（带 source：pkg@range 或 link:本地路径）
   *   official === true              → 随 dsh 发行的可选/实验包（官方页那栏「实验性」）
   *   availability === 'installation'→ 随 dsh 安装的内置包
   * 注意 `official` 不能直接当"是否官方"用：dsh-base / dsh-web-app 反而是 false。
   */
  const originOf = (entry) => {
    const bundle = bundleFor(entry);
    if (!bundle) return 'unknown';
    if (bundle.availability === 'profile') return 'user';
    if (bundle.official === true) return 'experimental';
    if (bundle.availability === 'installation') return 'official';
    return 'unknown';
  };

  /** 插件行 → {id, title, aliases, origin}；id 优先 patchId，`include:` 前缀去掉。 */
  const pluginRefs = () =>
    pluginList
      .filter((entry) => {
        const mod = String(entry?.moduleName ?? '');
        if (!mod || mod === 'cordis:include') return false; // 组合包的 include 行，不是插件
        return true;
      })
      .map((entry) => {
        const raw = String(entry?.patchId ?? entry?.entryId ?? '');
        const id = raw.replace(/^include[:\-]/i, '');
        const moduleName = String(entry?.moduleName ?? '');
        return {
          id,
          title: pluginTitle(entry, id),
          // patchId 与包名经常对不上（dsh-free-search 的行 id 是 web-search-free），
          // 包名一并当匹配别名，工具才不会全掉进"未归属"
          aliases: moduleName ? [moduleName] : [],
          origin: originOf(entry),
        };
      })
      .filter((entry) => entry.id && !entry.id.startsWith('cordis:'));

  /**
   * 静态扫包归属：运行时不给"工具属于谁"，那就去包源码里找字符串字面量。
   * 只在**唯一命中**时采纳——多个包都含这个名字就宁可留在未归属，也不乱指。
   * 结果按进程缓存（200 个包扫一遍约几百毫秒），`/refresh` 时失效。
   */
  const scanAttribution = (names) => {
    const map = new Map();
    if (!names.length) return map;
    if (attributionCache) return attributionCache;
    const wanted = new Set(names);
    const hits = new Map();
    for (const ref of pluginRefs()) {
      const pkg = ref.aliases[0];
      if (!pkg) continue;
      const dir = resolvePackageDir(pkg);
      if (!dir) continue;
      // 第三方包多扫几个文件（工具常被拆在 lib/*.js 里）；官方包只看入口，控制耗时
      const deep = ref.origin === 'user';
      const literals = new Set();
      let budget = 4 * 1024 * 1024;
      let count = 0;
      for (const file of packageSources(dir, deep)) {
        if (count >= 24 || budget <= 0) break;
        try {
          const info = statSync(file);
          if (!info.isFile() || info.size > SCAN_MAX_BYTES) continue;
          const source = readFileSync(file, 'utf8');
          budget -= source.length;
          count += 1;
          for (const match of source.matchAll(NAME_DEF)) literals.add(match[1]);
        } catch {
          /* 换下一个候选入口 */
        }
      }
      if (literals.size === 0) continue;
      for (const name of wanted) {
        if (!literals.has(name)) continue;
        let set = hits.get(name);
        if (!set) hits.set(name, (set = new Set()));
        set.add(ref.id);
      }
    }
    for (const [name, set] of hits) if (set.size === 1) map.set(name, [...set][0]);
    attributionCache = map;
    return map;
  };

  /**
   * 全量可见面清单 = 各 preset 作用域 ∪ 全局。
   * 这是本插件最重要的一段：只查全局会漏掉 40 个工具。
   */
  const inventory = async (force = false) => {
    if (!force && inventoryCache && Date.now() - inventoryAt < INVENTORY_TTL_MS) return inventoryCache;

    const tools = new Map();
    const sections = new Map();
    const scopes = [];

    /** 一个工具 schema 占多少字符（token 估算用）。 */
    const schemaChars = (schema) => {
      try {
        return JSON.stringify(schema).length;
      } catch {
        return 0;
      }
    };

    try {
      const registry = get('agentPresets');
      const presets = (await registry?.list?.()) ?? [];
      for (const preset of presets) {
        try {
          const lease = await registry.acquireScope(preset.id);
          scopes.push(lease?.key);
          const surface = await visibleSurface(lease?.key);
          for (const tool of surface.tools) {
            if (!tool?.name || tools.has(tool.name)) continue;
            tools.set(tool.name, schemaChars(tool.schema));
          }
          for (const section of surface.sections) {
            if (!sections.has(section.name)) sections.set(section.name, section.chars);
          }
          try {
            await lease?.[Symbol.asyncDispose]?.();
          } catch {
            /* 释放失败不影响读数 */
          }
        } catch (error) {
          warn(`读取 preset「${preset?.id}」可见面失败：${error?.message ?? error}`);
        }
      }
    } catch (error) {
      warn(`枚举 preset 失败：${error?.message ?? error}`);
    }

    // 全局作用域只用来兜底：preset 作用域已经覆盖的就不重复算。
    const globalSurface = await visibleSurface(undefined);
    for (const tool of globalSurface.tools) {
      if (!tool?.name || tools.has(tool.name)) continue;
      tools.set(tool.name, schemaChars(tool.schema));
    }
    for (const section of globalSurface.sections) {
      if (!sections.has(section.name)) sections.set(section.name, section.chars);
    }

    inventoryCache = { tools, sections, scopes };
    inventoryAt = Date.now();
    return inventoryCache;
  };

  const buildPlan = async (force = false) => {
    const inv = await inventory(force);
    const refs = pluginRefs();
    const plan = attribute({
      tools: [...inv.tools.keys()],
      sections: [...inv.sections.keys()],
      plugins: refs,
    });
    const meta = new Map(refs.map((entry) => [entry.id.toLowerCase(), entry]));

    // 静态扫包兜底：把"名字里不含包名"的工具认回来（free-search 那 8 个、read/write 那批）
    const adopted = scanAttribution(plan.unassigned.tools);
    if (adopted.size > 0) {
      const byKey = new Map(plan.groups.map((group) => [group.id.toLowerCase(), group]));
      const remaining = [];
      for (const name of plan.unassigned.tools) {
        const owner = adopted.get(name);
        if (!owner) {
          remaining.push(name);
          continue;
        }
        let group = byKey.get(owner.toLowerCase());
        if (!group) {
          group = { id: owner, tools: [], sections: [] };
          plan.groups.push(group);
          byKey.set(owner.toLowerCase(), group);
        }
        group.tools.push(name);
      }
      plan.unassigned.tools = remaining.sort();
      plan.groups.sort((a, b) => a.id.localeCompare(b.id));
    }

    // 手工归属最后套：用户说了算，赢过前缀匹配与静态扫描
    const resolved = applyAssignments(plan, store.assignments);

    return {
      ...resolved,
      groups: resolved.groups.map((group) => {
        const info = meta.get(group.id.toLowerCase());
        return {
          ...group,
          title: info?.title ?? '',
          // 没有对应插件行的组 = 用户手工建的分组
          origin: info?.origin ?? 'manual',
          chars: groupChars(group, inv),
        };
      }),
      toolChars: inv.tools,
      sectionText: inv.sections,
      presetScopeCount: inv.scopes.length,
    };
  };

  function groupChars(group, inv) {
    let chars = 0;
    for (const name of group.tools) chars += inv.tools.get(name) ?? 0;
    for (const name of group.sections) chars += inv.sections.get(name) ?? 0;
    return chars;
  }

  /**
   * 给一个 agent 应用它工作区的门控。
   * 这里任何异常都必须被吞掉：`agent/created` 是串行且被 await 的，
   * 抛出去就等于这个会话开不起来。
   */
  const bind = async (agent, carrier) => {
    try {
      if (!agent?.id) return;
      // agentCwd 只调一次：它的兜底路径要遍历 workspaceRegistry，不便宜。
      const cwd = agentCwd(ctx, agent);
      // cwd 探测失败时保持 fail-open（与 agentCwd 自己的约定一致）：
      // 空 cwd 会匹配不到任何工作区、落到全局分支，从而套用全局 custom 的全部拦截——
      // 那个会话可能真实位于一个显式设成 all 的工作区，只因探测失败就被剥掉工具。
      if (!cwd) {
        bound.set(agent.id, { cwd: '', key: '', deny: [], sections: [], skipped: [], at: Date.now() });
        return;
      }
      const policy = resolvePolicy(store, cwd);
      if (!policy.hidden.length) {
        // 命中但没有要隐藏的（mode=all / 全局 all / 完全没配置）：
        // 仍然记一条 bound，否则这类会话从 state().recent 和 status 的 recentSessions 里彻底消失。
        bound.set(agent.id, { cwd, key: policy.key, deny: [], sections: [], skipped: [], at: Date.now() });
        return;
      }

      // 必须自己等清单：`apply()` 末尾那次 refreshPlugins 是 fire-and-forget，
      // 而 `agent/created` 几乎紧接着就来了。不 await 就会用空清单建计划，
      // resolveHidden() 按 id 查不到组 → 静默跳过 → 门控整体失效（议题 #1）。
      //
      // 但别每次都强制：`buildPlan()` 的 inventory 有自己的 15s 缓存，而清单读取
      // 是"每次调用都直读 Loader"、没有缓存（readPluginInventory 明确如此）。
      // 所以只在"没有清单"或"清单已过期"时刷新，其余交给 TTL，避免每个新会话都付全价。
      if (!pluginList.length || Date.now() - pluginFetchedAt >= INVENTORY_TTL_MS) {
        await refreshPlugins(true);
      }
      const plan = await buildPlan();
      const hidden = resolveHidden(policy.hidden, plan);
      const visible = new Set([
        ...plan.groups.flatMap((g) => g.tools),
        ...plan.unassigned.tools,
      ]);
      const deny = hidden.tools.filter((n) => visible.has(n) && !RESERVED.has(n));
      const sections = hidden.sections.filter((n) => plan.sectionText.has(n));

      if (!deny.length && !sections.length) {
        // 配了东西却一样都没隐藏成，是这个插件最危险的失败形态：用户以为生效了。
        // 议题 #1 就是这样静默过去的。三种原因要分开说，否则会把排查引向错误方向。
        const specs = policy.hidden;
        // source='global' 时 policy.key 是空串，直接印出工作区名会变成「工作区  配了」。
        const where = policy.source === 'global' ? '全局策略' : `工作区 ${policy.key}`;
        if (specs.length) {
          if (!pluginList.length) {
            warn(
              `${where} 配了 ${specs.length} 条隐藏，但插件清单为空` +
                `（读取失败或 pluginManager 不可用），本次未应用任何门控`,
            );
          } else {
            const known = new Set(plan.groups.map((g) => String(g.id).toLowerCase()));
            const missing = specs.filter((spec) => {
              if (!spec.startsWith('plugin:')) return false;
              return !known.has(spec.slice('plugin:'.length).toLowerCase());
            });
            warn(
              `${where} 配了 ${specs.length} 条隐藏，但没有一条命中可见面` +
                (missing.length
                  ? `；其中 ${missing.length} 条指向不存在的插件：${missing.join(', ')}`
                  : '；插件存在但它的工具/段落都不在可见面上'),
            );
          }
        }
        bound.set(agent.id, { cwd, key: policy.key, deny: [], sections: [], skipped: [], at: Date.now() });
        return;
      }

      const scope = agent.ctx ?? carrier;
      if (!scope?.effect) {
        warn(`agent ${agent.id} 没有可用的作用域上下文，跳过门控`);
        return;
      }

      const applied = [];
      const skipped = [];
      const cleanup = [];

      // DSH 0.3.0 起 `restrict({ deny })` 接受任何名字、不再校验（官方指南
      // v0.2.3-alpha.2/tool-registry-roots 原文：「`restrict({ deny })` 接受尚无任何来源提供的名称」）。
      // 所以「restrict 有没有抛错」不再是「这个名字在不在可见面」的信号——
      // 必须自己比对 agent 自己的可见面，否则门控静默失效时用户完全看不见。
      const agentSurface = await visibleSurface(agent);
      const visibleTools = new Set(agentSurface.tools.map((t) => t.name));

      // 一条一条地 restrict：逐个调用可以让不可限制的名字单独失败，而不是一条坏名字废掉整批。
      for (const name of deny) {
        if (!visibleTools.has(name)) {
          skipped.push({ name, reason: '不在该 agent 的可见面' });
          continue;
        }
        try {
          cleanup.push(scope.tools.restrict({ deny: [name] }));
          applied.push(name);
        } catch (error) {
          skipped.push({ name, reason: String(error?.message ?? error) });
        }
      }

      const prompt = (() => {
        try {
          return scope.get?.('systemPrompt') ?? scope.systemPrompt;
        } catch {
          return undefined;
        }
      })();
      for (const sectionName of sections) {
        try {
          cleanup.push(prompt.section({ name: sectionName, order: 0, text: '' }));
        } catch (error) {
          skipped.push({ name: sectionName, reason: String(error?.message ?? error) });
        }
      }

      // 走到这里说明上面「一条都没命中」的分支已经过了（deny/sections 非空），
      // 但如果这些名字全被 skipped 吃掉，实际生效数仍是 0 —— 那是同一个静默失效形态，
      // 只是发生在更后面。必须显式告警，否则用户看到 bound 记录却什么也没挡住。
      if (!applied.length && !sections.length) {
        const where = policy.source === 'global' ? '全局策略' : `工作区 ${policy.key}`;
        warn(
          `${where} 配了 ${policy.hidden.length} 条隐藏，但全部无法门控（生效 0 条）：` +
            skipped.map((s) => `${s.name}（${s.reason}）`).join(', '),
        );
        bound.set(agent.id, { cwd, key: policy.key, deny: [], sections: [], skipped, at: Date.now() });
        return;
      }

      const off = scope.effect(() => () => {
        for (const fn of cleanup) {
          try {
            fn?.();
          } catch {
            /* 忽略 */
          }
        }
      });

      disposers.set(agent.id, off);
      bound.set(agent.id, { cwd, key: policy.key, deny: applied, sections, skipped, at: Date.now() });
      if (skipped.length) {
        warn(
          `${skipped.length} 个名字无法门控：` +
            skipped.map((s) => `${s.name}（${s.reason}）`).join(', '),
        );
      }
    } catch (error) {
      warn(`绑定 agent 失败：${error?.message ?? error}`);
    }
  };

  ctx.on('agent/created', async (payload) => {
    const agent = payload?.agent ?? payload;
    await bind(agent, payload);
  });

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent ?? payload;
    const id = agent?.id;
    if (!id) return;
    try {
      disposers.get(id)?.();
    } catch {
      /* 忽略 */
    }
    disposers.delete(id);
    bound.delete(id);
  });

  // 本插件卸载时，把还挂在活着的 agent 上的作用域注册一并收掉
  // （插件卸载不会自动释放 agent.ctx 里的注册，practices.md 明确提醒过）。
  ctx.effect(() => () => {
    for (const [id, off] of disposers) {
      try {
        off?.();
      } catch {
        /* 忽略 */
      }
      disposers.delete(id);
    }
  });

  const state = async (force = false) => {
    await refreshPlugins(force);
    const plan = await buildPlan(force);
    const dirs = new Map();

    try {
      const registry = get('workspaceRegistry');
      for (const ws of registry?.list?.() ?? []) {
        // DSH 0.4.0 起 Workspace.path 被移除，目录改从 environment 读（见 workspaceDir）。
        const path = workspaceDir(ws, registry);
        const key = normalizeDir(path);
        if (!key) continue;
        dirs.set(key, {
          key,
          path,
          title: String(ws.title ?? ''),
          source: 'workspace',
          sessions: Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0,
        });
      }
    } catch {
      /* 没有 workspaceRegistry 也能用：配置目录本身是键 */
    }

    for (const [key, entry] of Object.entries(store.workspaces)) {
      const dir = dirs.get(key) ?? { key, path: key, title: '', source: 'manual', sessions: 0 };
      dir.mode = entry.mode;
      dir.hidden = entry.hidden;
      dirs.set(key, dir);
    }

    // 补齐：workspaceRegistry 里登记但还没配置的目录也要带 mode/hidden/effective
    for (const dir of dirs.values()) {
      if (!dir.mode) dir.mode = 'follow';
      if (!Array.isArray(dir.hidden)) dir.hidden = [];
      // effective/source 都走 resolvePolicy：UI 直接读，不必自己再推一遍优先级，
      // 也不会出现「显示继承 2 组、实际藏了 3 组」这种不一致。
      const policy = resolvePolicy(store, dir.path);
      dir.effective = policy.hidden.length;
      dir.source = policy.source;
    }

    return {
      storePath: storeFile(),
      storeExists: existsSync(storeFile()),
      groups: plan.groups
        // 自己那一条不出现在列表里：它的工具是保留项，勾了也不生效，只会让人困惑
        .filter((g) => !RESERVED_GROUPS.has(String(g.id).toLowerCase()))
        .map((g) => ({
          id: g.id,
          title: g.title,
          origin: g.origin,
          tools: g.tools,
          sections: g.sections,
          chars: g.chars,
        })),
      unassigned: {
        tools: plan.unassigned.tools,
        sections: plan.unassigned.sections,
      },
      dirs: [...dirs.values()].sort((a, b) => String(a.path).localeCompare(String(b.path))),
      global: { mode: store.global?.mode ?? 'all', hidden: store.global?.hidden ?? [] },
      workspaces: store.workspaces,
      assignments: store.assignments,
      reserved: [...RESERVED],
      presetScopeCount: plan.presetScopeCount,
      recent: [...bound.entries()]
        .slice(-20)
        .map(([id, info]) => ({ sessionId: id, ...info })),
      pluginCount: pluginList.length,
    };
  };

  const handle = async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://dsh.local');
      const tail = url.pathname.replace(/\/+$/, '').split('/').pop();

      if (tail === 'state') return json(res, 200, await state(false));
      if (tail === 'refresh') return json(res, 200, await state(true));

      if (tail === 'apply') {
        if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
        const body = JSON.parse((await readBody(req)) || '{}');
        const dir = String(body?.dir ?? '').trim();
        if (!dir) return json(res, 400, { error: 'dir 不能为空' });
        const patch = {};
        if (body?.mode !== undefined) {
          // 写路径也要校验：非法值落盘会让客户端三个 radio 全不选中，UI 进入无法恢复的状态
          if (!WORKSPACE_MODES.has(String(body.mode))) {
            return json(res, 400, { error: `mode 必须是 ${[...WORKSPACE_MODES].join(' / ')}` });
          }
          patch.mode = body.mode;
        }
        if (Array.isArray(body?.hidden)) patch.hidden = body.hidden;
        store = withWorkspace(store, dir, patch);
        saveStore(store);
        // 一并返回 effective：mode 才是决定行为的字段，给 mode=all 的目录写清单会零生效。
        // 调用方不必再查一次 state() 就能发现「存了但没生效」。
        {
          const resolved = resolvePolicy(store, normalizeDir(dir));
          return json(res, 200, {
            ok: true,
            effective: resolved.hidden.length,
            applied: resolved.source === 'workspace',
            ...(await state(false)),
          });
        }
      }

      if (tail === 'mode') {
        if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
        const body = JSON.parse((await readBody(req)) || '{}');
        const dir = String(body?.dir ?? '').trim();
        if (!dir) return json(res, 400, { error: 'dir 不能为空' });
        const mode = String(body?.mode ?? '').trim();
        if (!WORKSPACE_MODES.has(mode)) {
          return json(res, 400, { error: `mode 必须是 ${[...WORKSPACE_MODES].join(' / ')}` });
        }
        store = withWorkspace(store, dir, { mode });
        saveStore(store);
        return json(res, 200, {
          ok: true,
          effective: resolvePolicy(store, normalizeDir(dir)).hidden.length,
          ...(await state(false)),
        });
      }

      if (tail === 'global') {
        if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
        const body = JSON.parse((await readBody(req)) || '{}');
        // 删除全局段是破坏性操作，必须显式 clear:true。
        // 不能靠「空 body」触发：模型调 action=global 想看一下就把配置清空了，很危险。
        if (body?.clear === true) {
          store = clearGlobal(store);
          saveStore(store);
          return json(res, 200, { ok: true, effective: 0, ...(await state(false)) });
        }
        const patch = {};
        if (body?.mode !== undefined) {
          if (!GLOBAL_MODES.has(String(body.mode))) {
            return json(res, 400, { error: `mode 必须是 ${[...GLOBAL_MODES].join(' / ')}` });
          }
          patch.mode = body.mode;
        }
        if (Array.isArray(body?.hidden)) patch.hidden = body.hidden;
        if (!Object.keys(patch).length) {
          return json(res, 400, { error: '需要 mode / hidden，或显式 clear:true' });
        }
        store = withGlobal(store, patch);
        saveStore(store);
        return json(res, 200, {
          ok: true,
          effective: store.global?.mode === 'custom' ? (store.global?.hidden?.length ?? 0) : 0,
          ...(await state(false)),
        });
      }

      if (tail === 'assign') {
        if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
        const body = JSON.parse((await readBody(req)) || '{}');
        const entries = Array.isArray(body?.entries) ? body.entries : [];
        store = withAssignments(store, entries);
        saveStore(store);
        return json(res, 200, { ok: true, ...(await state(false)) });
      }

      return json(res, 404, { error: 'not_found', path: url.pathname });
    } catch (error) {
      return json(res, 500, { error: String(error?.message ?? error) });
    }
  };

  ctx.inject(['webServer'], (scope) => {
    scope.effect(() =>
      scope.webServer.register({
        kind: 'prefix',
        path: ROUTE,
        // DSH 0.2.2-rc.2 起 webServer 路由默认 auth='required'
        // （见 dsh-host-webserver/lib/index.js:654 的 `auth ?? "required"`）。
        // 本插件的路由只服务插件页里同源 fetch 的「按工作区」面板，没有跨站调用场景，
        // 所以显式声明 anonymous —— 把意图写进代码，而不是依赖默认值。
        // 若将来要限制为登录态，改成 'required' 即可。
        auth: 'anonymous',
        handler: (req, res) => {
          void handle(req, res);
        },
      }),
    );
  });

  ctx.effect(() =>
    ctx.tools.register({
      name: TOOL_NAME,
      description: [
        '查看 / 调整「按工作区插件门控」：哪些插件的工具与系统提示词段在这个工作区被隐藏。',
        'action=status 看最近命中的会话与隐藏结果；',
        'action=list 列出可门控的插件与其工具/段落名；',
        'action=set 需要显式给 dir（例如 "D:\\\\Projects"），隐藏或恢复若干名字。',
        '改动只对新会话生效，已开的会话不回溯。',
      ].join(''),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'list', 'set', 'mode', 'global', 'diagnose'],
            description: '要做什么。',
          },
          dir: {
            type: 'string',
            description: 'action=set / mode 时必填：要改配置的目录（绝对路径，子目录会继承）。',
          },
          mode: {
            type: 'string',
            enum: ['follow', 'all', 'custom'],
            description:
              'action=mode 时必填：follow=跟随全局，all=全部启用，custom=用本目录的隐藏清单。' +
              'action=global 时只接受 all / custom。',
          },
          hide: {
            type: 'array',
            items: { type: 'string' },
            description: 'spec 列表：plugin:<id> / tool:<name> / section:<name>。',
          },
          show: {
            type: 'array',
            items: { type: 'string' },
            description: '要从隐藏清单里移除的 spec。',
          },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      deferLoading: false,
      async execute(args, exec) {
        const action = String(args?.action ?? 'status');

        if (action === 'diagnose') {
          const agent = exec?.agent;
          const inv = await inventory(true);
          const agentSurface = agent ? await visibleSurface(agent) : { tools: [], sections: [] };
          const agentTools = agentSurface.tools.map((s) => s?.name).filter(Boolean);
          const agentSections = agentSurface.sections.map((s) => s.name);
          const globalSurface = await visibleSurface(undefined);
          let presets = [];
          try {
            // 0.3.0 的 list() 不再带 isDefault，只有 remoteExportList() 才有。
            const exported = await get('agentPresets')?.remoteExportList?.();
            presets = exported?.presets ?? (await get('agentPresets')?.list?.()) ?? [];
          } catch (error) {
            warn(`读取 preset 清单失败：${error?.message ?? error}`);
          }
          const first = pluginList[0];
          return safeJson({
            agentId: agent?.id ?? null,
            cwd: agent ? agentCwd(ctx, agent) : null,
            globalToolCount: globalSurface.tools.length,
            inventoryToolCount: inv.tools.size,
            inventorySectionCount: inv.sections.size,
            agentToolCount: agentTools.length,
            agentTools,
            agentSections,
            presets: presets.map((p) => ({ id: p?.id, isDefault: p?.isDefault })),
            pluginCount: pluginList.length,
            pluginKeys: first && typeof first === 'object' ? Object.keys(first) : [],
            pluginSample: pluginRefs().slice(0, 8),
            storePath: storeFile(),
            global: store.global ?? null,
            workspaces: store.workspaces,
            bound: [...bound.entries()].map(([id, info]) => ({ sessionId: id, ...info })),
          });
        }

        if (action === 'list') {
          const snapshot = await state(false);
          return safeJson({
            workspaceDirs: snapshot.dirs.map((d) => ({ path: d.path, hidden: d.hidden ?? [] })),
            plugins: snapshot.groups.map((g) => ({
              id: g.id,
              title: g.title,
              tools: g.tools,
              sections: g.sections,
              approxTokens: Math.round(g.chars / 4),
            })),
            unassignedTools: snapshot.unassigned.tools,
            unassignedSections: snapshot.unassigned.sections,
            storePath: snapshot.storePath,
          });
        }

        if (action === 'set') {
          const dir = String(args?.dir ?? '').trim();
          if (!dir) return safeJson({ ok: false, error: 'action=set 需要 dir' });
          const key = normalizeDir(dir);
          // action=set 只改 hidden、不动 mode：v2 里 mode 是唯一决定行为的字段，
          // 悄悄把 mode=all 的工作区翻成 custom 会很反直觉。改 mode 请用 action=mode。
          const current = new Set(store.workspaces[key]?.hidden ?? []);
          for (const s of args?.hide ?? []) current.add(String(s).trim());
          for (const s of args?.show ?? []) current.delete(String(s).trim());
          store = withWorkspace(store, key, { hidden: [...current] });
          saveStore(store);
          const resolved = resolvePolicy(store, key);
          return safeJson({
            ok: true,
            dir: key,
            mode: store.workspaces[key]?.mode ?? 'follow',
            hidden: store.workspaces[key]?.hidden ?? [],
            // mode 才是决定行为的字段：mode=all 时这份清单一条都不生效。
            // 一并返回 effective，模型不必再查一次就能发现「存了但没生效」。
            effective: resolved.hidden.length,
            // applied 说明这 N 条是否来自**你刚写的**清单：
            // follow 的目录会返回 source='global'，effective 数的是全局继承来的条目，
            // 你自己写的清单一条都没生效——只看 effective 会被误导。
            applied: resolved.source === 'workspace',
          });
        }

        if (action === 'mode') {
          const dir = String(args?.dir ?? '').trim();
          if (!dir) return safeJson({ ok: false, error: 'action=mode 需要 dir' });
          const mode = String(args?.mode ?? '').trim();
          if (!WORKSPACE_MODES.has(mode)) {
            return safeJson({ ok: false, error: `mode 必须是 ${[...WORKSPACE_MODES].join(' / ')}` });
          }
          const key = normalizeDir(dir);
          store = withWorkspace(store, key, { mode });
          saveStore(store);
          return safeJson({ ok: true, dir: key, mode, effective: resolvePolicy(store, key).hidden.length });
        }

        if (action === 'global') {
          // 删除全局段必须显式 clear:true。无参就删是数据丢失：
          // 模型想「看一下全局配置」最自然的动作就是 action=global。
          if (args?.clear === true) {
            store = withGlobal(store, { mode: 'all', hidden: [] });
            saveStore(store);
            return safeJson({ ok: true, effective: store.global?.mode === 'custom' ? (store.global?.hidden?.length ?? 0) : 0, global: store.global ?? null });
          }
          const patch = {};
          if (args?.mode !== undefined) {
            const mode = String(args.mode).trim();
            if (!GLOBAL_MODES.has(mode)) {
              return safeJson({ ok: false, error: `mode 必须是 ${[...GLOBAL_MODES].join(' / ')}` });
            }
            patch.mode = mode;
          }
          // hide/show 复用给全局 hidden
          const prev = new Set(store.global?.hidden ?? []);
          let touched = false;
          for (const s of args?.hide ?? []) {
            prev.add(String(s).trim());
            touched = true;
          }
          for (const s of args?.show ?? []) {
            prev.delete(String(s).trim());
            touched = true;
          }
          if (touched) patch.hidden = [...prev];
          if (!Object.keys(patch).length) {
            // 什么都不写时返回当前的全局配置，而不是报错——「读」是最常见的意图
            return safeJson({
              ok: true,
              global: store.global ?? { mode: 'all', hidden: [] },
              note: '未做修改。要删除全局配置请传 clear:true。',
            });
          }
          store = withGlobal(store, patch);
          saveStore(store);
          return safeJson({ ok: true, effective: store.global?.mode === 'custom' ? (store.global?.hidden?.length ?? 0) : 0, global: store.global ?? null });
        }

        const snapshot = await state(false);
        return safeJson({
          storePath: snapshot.storePath,
          storeExists: snapshot.storeExists,
          configuredDirs: Object.keys(snapshot.workspaces ?? {}),
          presetScopeCount: snapshot.presetScopeCount,
          recentSessions: snapshot.recent,
          note: snapshot.recent.length
            ? 'recentSessions 里 cwd 命中的会话已按工作区应用门控。'
            : '还没有会话命中任何已配置的工作区（或本会话的工作区未配置）。',
        });
      },
    }),
  );

  // 把 state() 暴露给测试。**不能 `return` 它**：cordis 的 Fiber._execute() 把 apply()
  // 的返回值当 effect 处理，普通对象会抛 "Invalid effect" 并拆除整个 fiber
  // （agent/created 不绑定、工具消失、路由全 404，且用户看不到报错）。
  try {
    ctx.provide?.('workspaceGate', { state, handle });
  } catch {
    /* 宿主没有 provide 能力时不影响门控本身 */
  }

  void refreshPlugins(true);

  // 启动期自检：0.3.0 移除了 `ctx.tools.schemas()`，本插件改从
  // `systemPrompt.assemble().tools` 取清单。若某天宿主又改了这条路径，
  // inventory 会静默变空、工具门控整体失效而用户毫无察觉
  // （AGENTS.md 约定 3：静默失效是最危险的失败形态）。
  // 所以启动后主动探一次，清单为空就大声说出来。
  void (async () => {
    try {
      const surface = await visibleSurface(undefined);
      if (!surface.tools.length && !surface.sections.length) {
        warn(
          '可见面探测为空：systemPrompt.assemble() 没返回任何工具或提示词段。' +
            '工具门控将无法生效（插件清单可能为空，或宿主接口已变化）。' +
            '请用 workspace_gate(action:"diagnose") 查看 inventoryToolCount。',
        );
      }
    } catch (error) {
      warn(`启动自检失败：${error?.message ?? error}`);
    }
  })();
}
