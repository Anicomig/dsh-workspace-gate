import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 门控绑定的时序测试。
 *
 * 议题 #1：`apply()` 末尾的 `void refreshPlugins(true)` 是 fire-and-forget，
 * 而 `agent/created` 几乎同时在 `apply()` 返回后触发。此时 `pluginList` 还是
 * 初始空数组，`buildPlan()` 拿不到任何插件行，`resolveHidden()` 按 id 查不到组
 * 就静默跳过，最后 `deny = []` —— 用户配了隐藏却什么也没隐藏。
 *
 * 这里用一个延迟 resolve 的 `listPlugins()` 复现那个窗口：如果 `bind()` 不自己
 * 等清单，`restrict()` 一次都不会被调用。
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PLUGINS = [{ patchId: 'soul-md', moduleName: 'dsh-soul-md' }];

function makeCtx({ delayMs, failTimes = 0, visibleTools = ['soul_md_status'], agentVisibleTools, workspaceRegistry }) {
  const handlers = new Map();
  const restricted = [];
  const services = new Map();
  let listCalls = 0;
  let failuresLeft = failTimes;

  const ctx = {
    provide(name, value) {
      services.set(name, value);
    },
    get(service) {
      if (services.has(service)) return services.get(service);
      if (service === 'pluginManager') {
        return {
          async listPlugins() {
            listCalls += 1;
            await sleep(delayMs);
            if (failuresLeft > 0) {
              failuresLeft -= 1;
              throw new Error('模拟清单读取失败');
            }
            return PLUGINS;
          },
          async listBundles() {
            return [];
          },
        };
      }
      if (service === 'tools') {
        // DSH 0.3.0 已移除 ctx.tools.schemas()，工具清单改从 systemPrompt.assemble() 读。
        // 这里保留一个没有 schemas 的对象，确保代码不会再依赖它。
        return {};
      }
      if (service === 'systemPrompt') {
        return {
          async assemble(context = {}) {
            // context.scope 为 undefined = 全局/preset 并集（inventory 用）；
            // 传了 scope = 某个具体 agent 的可见面。
            const names =
              context.scope === undefined || agentVisibleTools === undefined
                ? visibleTools
                : agentVisibleTools;
            return {
              tools: names.map((name) => ({ name, description: 'x', parameters: {} })),
              sections: [],
            };
          },
          section: () => () => {},
        };
      }
      if (service === 'agentPresets') {
        return { list: async () => [], acquireScope: async () => ({}) };
      }
      if (service === 'workspaceRegistry') {
        return workspaceRegistry;
      }
      return undefined;
    },
    logger: { warn: () => {} },
    tools: { register: () => () => {} },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    effect(fn) {
      const disposer = fn();
      return () => {
        if (typeof disposer === 'function') disposer();
      };
    },
    // 这个测试不关心 Web 路由；webServer 缺席时真实代码也不会进回调。
    inject() {},
  };

  return {
    ctx,
    restricted,
    get listCalls() {
      return listCalls;
    },
    async emit(event, payload) {
      for (const handler of handlers.get(event) ?? []) await handler(payload);
    },
  };
}

function makeAgent(id, cwd, restricted) {
  return {
    id,
    session: { header: { cwd } },
    ctx: {
      tools: {
        restrict({ deny }) {
          for (const name of deny) restricted.push(name);
          return () => {};
        },
      },
      get(name) {
        if (name === 'systemPrompt') return { section: () => () => {} };
        return undefined;
      },
      effect(fn) {
        return fn();
      },
    },
  };
}

