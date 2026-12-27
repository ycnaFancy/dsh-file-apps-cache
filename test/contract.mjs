// dsh-file-apps-cache contract test: 对已安装的 DSH 内核做真实契约检查。
// 运行：node test/contract.mjs "<node_modules/@deepseek-ai>" [期望的内核版本]
// 也可用环境变量 DSH_PACKAGES_ROOT / DSH_EXPECT_VERSION 指定；未指定包目录时打印 SKIP 并以 0 退出。
// 内核版本不写死：默认只校验语义化版本格式，实际兼容性由下面的 engines.dsh 判定检查。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('PASS', name, detail === undefined ? '' : detail);
  else { failures += 1; console.log('FAIL', name, detail === undefined ? '' : detail); }
}

const packagesRoot = process.argv[2] ?? process.env.DSH_PACKAGES_ROOT;
if (!packagesRoot) {
  console.log('SKIP contract test: pass the @deepseek-ai node_modules directory as argv[2] or set DSH_PACKAGES_ROOT');
  process.exit(0);
}
const PKG_ROOT = path.resolve(packagesRoot);
if (!fs.existsSync(PKG_ROOT)) {
  console.log('FAIL packages root does not exist:', PKG_ROOT);
  process.exit(1);
}

const load = (pkg, sub = 'lib/index.js') => import(pathToFileURL(path.join(PKG_ROOT, pkg, sub)).href);

// 1. app-boot：版本判定与 cordis.patch.yml 解析
const boot = await load('dsh-app-boot');
const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const runtimeVersion = boot.getDshRuntimeVersion();
console.log('INFO installed DSH runtime version:', runtimeVersion);
const expectedRuntime = process.argv[3] ?? process.env.DSH_EXPECT_VERSION;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
check(
  expectedRuntime === undefined ? 'installed kernel reports a valid semantic version' : `installed kernel is ${expectedRuntime}`,
  expectedRuntime === undefined ? SEMVER_RE.test(runtimeVersion) : runtimeVersion === expectedRuntime,
  runtimeVersion
);

const compat = boot.evaluatePluginCompatibility(manifest, {}, runtimeVersion);
check('engines.dsh accepts the installed kernel', compat === undefined, compat === undefined ? manifest.engines.dsh : JSON.stringify(compat.requirements));
const legacyCompat = boot.evaluatePluginCompatibility(manifest, {}, '0.2.9');
check(
  'engines.dsh rejects the legacy 0.2.x line',
  legacyCompat !== undefined && legacyCompat.requirements['engines.dsh'] === manifest.engines.dsh,
  legacyCompat === undefined ? 'unexpectedly accepted 0.2.9' : JSON.stringify(legacyCompat.requirements)
);
const previousLineCompat = boot.evaluatePluginCompatibility(manifest, {}, '0.3.0-rc.4');
check(
  'engines.dsh rejects the previous 0.3.x line (use the 0.3.0 release there)',
  previousLineCompat !== undefined && previousLineCompat.requirements['engines.dsh'] === manifest.engines.dsh,
  previousLineCompat === undefined ? 'unexpectedly accepted 0.3.0-rc.4' : JSON.stringify(previousLineCompat.requirements)
);

let patches;
try {
  patches = boot.loadOverlayPatches('dsh', path.join(REPO, 'cordis.patch.yml'));
} catch (error) {
  patches = undefined;
  console.log('INFO loadOverlayPatches error:', error && error.message);
}
const row = Array.isArray(patches) ? patches[0]?.insert?.[0] : undefined;
check(
  'cordis.patch.yml parses to the expected insert row',
  row !== undefined && row.id === manifest.name && row.name === manifest.name && row.config?.workerBudgetMs === 800,
  row === undefined ? 'no insert row' : JSON.stringify({ id: row.id, name: row.name, worker: row.config?.worker, workerEager: row.config?.workerEager })
);
let composedRows;
const composeWarnings = [];
try {
  composedRows = boot.composeEntries([patches], (...args) => composeWarnings.push(args));
} catch (error) {
  composedRows = undefined;
  console.log('INFO composeEntries error:', error && error.message);
}
check(
  'cordis.patch.yml composes into the boot entry list without warnings',
  Array.isArray(composedRows) && composedRows.length === 1 && composedRows[0].id === manifest.name && composedRows[0].name === manifest.name && composeWarnings.length === 0,
  'rows=' + (Array.isArray(composedRows) ? composedRows.length : 'err') + ', warnings=' + composeWarnings.length
);

