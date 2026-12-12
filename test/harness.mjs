// dsh-file-apps-cache harness: 用假 controller 验证包装、常驻 worker 与降级链。
// 运行：node test/harness.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../host/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.join(HERE, 'fixtures', 'sample.txt');
const PNG = path.join(HERE, 'fixtures', 'fixture-association-target.png');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log('PASS', name, detail === undefined ? '' : detail);
  else { failures += 1; console.log('FAIL', name, detail === undefined ? '' : detail); }
}

function fakeController(delayMs) {
  const state = { calls: 0, disposed: false };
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

function fakeCtx(controller) {
  const effects = [];
  return {
    sessionController: controller,
    effect(fn, _label) { effects.push(fn()); },
    disposeAll() { while (effects.length > 0) effects.pop()(); }
  };
}

// 1. 常驻 worker：第一次调用就拿到真实结果（不再是空数组）
{
  const controller = fakeController(950);
  const ctx = fakeCtx(controller);
  apply(ctx, { log: false, workerEager: true });
  const wrapped = controller.fileApplications;
  check('wraps the instance property', typeof wrapped === 'function' && wrapped.__dshFileAppsCache === true);

  /* 真实时序：插件在 boot 时 apply，用户右键发生在之后。等预热跑完再测。 */
  await sleep(2500);
  const t0 = Date.now();
  const apps = await wrapped(TARGET, new AbortController().signal);
  const first = Date.now() - t0;
  check('first user right-click returns the real apps', Array.isArray(apps) && apps.length > 0, apps && apps.length + ' apps in ' + first + 'ms');
  check('first user right-click beats the 1000ms provider deadline', first < 1000, first + 'ms');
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
  const controller = fakeController(950);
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
  const controller = fakeController(0);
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
  const controller = fakeController(0);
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
  const controller = fakeController(0);
  const original = controller.fileApplications;
  const ctx = fakeCtx(controller);
  apply(ctx, { enabled: false, log: false });
  check('enabled:false leaves the property untouched', controller.fileApplications === original);
}

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURES');
process.exit(failures === 0 ? 0 : 1);