test('bind 等插件清单：agent/created 到来时门控必须真的生效', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'workspace-gate.json'),
    JSON.stringify({ version: 2, workspaces: { 'd:\\projects': { mode: 'custom', hidden: ['plugin:soul-md'] } }, assignments: {} }),
    'utf8',
  );

  const { apply } = await import('../index.js');

  const harness = makeCtx({ delayMs: 40 });
  apply(harness.ctx);

  // apply() 返回的那一刻，refreshPlugins 还在飞 —— 这正是真实启动时的窗口。
  const agent = makeAgent('a1', 'D:\\Projects\\api', harness.restricted);
  await harness.emit('agent/created', { agent });

  assert.deepEqual(harness.restricted, ['soul_md_status'], '配了 plugin:soul-md 就应该隐藏它的工具');
});

test('并发建立多个 agent 时，插件清单只拉一次', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'workspace-gate.json'),
    JSON.stringify({ version: 2, workspaces: { 'd:\\projects': { mode: 'custom', hidden: ['plugin:soul-md'] } }, assignments: {} }),
    'utf8',
  );

  const { apply } = await import('../index.js');

  const harness = makeCtx({ delayMs: 30 });
  apply(harness.ctx);

  // 同一刻三个 agent 一起建立：不能各拉一遍清单。
  // apply() 自己那次 fire-and-forget 可能还在飞，bind 会直接共用它；也可能已落地。
  // 所以这里断言的是"没有变成 3 次独立读取"，而不是精确的 1 次。
  const before = harness.listCalls;
  await Promise.all(
    ['a1', 'a2', 'a3'].map((id) => harness.emit('agent/created', { agent: makeAgent(id, 'D:\\Projects\\x', []) })),
  );

  const delta = harness.listCalls - before;
  assert.ok(delta <= 1, `并发的 3 个 bind 最多只应产生 1 次清单读取，实际 ${delta} 次`);
});

test('清单读取失败后必须能自愈，不能被 TTL 关成 15 秒失效', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'workspace-gate.json'),
    JSON.stringify({ version: 2, workspaces: { 'd:\\projects': { mode: 'custom', hidden: ['plugin:soul-md'] } }, assignments: {} }),
    'utf8',
  );

  const { apply } = await import('../index.js');

  const harness = makeCtx({ delayMs: 5, failTimes: 1 });
  apply(harness.ctx);

  // 第一次读失败 → 空清单；下一次必须立刻重试并成功，而不是继续拿空清单。
  const first = [];
  await harness.emit('agent/created', { agent: makeAgent('a1', 'D:\\Projects\\api', first) });
  assert.deepEqual(first, [], '读取失败时确实应用不了门控');

  const second = [];
  await harness.emit('agent/created', { agent: makeAgent('a2', 'D:\\Projects\\api', second) });
  assert.deepEqual(second, ['soul_md_status'], '失败后应当立即重试并成功，而不是等 15 秒 TTL');
});

test('配了隐藏却一条都没命中时，必须告警而不是静默', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'workspace-gate.json'),
    JSON.stringify({ version: 2, workspaces: { 'd:\\projects': { mode: 'custom', hidden: ['plugin:gone-plugin'] } }, assignments: {} }),
    'utf8',
  );

  const { apply } = await import('../index.js');

  const warnings = [];
  const harness = makeCtx({ delayMs: 5 });
  harness.ctx.logger.warn = (message) => warnings.push(String(message));
  apply(harness.ctx);

  await harness.emit('agent/created', { agent: makeAgent('a1', 'D:\\Projects\\api', []) });

  assert.equal(warnings.length, 1, '静默失效必须留下一条告警');
  assert.match(warnings[0], /没有一条命中可见面/);
});

test('bind：全局 custom 时，未单独配置的目录也按全局隐藏', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'workspace-gate.json'),
    JSON.stringify({ version: 2, global: { mode: 'custom', hidden: ['plugin:soul-md'] }, workspaces: {}, assignments: {} }),
    'utf8',
  );
  const { apply } = await import('../index.js');
  const harness = makeCtx({ delayMs: 5 });
  apply(harness.ctx);
  const restricted = [];
  await harness.emit('agent/created', { agent: makeAgent('a1', 'D:\\Other', restricted) });
  assert.deepEqual(restricted, ['soul_md_status']);
});

