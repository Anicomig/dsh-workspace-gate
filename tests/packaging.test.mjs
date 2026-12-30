import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * 打包清单一致性测试。
 *
 * 这条用例是为一个**真实的线上故障**加的（v0.3.0）：
 *
 * 包名从 `dsh-workspace-gate` 改成 `@anicomig/dsh-workspace-gate` 之后，
 * `cordis.patch.yml` 里的 `name:` 仍写着旧包名。DSH 的 Loader 按**包名**解析
 * 这一行的模块，解析不到就**静默不加载**——插件整体失效，但：
 *
 *   - `--dump-config` 不报错（bundle 本身没被跳过）；
 *   - `engines.dsh` 检查通过（它只看版本）；
 *   - 插件管理页显示已安装、已启用。
 *
 * 结果就是「装好了、看起来在跑、其实什么都没做」，属于本插件最怕的静默失效。
 * 单测和本地 `link:` 安装都发现不了它，因为 link 指向源码目录、不看 npm 包内容。
 *
 * 所以这里直接读 package.json 与 cordis.patch.yml 做静态校验。
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8');

/** 从 patch 里抽出所有 `name:` 的值（去掉引号）。 */
function patchRowNames(text) {
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*name:\s*(.+?)\s*$/);
    if (!m) continue;
    names.push(m[1].replace(/^['"]|['"]$/g, ''));
  }
  return names;
}

test('cordis.patch.yml 的 name 必须等于 package.json 的包名', () => {
  const names = patchRowNames(patch);
  assert.ok(names.length > 0, 'patch 里应当至少有一行 name');
  for (const name of names) {
    assert.equal(
      name,
      pkg.name,
      `patch 里的 name "${name}" 与包名 "${pkg.name}" 不一致。` +
        'DSH 按包名解析这一行，写错会静默不加载整个插件。',
    );
  }
});

/**
 * `engines.dsh` 的版本范围必须同时覆盖 0.3.x 与 0.4.x。
 *
 * 这里有一个真实的 SemVer 陷阱（node-semver 的预发布规则）：
 *
 *   带预发布标签的版本，只有当范围里存在**同一个 [major, minor, patch] 元组**
 *   且带预发布标签的比较器时，才会被范围接受。
 *
 * `0.4.0-rc.1` 的元组是 (0,4,0)，而 `>=0.3.0-rc.1` 的元组是 (0,3,0) —— 对不上。
 * 于是「只把上限从 0.4.0-0 放宽到 0.5.0-0」这种天真改法：
 *
 *   >=0.3.0-rc.1 <0.5.0-0   →  0.4.0-rc.1 不通过（rc 阶段直接被拒）
 *                            →  0.4.0      通过（正式版反而能用）
 *
 * 正式版能过、rc 阶段不能过，会让人误以为「已经改好了」，直到下一次 rc 才暴露。
 * 所以范围必须写成两段并集。
 *
 * 这里不依赖 semver 包做断言：只做范围字符串的形状检查，
 * 真正的匹配由 DSH 的 plugin-manager 决定（它用 semver.satisfies）。
 */
test('engines.dsh 必须同时覆盖 0.3.x 与 0.4.x，且 0.4.0-rc.1 要能通过', () => {
  const range = pkg.engines?.dsh;
  assert.ok(range, 'package.json 必须声明 engines.dsh');

  // 两段并集：缺了 0.4 那一段，0.4.0 上插件会被整条拒绝（incompatible-version）。
  assert.match(
    range,
    />=\s*0\.3\.0-rc\.1\s*<\s*0\.4\.0-0/,
    'engines.dsh 必须保留 0.3.x 那一段',
  );
  assert.match(
    range,
    />=\s*0\.4\.0-rc\.1\s*<\s*0\.5\.0-0/,
    'engines.dsh 必须有 0.4.x 那一段，且下界必须带 -rc.1 后缀（否则 rc 阶段被拒）',
  );
  assert.match(range, /\|\|/, 'engines.dsh 必须写成两段并集；只放宽上限会让 0.4.0-rc.1 仍被拒');

  // 上界不能超过 0.5：0.5 的破坏性变更还没核对过，不该假装支持。
  assert.doesNotMatch(
    range,
    />=\s*0\.4\.0-rc\.1\s*<\s*0\.6/,
    'engines.dsh 不该声明支持未核对过的 0.5.x',
  );
});

test('dsh.id 与包名解耦：改包名不能动 dsh.id', () => {
  // dsh.id 是 profile 里 bundle 的标识，与 npm 包名无关。
  // 跟着包名一起改会让已装用户出现「旧 bundle 与新 bundle 并存」的重复行。
  assert.equal(pkg.dsh?.id, 'dsh-workspace-gate');
  assert.notEqual(pkg.dsh?.id, pkg.name, 'dsh.id 不应跟随作用域包名');
});

test('patch 的 name 不是被作用域前的旧名', () => {
  // 防回归：确保不会再退回无作用域的旧包名（那个名字在 npm 上归上游所有）。
  for (const name of patchRowNames(patch)) {
    assert.notEqual(
      name,
      'dsh-workspace-gate',
      'patch 用了无作用域旧包名，Loader 解析不到，插件会静默不加载',
    );
  }
});

/**
 * 同一类故障的第二个落点（v0.3.0 实测踩到）：
 *
 * `client.js` 里 `window.__ModuleLoader__.load({ id })` 的 id 也必须是**包名**。
 * DSH 的 client-modules 拿包名去 `factories.has(id)` 核对，对不上就在浏览器里报：
 *
 *   loaded without registering "@anicomig/dsh-workspace-gate" via __ModuleLoader__.load
 *
 * 而 Host 侧、插件页的启用状态、`--dump-config` 全都正常，只有那个 tab 不出现。
 */
test('client.js 的 __ModuleLoader__.load id 必须等于包名', () => {
  const clientSrc = readFileSync(join(root, 'client.js'), 'utf8');
  const m = clientSrc.match(/__ModuleLoader__\.load\(\s*\{\s*id:\s*['"]([^'"]+)['"]/);
  assert.ok(m, 'client.js 里找不到 __ModuleLoader__.load({ id })');
  assert.equal(
    m[1],
    pkg.name,
    `client.js 的 module id "${m[1]}" 与包名 "${pkg.name}" 不一致；` +
      '浏览器侧会报 loaded without registering，面板 tab 静默消失',
  );
});

/**
 * README 里不要写死 40 位 commit 或 tag 形式的 Git spec。
 *
 * 两个坑都真实踩过：
 *   1. 写死 commit → 每次提交后它就过期，用户复制到的是旧版本（本轮修了三次都没完）。
 *   2. 写 tag（`#v0.3.1`）→ DSH 判 `invalid-spec`，装上后**永远无法自动更新**。
 *
 * 正确写法是指引用户自己取（`git ls-remote ... refs/tags/<tag>^{}`），
 * 并把 npm 作为首选安装方式。
 */
test('README 不写死 Git commit / tag spec', () => {
  for (const file of ['README.md', 'README.en.md']) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(
      text,
      /github:Anicomig\/dsh-workspace-gate#[0-9a-f]{7,40}\b/,
      `${file} 里写死了 commit，会在每次提交后过期；改成让用户用 git ls-remote 自己取`,
    );
    assert.doesNotMatch(
      text,
      /github:Anicomig\/dsh-workspace-gate#v\d/,
      `${file} 里用了 tag 形式的 Git spec，DSH 会判 invalid-spec，装上后无法更新`,
    );
  }
});