// 2. 真实 Cordis + DesktopFiles：插件能挂载、替换实例字段、经 applications() 生效、卸载恢复
const { Context } = await load('cordis');
const { DesktopFiles } = await load('dsh-api-workspace-files');
const plugin = await import(pathToFileURL(path.join(REPO, 'host/index.js')).href);

const ctx = new Context();
ctx.provide('fs', {
  processPathFromHostPath: (p) => p,
  async resolve(p) { return p; },
  processPath: (p) => p,
});
await ctx.plugin(DesktopFiles, { nativeOpen: true });
const desktop = ctx.desktopFiles;
check(
  'real DesktopFiles service exposes applications() and fileApplications',
  typeof desktop?.applications === 'function' && typeof desktop?.fileApplications === 'function'
);

let nativeCalls = 0;
const nativeSlow = async (target, signal) => {
  nativeCalls += 1;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 950);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
  });
  return [{ id: 'native:' + target, name: 'native-slow', default: true, icon: null }];
};
desktop.fileApplications = nativeSlow;

let fiber;
try {
  fiber = ctx.plugin(plugin, { log: false, worker: true, workerEager: true });
  await fiber;
} catch (error) {
  console.log('INFO ctx.plugin error:', error && error.stack || error);
}
const wrapped = desktop.fileApplications;
check(
  'plugin mounts through real Cordis inject and wraps desktop.fileApplications',
  typeof wrapped === 'function' && wrapped.__dshFileAppsCache === true,
  'wrapped=' + String(wrapped && wrapped.__dshFileAppsCache)
);

/* 等 worker 预热（Add-Type 冷编译约 1.1 s）。 */
await sleep(2500);
const TARGET = path.join(REPO, 'test', 'fixtures', 'sample.txt');
const t0 = Date.now();
let apps;
try {
  apps = await desktop.applications({ path: TARGET }, new AbortController().signal);
} catch (error) {
  apps = undefined;
  console.log('INFO applications error:', error && error.message);
}
const first = Date.now() - t0;
check(
  'desktopFiles.applications() returns worker results within the 300ms first-answer wait',
  Array.isArray(apps) && apps.length > 0 && first < 300 && nativeCalls === 0,
  (Array.isArray(apps) ? apps.length + ' apps' : 'no result') + ' in ' + first + 'ms, nativeCalls=' + nativeCalls
);
check(
  'entries keep the NativeFileApplication shape',
  Array.isArray(apps) && apps.every((a) => typeof a.id === 'string' && typeof a.name === 'string' && typeof a.default === 'boolean' && (a.icon === null || String(a.icon).startsWith('data:image/'))),
  Array.isArray(apps) ? apps.map((a) => a.name).join(' | ') : ''
);

let badRequest;
try {
  await desktop.applications({ path: '' }, new AbortController().signal);
} catch (error) {
  badRequest = error;
}
check(
  'official path validation still rejects an empty path before our wrapper',
  badRequest !== undefined && badRequest.code === 'gateway/bad-request' && nativeCalls === 0,
  badRequest === undefined ? 'no error' : badRequest.code + ' ' + badRequest.message
);

if (fiber !== undefined) {
  try { await fiber.dispose(); } catch (error) { console.log('INFO fiber.dispose error:', error && error.message); }
}
/* Cordis 的服务代理每次读取函数属性都会新建 shadow-method Proxy，身份比较要在原始服务实例上做。 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const rawDesktop = desktop[CORDIS_ORIGINAL] ?? desktop;
const restored = desktop.fileApplications;
const restoredRaw = rawDesktop.fileApplications;
check(
  'dispose restores the raw native desktop.fileApplications',
  restoredRaw === nativeSlow && restored.__dshFileAppsCache !== true,
  'rawIdentity=' + String(restoredRaw === nativeSlow) + ', marker=' + String(restored && restored.__dshFileAppsCache)
);
try { await ctx.fiber.dispose(); } catch (error) { console.log('INFO ctx.fiber.dispose error:', error && error.message); }

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURES');
process.exit(failures === 0 ? 0 : 1);