test('bind：工作区 all 覆盖全局 custom', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'workspace-gate.json'),
    JSON.stringify({
      version: 2,
      global: { mode: 'custom', hidden: ['plugin:soul-md'] },
      workspaces: { 'd:\\open': { mode: 'all', hidden: ['plugin:soul-md'] } },
      assignments: {},
    }),
    'utf8',
  );
  const { apply } = await import('../index.js');
  const harness = makeCtx({ delayMs: 5 });
  apply(harness.ctx);
  const restricted = [];
  await harness.emit('agent/created', { agent: makeAgent('a1', 'D:\\Open', restricted) });
  assert.deepEqual(restricted, [], 'mode=all 时不应隐藏任何东西');
});

test('state：没有 global 时返回 {mode:"all",hidden:[]}', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'workspace-gate.json'), JSON.stringify({ version: 2, workspaces: {}, assignments: {} }), 'utf8');
  const { apply } = await import('../index.js');
  const harness = makeCtx({ delayMs: 5 });
  apply(harness.ctx);
  const snapshot = await harness.ctx.get('workspaceGate').state();
  assert.deepEqual(snapshot.global, { mode: 'all', hidden: [] });
  assert.deepEqual(snapshot.workspaces, {});
});

test('state：dirs 每项带 mode/hidden/effective', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'workspace-gate.json'),
    JSON.stringify({
      version: 2,
      global: { mode: 'custom', hidden: ['plugin:soul-md'] },
      workspaces: { 'd:\\projects': { mode: 'all', hidden: ['plugin:x'] } },
      assignments: {},
    }),
    'utf8',
  );
  const { apply } = await import('../index.js');
  const harness = makeCtx({ delayMs: 5 });
  apply(harness.ctx);
  const snapshot = await harness.ctx.get('workspaceGate').state();
  assert.deepEqual(snapshot.global, { mode: 'custom', hidden: ['plugin:soul-md'] });
  const dir = snapshot.dirs.find((d) => d.key === 'd:/projects');
  assert.equal(dir.mode, 'all');
  assert.deepEqual(dir.hidden, ['plugin:x']);
  assert.equal(dir.effective, 0, 'mode=all 实际隐藏 0 条');
});

/**
 * DSH 0.3.0 的 `restrict({ deny })` 接受任何名字、不再抛错
 * （upgrade-guide/v0.2.3-alpha.2/tool-registry-roots：「接受尚无任何来源提供的名称」）。
 *
 * 于是「restrict 有没有抛错」不再能回答「这个名字在不在可见面」。
 * 如果 bind() 只靠 try/catch 判断，配了隐藏却一条都没命中时会**静默通过**：
 * 既不 restrict、也不告警 —— 用户以为生效了，实际什么都没挡住。
 *
 * 这条用例让清单里的工具**不在** agent 的可见面里，断言两件事：
 *   1. 一次 restrict 都不能发生（不该拿不存在的名字去调）；
 *   2. 必须留下告警（静默失效是本插件最危险的失败形态）。
 */
test('配了隐藏但工具不在 agent 可见面时：不 restrict，且必须告警', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'workspace-gate.json'),
    JSON.stringify({
      version: 2,
      global: { mode: 'custom', hidden: ['plugin:soul-md'] },
      workspaces: {},
      assignments: {},
    }),
    'utf8',
  );

  const { apply } = await import('../index.js');

  // 关键：全局/preset 并集里有 soul_md_status（所以 plan 认为它可门控），
  // 但**这个 agent 自己**的可见面里没有它 —— 这正是 0.3.0 下 restrict 不报错、
  // 只靠 try/catch 会静默放过的情形。
  const warnings = [];
  const harness = makeCtx({
    delayMs: 5,
    visibleTools: ['soul_md_status'],
    agentVisibleTools: [],
  });
  harness.ctx.logger.warn = (message) => warnings.push(String(message));
  apply(harness.ctx);

  const restricted = [];
  await harness.emit('agent/created', { agent: makeAgent('a1', 'D:\\Other', restricted) });

  assert.deepEqual(restricted, [], '名字不在可见面时不应调用 restrict');
  assert.ok(warnings.length >= 1, '配了却没生效必须告警，不能静默');
  assert.match(warnings.join('\n'), /无法门控|没有一条命中/, '告警要说明为什么没生效');
});

