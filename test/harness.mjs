// dsh-file-apps-cache harness: 用假 desktopFiles 服务验证包装、常驻 worker 与降级链。
// 运行：node test/harness.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, inject } from '../host/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.join(HERE, 'fixtures', 'sample.txt');
const PNG = path.join(HERE, 'fixtures', 'fixture-association-target.png');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('PASS', name, detail === undefined ? '' : detail);
  else { failures += 1; console.log('FAIL', name, detail === undefined ? '' : detail); }
}

function fakeDesktopFiles(delayMs) {
  const state = { calls: 0 };
  return {
    state,
    async fileApplications(target, signal) {
      state.calls += 1;
      await sleep(delayMs);
      if (signal && signal.aborted) throw new Error('aborted');
      return [{ id: 'slow:' + target, name: 'slow', default: true, icon: null }];
    }
  };
}

/** 模拟 0.3.0-rc.4 的 Cordis 上下文：服务名是 desktopFiles，没有 sessionController。 */
function fakeCtx(desktopFiles) {
  const effects = [];
  return {
    desktopFiles,
    effect(fn, _label) { effects.push(fn()); },
    disposeAll() { while (effects.length > 0) effects.pop()(); }
  };
}

// 0. 依赖声明对准当前内核的服务名
check(
  'declares the current desktopFiles service dependency',
  Array.isArray(inject) && inject.length === 1 && inject[0] === 'desktopFiles',
  JSON.stringify(inject)
);

// 1. 常驻 worker：第一次调用就拿到真实结果（不再是空数组）
{
  const controller = fakeDesktopFiles(950);
  const ctx = fakeCtx(controller);
  apply(ctx, { log: false, workerEager: true });
  const wrapped = controller.fileApplications;
  check('wraps desktopFiles.fileApplications', typeof wrapped === 'function' && wrapped.__dshFileAppsCache === true);

  /* 真实时序：插件在 boot 时 apply，用户右键发生在之后。等预热跑完再测。 */
  await sleep(2500);
  const t0 = Date.now();
  const apps = await wrapped(TARGET, new AbortController().signal);
  const first = Date.now() - t0;
  check('first user right-click returns the real apps', Array.isArray(apps) && apps.length > 0, apps && apps.length + ' apps in ' + first + 'ms');
  check('first answer is ready within the client 300ms first-answer wait', first < 300, first + 'ms');
  check('shape matches native contract', apps.every((a) => typeof a.id === 'string' && typeof a.name === 'string' && typeof a.default === 'boolean' && (a.icon === null || String(a.icon).startsWith('data:image/'))));

  const t1 = Date.now();
  const again = await wrapped(PNG, new AbortController().signal);
  check('second (warm) call is fast', Date.now() - t1 < 600, (Date.now() - t1) + 'ms, ' + again.length + ' apps');
  check('different extension gets its own result', again.length > 0 && again !== apps);

  check('original never called while worker is healthy', controller.state.calls === 0, 'calls=' + controller.state.calls);

  ctx.disposeAll();
  check('dispose restores the original', controller.fileApplications !== wrapped);
}

// 2. worker 关闭时退回缓存 + 抢跑
{
  const controller = fakeDesktopFiles(950);
  const ctx = fakeCtx(controller);
  apply(ctx, { log: false, worker: false, missRaceMs: 300 });
  const wrapped = controller.fileApplications;
  const t0 = Date.now();
  const first = await wrapped(TARGET, new AbortController().signal);
  const elapsed = Date.now() - t0;
  check('fallback cold-miss returns [] within the race budget', Array.isArray(first) && first.length === 0 && elapsed < 600, elapsed + 'ms');
  await sleep(1200);
  const second = await wrapped(TARGET, new AbortController().signal);
  check('fallback serves the warmed value on the second call', Array.isArray(second) && second.length === 1, JSON.stringify(second));
  check('fallback queried the original exactly once', controller.state.calls === 1, 'calls=' + controller.state.calls);
  ctx.disposeAll();
}

// 3. 已经 abort 的 signal 直接短路
{
  const controller = fakeDesktopFiles(0);
  const ctx = fakeCtx(controller);
  apply(ctx, { log: false, worker: false });
  const wrapped = controller.fileApplications;
  const ac = new AbortController();
  ac.abort();
  const out = await wrapped(TARGET, ac.signal);
  check('aborted signal short-circuits to []', Array.isArray(out) && out.length === 0 && controller.state.calls === 0);
  ctx.disposeAll();
}

// 4. 返回的是副本，客户端改它不影响缓存
{
  const controller = fakeDesktopFiles(0);
  const ctx = fakeCtx(controller);
  apply(ctx, { log: false, worker: false, missRaceMs: 500 });
  const wrapped = controller.fileApplications;
  const a = await wrapped(TARGET, new AbortController().signal);
  a[0].name = 'mutated';
  const b = await wrapped(TARGET, new AbortController().signal);
  check('cached entries are cloned per call', b[0].name !== 'mutated', b[0].name);
  ctx.disposeAll();
}

// 5. enabled:false 完全不碰 controller
{
  const controller = fakeDesktopFiles(0);
  const original = controller.fileApplications;
  const ctx = fakeCtx(controller);
  apply(ctx, { enabled: false, log: false });
  check('enabled:false leaves the property untouched', controller.fileApplications === original);
}

// 6. 旧形状（只有 sessionController）不再被当成宿主服务，也不会抛错
{
  const controller = fakeDesktopFiles(0);
  const original = controller.fileApplications;
  const effects = [];
  let threw = false;
  try {
    apply({ sessionController: controller, effect(fn) { effects.push(fn); } }, { log: false, worker: false });
  } catch {
    threw = true;
  }
  check('legacy sessionController-only context is left untouched', !threw && controller.fileApplications === original && effects.length === 0);
}

// 7. 服务缺失时安静退出，不注册 effect
{
  const effects = [];
  let threw = false;
  try {
    apply({ effect(fn) { effects.push(fn); } }, { log: false, worker: false });
  } catch {
    threw = true;
  }
  check('missing desktopFiles is a silent no-op', !threw && effects.length === 0);
}

// 8. Cordis 式可追踪服务代理：每次读函数属性都得到新的 shadow-method Proxy，
//    身份比较与卸载恢复必须在 cordis.original 指向的原始实例上做。
{
  const CORDIS_ORIGINAL = Symbol.for('cordis.original');
  const raw = fakeDesktopFiles(0);
  const rawOriginal = raw.fileApplications;
  const traceable = new Proxy(raw, {
    get(target, prop) {
      if (prop === CORDIS_ORIGINAL) return target;
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return new Proxy(value, {}); // 每次读取一个新的 callable Proxy，模拟 createShadowMethod
    },
    set(target, prop, value) { return Reflect.set(target, prop, value); }
  });
  check('traceable reads do not preserve function identity', traceable.fileApplications !== traceable.fileApplications);
  const ctx = fakeCtx(traceable);
  apply(ctx, { log: false, worker: false });
  const wrapped = traceable.fileApplications;
  check('wrapper is installed on the raw target behind the traceable proxy', wrapped.__dshFileAppsCache === true && raw.fileApplications.__dshFileAppsCache === true);
  ctx.disposeAll();
  check(
    'dispose restores the raw original behind a traceable proxy',
    raw.fileApplications === rawOriginal && traceable.fileApplications.__dshFileAppsCache !== true,
    'rawRestored=' + String(raw.fileApplications === rawOriginal)
  );
}

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURES');
process.exit(failures === 0 ? 0 : 1);