/**
 * DSH 0.4.0 的工作区形态（upgrade-guide/v0.4.0-alpha.1/workspace-environment）：
 *
 * 工作区不再记一个目录，改为拥有一个 environment —— `Workspace.path` 被移除，
 * 目录改从 `registry.environments.mainDirectory(defaultEnvironmentId)` 读。
 *
 * 旧代码读 `ws.path`，在 0.4.0 上拿到的是 `undefined`。它不报错、不崩溃，
 * 只是让界面上「DSH 工作区」列表整个变空、cwd 兜底反查失效 ——
 * 正是本插件最怕的「静默失效」形态。
 */
const registry040 = (dir = 'D:\\Projects') => ({
  list: () => [{ id: 'w1', title: '工作区一', defaultEnvironmentId: 'env-1', sessionIds: ['s1'] }],
  environments: {
    mainDirectory: (id) => (id === 'env-1' ? dir : undefined),
  },
});

test('0.4.0 形态的 workspaceRegistry：state() 的 dirs 能列出工作区目录', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'workspace-gate.json'), JSON.stringify({ version: 2, workspaces: {}, assignments: {} }), 'utf8');

  const { apply } = await import('../index.js');
  const harness = makeCtx({ delayMs: 5, workspaceRegistry: registry040() });
  apply(harness.ctx);

  const snapshot = await harness.ctx.get('workspaceGate').state();
  const dir = snapshot.dirs.find((d) => d.key === 'd:/projects');
  assert.ok(dir, '0.4.0 形态下工作区目录应当能列出来（Workspace.path 已移除）');
  assert.equal(dir.path, 'D:\\Projects');
  assert.equal(dir.title, '工作区一');
  assert.equal(dir.sessions, 1);
});

test('0.4.0 形态：探测不到 cwd 时靠工作区反查仍能门控', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(
    join(root, 'data', 'workspace-gate.json'),
    JSON.stringify({ version: 2, workspaces: { 'd:\\projects': { mode: 'custom', hidden: ['plugin:soul-md'] } }, assignments: {} }),
    'utf8',
  );

  const { apply } = await import('../index.js');
  const harness = makeCtx({ delayMs: 5, workspaceRegistry: registry040() });
  apply(harness.ctx);

  // agent 没有 cwd —— 只能靠工作区注册表反查（0.4.0 下这条路读的是 environment）。
  const restricted = [];
  await harness.emit('agent/created', { agent: makeAgent('s1', undefined, restricted) });

  assert.deepEqual(restricted, ['soul_md_status'], '工作区反查失败会让门控静默失效');
});

test('0.3.x 形态的 workspaceRegistry（只有 path）同样能列出目录', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-'));
  process.env.DSH_PROFILE_DIR = root;
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'workspace-gate.json'), JSON.stringify({ version: 2, workspaces: {}, assignments: {} }), 'utf8');

  const { apply } = await import('../index.js');
  const harness = makeCtx({
    delayMs: 5,
    workspaceRegistry: { list: () => [{ id: 'w1', title: '旧工作区', path: 'D:\\Legacy', sessionIds: [] }] },
  });
  apply(harness.ctx);

  const snapshot = await harness.ctx.get('workspaceGate').state();
  const dir = snapshot.dirs.find((d) => d.key === 'd:/legacy');
  assert.ok(dir, '0.3.x 形态下工作区目录也应当能列出来');
  assert.equal(dir.path, 'D:\\Legacy');
});
