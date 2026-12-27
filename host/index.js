import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * dsh-file-apps-cache
 *
 * 背景（一句话）：当前内核（0.3.0-rc.4 起，0.4.0-rc.1 复核未变）里由 dsh-api-workspace-files 的 DesktopFiles 服务负责
 * 文件关联查询；其 applications() 在验证路径后调用实例字段 this.fileApplications，默认是
 * @deepseek-ai/dsh-native-command 的 nativeFileApplications，每次都现起一个 powershell.exe，
 * Add-Type 编译 C#、枚举 Shell 文件关联、逐个抽 32px 图标转 base64，实测约 950-1250 ms。
 * 客户端首次打开某扩展名的菜单只等 300 ms（FIRST_ANSWER_WAIT_MS）。骑线即只显示空的默认行。
 *
 * v0.2.0 的做法（换掉 v0.1.0 的纯 TTL 缓存）：
 *   起一个**常驻** PowerShell 进程，Add-Type 只编译一次，之后每次查询只是 stdin 一行 base64、
 *   stdout 一行 JSON。实测冷启 1097 ms（只在插件装好后发生一次，可预热），之后每次 43-161 ms。
 *   这比缓存正确：结果永远新鲜，第一次右键也有完整菜单。
 *
 * 三层降级链（任何一层坏掉都不会让右键弹 toast）：
 *   1. 常驻 worker 查询（首选，43-161 ms）
 *   2. worker 不可用 → 原始 fileApplications + missRaceMs 抢跑（超时就先返回 []）
 *   3. 抢跑也超时 → 返回 [] 并把结果留给后台写进扩展名 TTL 缓存，下次命中
 *
 * 为什么 worker 的 C# 是抄来的：assets/assoc.cs 取自 @deepseek-ai/dsh-native-command 的
 * WINDOWS_ASSOCIATIONS 同一套 Shell 接口，保证返回形状与官方实现一致（id/name/default/icon
 * 四项，icon 为 data:image/png;base64 或 null）。官方那份的校验规则也照抄，避免把畸形 entry
 * 喂给客户端。
 *
 * 兼容性（v0.3.0 → v0.4.0）：旧内核的服务是 sessionController.fileApplications；0.3.0-rc.4 已移除该方法，
 * 改为 ctx.desktopFiles（DesktopFiles）。插件现在注入 desktopFiles，并替换其 fileApplications
 * 实例字段；applications() 仍由内核负责 canOpenPath 检查、Host 路径验证、错误映射与 abort 语义。
 * 0.4.0-rc.1 复核：DesktopFiles.applications(request: { path }, signal) 与 fileApplications 字段、
 * Cordis 4.3.0 的 Symbol.for('cordis.original') 均未变，故 v0.4.0 无需改代码，仅收紧 engines.dsh 与测试。
 */

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TIMEOUT = Symbol('dsh-file-apps-cache-timeout');
/**
 * Cordis 的服务代理每次读取函数属性都会包一层新的 shadow-method Proxy（createShadowMethod），
 * 所以 `controller.fileApplications === wrapped` 在真实内核里永远为 false，卸载时恢复不了原值。
 * proxy[Symbol.for('cordis.original')] 返回被代理的原始服务实例；在原始实例上读写字段，
 * 身份比较与恢复才是确定的。普通假对象没有这个 symbol，退回对象本身。
 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original');

/** cordis 的 Inject 声明：desktopFiles 就绪后 apply 才会被调用（0.3.0-rc.4 起）。 */
export const inject = ['desktopFiles'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKER = path.join(HERE, '..', 'assets', 'worker.ps1');

const DEFAULTS = {
  enabled: true,
  worker: true,
  workerEager: true,
  workerScript: '',
  workerBudgetMs: 800,
  workerTimeoutMs: 4000,
  workerSpawnTimeoutMs: 20000,
  workerMaxQueue: 8,
  ttlMs: 300000,
  negativeTtlMs: 60000,
  maxEntries: 64,
  missRaceMs: 400,
  fetchTimeoutMs: 8000,
  staleWhileRevalidate: true,
  keyMode: 'extension',
  log: true,
  logHits: false
};

/** 自证日志落点。取不到 DSH_HOME 时退回 ~/.dsh；两者都失败就静默关闭日志。 */
const LOG_PATH = (() => {
  const home = process.env.DSH_HOME;
  if (typeof home === 'string' && home.length > 0) return path.join(home, 'logs', 'file-apps-cache.log');
  try {
    return path.join(os.homedir(), '.dsh', 'logs', 'file-apps-cache.log');
  } catch {
    return undefined;
  }
})();

/** 单行化：日志里不允许出现换行，否则一条记录会被拆成两行。 */
function oneLine(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return text.split(CR).join(' ').split(NL).join(' ');
}

/** 写一行日志。任何异常都吞掉 —— 日志失败绝不影响右键。 */
function trace(enabled, line) {
  if (enabled !== true || LOG_PATH === undefined) return;
  try {
    try {
      const stat = fs.statSync(LOG_PATH);
      if (stat.size > 512 * 1024) fs.writeFileSync(LOG_PATH, '');
    } catch {
      /* 文件不存在或读不到：直接 append 会创建 */
    }
    fs.appendFileSync(LOG_PATH, new Date().toISOString() + ' ' + oneLine(line) + NL);
  } catch {
    /* 忽略 */
  }
}

/** 浅拷贝一份结果，避免客户端拿到缓存本体后顺手改动（例如排序）。 */
function clone(list) {
  if (!Array.isArray(list)) return list;
  return list.map((entry) => (entry !== null && typeof entry === 'object' ? { ...entry } : entry));
}

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/** 官方 @deepseek-ai/dsh-native-command 的等价校验，一字不改地照抄它的判据。 */
const ICON_RE = /^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
function validEntries(value) {
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') return undefined;
    if (typeof entry.id !== 'string' || entry.id.length === 0) return undefined;
    if (typeof entry.name !== 'string') return undefined;
    if (typeof entry.default !== 'boolean') return undefined;
    if (!(entry.icon === null || (typeof entry.icon === 'string' && ICON_RE.test(entry.icon)))) return undefined;
  }
  return value.map((entry) => ({ id: entry.id, name: entry.name, default: entry.default, icon: entry.icon }));
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS };
  if (config !== null && typeof config === 'object') {
    for (const key of Object.keys(config)) {
      if (config[key] !== undefined && config[key] !== null) cfg[key] = config[key];
    }
  }
  const logging = cfg.log !== false;
  trace(logging, 'apply pid=' + process.pid + ' cwd=' + process.cwd());

  if (cfg.enabled === false) {
    trace(logging, 'disabled by config, nothing to do');
    return;
  }
  if (ctx === undefined || ctx === null) return;

  let service;
  try {
    service = ctx.desktopFiles;
  } catch (error) {
    trace(logging, 'cannot read desktopFiles: ' + (error && error.message));
    return;
  }
  if (service === undefined || service === null) {
    trace(logging, 'desktopFiles unavailable, nothing to do');
    return;
  }
  let controller = service;
  try {
    const raw = service[CORDIS_ORIGINAL];
    if (raw !== undefined && raw !== null) controller = raw;
  } catch {
    /* 非 Cordis 代理：直接操作传入对象 */
  }

  const original = controller.fileApplications;
  if (typeof original !== 'function') {
    trace(logging, 'desktopFiles.fileApplications is not a function, nothing to wrap');
    return;
  }
  if (original.__dshFileAppsCache === true) {
    trace(logging, 'already wrapped by an earlier fiber, skip');
    return;
  }

  const keyMode = cfg.keyMode === 'path' ? 'path' : 'extension';
  const ttlMs = positive(cfg.ttlMs, 300000);
  const negativeTtlMs = positive(cfg.negativeTtlMs, 60000);
  const maxEntries = Math.floor(positive(cfg.maxEntries, 64));
  const missRaceMs = positive(cfg.missRaceMs, 400);
  const fetchTimeoutMs = positive(cfg.fetchTimeoutMs, 8000);
  const staleWhileRevalidate = cfg.staleWhileRevalidate !== false;
  const useWorker = cfg.worker !== false;
  const workerScript = typeof cfg.workerScript === 'string' && cfg.workerScript.length > 0 ? cfg.workerScript : DEFAULT_WORKER;
  const workerBudgetMs = positive(cfg.workerBudgetMs, 800);
  const workerTimeoutMs = positive(cfg.workerTimeoutMs, 4000);
  const workerSpawnTimeoutMs = positive(cfg.workerSpawnTimeoutMs, 20000);
  const workerMaxQueue = Math.floor(positive(cfg.workerMaxQueue, 8));

  /** key -> { at, value }，Map 的插入顺序即 LRU 顺序。 */
  const cache = new Map();
  /** key -> 进行中的 Promise，用于合并同一扩展名的并发查询。 */
  const inflight = new Map();
  const stats = { worker: 0, hit: 0, stale: 0, miss: 0, race: 0, error: 0 };

  function keyOf(target) {
    const text = String(target);
    if (keyMode === 'path') return 'path:' + text.toLowerCase();
    const ext = path.win32.extname(text).toLowerCase();
    return ext.length > 0 ? 'ext:' + ext : 'path:' + text.toLowerCase();
  }

  function evict() {
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next();
      if (oldest.done === true) return;
      cache.delete(oldest.value);
    }
  }

  function remember(key, value) {
    if (!Array.isArray(value)) return value;
    cache.delete(key);
    cache.set(key, { at: Date.now(), value: clone(value) });
    evict();
    return value;
  }

  // ── 常驻 worker ────────────────────────────────────────────────────────────
  /** 一个常驻 PowerShell 进程。line 协议：stdin 写 base64 路径，stdout 回一行 JSON。 */
  const worker = {
    child: undefined,
    ready: false,
    starting: undefined,
    queue: [],
    stderr: ''
  };

  function failQueue(reason) {
    while (worker.queue.length > 0) {
      const item = worker.queue.shift();
      clearTimeout(item.timer);
      item.reject(new Error(reason));
    }
  }

  function killWorker(reason) {
    const child = worker.child;
    worker.child = undefined;
    worker.ready = false;
    worker.starting = undefined;
    failQueue(reason);
    if (child !== undefined) {
      try {
        child.stdin.end();
      } catch {
        /* 忽略 */
      }
      try {
        child.kill();
      } catch {
        /* 忽略 */
      }
    }
  }

  function spawnWorker() {
    if (worker.starting !== undefined) return worker.starting;
    if (!fs.existsSync(workerScript)) {
      trace(logging, 'worker script missing: ' + workerScript);
      return Promise.reject(new Error('worker script missing'));
    }
    trace(logging, 'worker starting script=' + workerScript);
    const started = new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', workerScript], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });
      } catch (error) {
        reject(error);
        return;
      }
      worker.child = child;
      worker.stderr = '';
      let stdoutBuffer = '';
      const spawnTimer = setTimeout(() => {
        if (!worker.ready) {
          killWorker('worker spawn timeout');
          reject(new Error('worker spawn timeout'));
        }
      }, workerSpawnTimeoutMs);

      /* 关键：读数与派发都在同一个 accumulate 里，READY 之前的行丢弃。 */
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuffer += chunk;
        let index;
        while ((index = stdoutBuffer.indexOf(NL)) >= 0) {
          const line = stdoutBuffer.slice(0, index).trim();
          stdoutBuffer = stdoutBuffer.slice(index + 1);
          if (line.length === 0) continue;
          if (!worker.ready) {
            if (line === 'READY') {
              clearTimeout(spawnTimer);
              worker.ready = true;
              trace(logging, 'worker ready pid=' + (child.pid === undefined ? '?' : child.pid));
              resolve(true);
            }
            continue;
          }
          const item = worker.queue.shift();
          if (item === undefined) continue;
          clearTimeout(item.timer);
          if (line.startsWith('ERR ')) item.reject(new Error(line.slice(4)));
          else item.resolve(line);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        worker.stderr = (worker.stderr + chunk).slice(-400);
      });
      child.on('error', (error) => {
        clearTimeout(spawnTimer);
        trace(logging, 'worker error ' + (error && error.message));
        killWorker('worker error');
        reject(error);
      });
      child.on('exit', (code, signal) => {
        clearTimeout(spawnTimer);
        const wasReady = worker.ready;
        killWorker('worker exited code=' + code + ' signal=' + signal);
        if (!wasReady) reject(new Error('worker exited before ready'));
        trace(logging, 'worker exit code=' + code + ' signal=' + signal + (worker.stderr ? ' stderr=' + worker.stderr : ''));
      });
    });
    worker.starting = started;
    started.then(
      () => {
        if (worker.starting === started) worker.starting = undefined;
      },
      () => {
        if (worker.starting === started) worker.starting = undefined;
      }
    );
    return started;
  }

  /** 向 worker 发一条查询。worker 未起时先起；队列超长直接拒绝，交给缓存兜底。 */
  function askWorker(target) {
    if (worker.ready) return enqueue(target);
    if (worker.queue.length >= workerMaxQueue) return Promise.reject(new Error('worker queue full'));
    return spawnWorker().then(() => enqueue(target));
  }

  function enqueue(target) {
    return new Promise((resolve, reject) => {
      const item = { resolve, reject, timer: undefined };
      item.timer = setTimeout(() => {
        const at = worker.queue.indexOf(item);
        if (at >= 0) worker.queue.splice(at, 1);
        reject(new Error('worker query timeout'));
      }, workerTimeoutMs);
      worker.queue.push(item);
      try {
        worker.child.stdin.write(Buffer.from(String(target), 'utf8').toString('base64') + NL);
      } catch (error) {
        clearTimeout(item.timer);
        const at = worker.queue.indexOf(item);
        if (at >= 0) worker.queue.splice(at, 1);
        reject(error);
      }
    });
  }

  // ── 降级链 ────────────────────────────────────────────────────────────────
  /** 真正去问系统（原来的慢路径）。同一 key 的并发调用共用一次查询。 */
  function fetchFresh(key, target) {
    const running = inflight.get(key);
    if (running !== undefined) return running;

    const own = new AbortController();
    const timer = setTimeout(() => {
      try {
        own.abort();
      } catch {
        /* 忽略 */
      }
    }, fetchTimeoutMs);

    let task;
    try {
      task = Promise.resolve(original.call(controller, target, own.signal));
    } catch (error) {
      clearTimeout(timer);
      return Promise.reject(error);
    }

    const settled = task.then(
      (value) => {
        clearTimeout(timer);
        return remember(key, value);
      },
      (error) => {
        clearTimeout(timer);
        throw error;
      }
    );
    inflight.set(key, settled);
    const drop = () => {
      if (inflight.get(key) === settled) inflight.delete(key);
    };
    settled.then(drop, drop);
    return settled;
  }

  /** 缓存 + 慢路径抢跑。只有 worker 不可用时才走到这里。 */
  async function fallback(target, signal) {
    const key = keyOf(target);
    const now = Date.now();
    const entry = cache.get(key);

    if (entry !== undefined) {
      const negative = Array.isArray(entry.value) && entry.value.length === 0;
      const ttl = negative ? negativeTtlMs : ttlMs;
      if (now - entry.at < ttl) {
        stats.hit += 1;
        cache.delete(key);
        cache.set(key, entry);
        if (cfg.logHits === true) trace(logging, 'hit key=' + key + ' ageMs=' + (now - entry.at));
        return clone(entry.value);
      }
    }

    let pending;
    try {
      pending = fetchFresh(key, target);
    } catch (error) {
      stats.error += 1;
      trace(logging, 'sync-error key=' + key + ' ' + (error && error.message));
      return entry !== undefined ? clone(entry.value) : [];
    }
    pending.then(
      () => undefined,
      () => undefined
    );

    if (entry !== undefined && staleWhileRevalidate) {
      stats.stale += 1;
      trace(logging, 'stale key=' + key + ' ageMs=' + (now - entry.at) + ' -> serve cached, revalidate in background');
      return clone(entry.value);
    }

    stats.miss += 1;
    const timerBox = { id: undefined };
    const budget = new Promise((resolve) => {
      timerBox.id = setTimeout(() => resolve(TIMEOUT), missRaceMs);
    });

    let value;
    try {
      value = await Promise.race([pending, budget]);
    } catch (error) {
      clearTimeout(timerBox.id);
      stats.error += 1;
      trace(logging, 'error key=' + key + ' ' + (error && error.message));
      return [];
    }
    clearTimeout(timerBox.id);

    if (value === TIMEOUT) {
      stats.race += 1;
      trace(logging, 'cold-miss key=' + key + ' budget=' + missRaceMs + 'ms -> return [] and warm in background');
      return [];
    }
    trace(logging, 'cold-hit key=' + key + ' apps=' + (Array.isArray(value) ? value.length : -1));
    return clone(value);
  }

  /**
   * worker 查询 + 预算竞速。预算内回不来就返回 TIMEOUT，由调用方决定是给 [] 还是给旧缓存。
   * 当前客户端首次打开某扩展名的菜单只等 300 ms（FIRST_ANSWER_WAIT_MS），之后靠 associations
   * 快照的就地刷新补齐；worker 在预算内返回可以让列表在菜单打开后很快填好，而不是一直空着。
   */
  function raceWorker(target, onLate) {
    const pending = askWorker(target);
    pending.then(
      (line) => {
        if (typeof onLate === 'function') onLate(line);
      },
      () => undefined
    );
    const box = { id: undefined };
    const budget = new Promise((resolve) => {
      box.id = setTimeout(() => resolve(TIMEOUT), workerBudgetMs);
    });
    return Promise.race([pending, budget]).then(
      (value) => {
        clearTimeout(box.id);
        return value;
      },
      (error) => {
        clearTimeout(box.id);
        throw error;
      }
    );
  }
  /** 主路径：worker 直查（新鲜、完整），失败才降级。 */
  async function cached(target, signal) {
    if (signal !== undefined && signal !== null && signal.aborted === true) return [];
    if (useWorker) {
      try {
        /* 预算内没回来时，后台那次结果照样写进缓存，下一次右键就命中了。 */
        const line = await raceWorker(target, (late) => {
          try {
            const lateEntries = validEntries(JSON.parse(late));
            if (lateEntries !== undefined) remember(keyOf(target), lateEntries);
          } catch {
            /* 忽略 */
          }
        });
        if (line !== TIMEOUT) {
          const parsed = validEntries(JSON.parse(line));
          if (parsed !== undefined) {
            stats.worker += 1;
            remember(keyOf(target), parsed);
            if (cfg.logHits === true) trace(logging, 'worker-hit key=' + keyOf(target) + ' apps=' + parsed.length);
            return clone(parsed);
          }
          trace(logging, 'worker returned invalid entries, falling back');
        } else {
          stats.race += 1;
          const held = cache.get(keyOf(target));
          trace(logging, 'worker-budget key=' + keyOf(target) + ' budget=' + workerBudgetMs + 'ms -> ' + (held === undefined ? 'return [] and keep waiting' : 'serve cached'));
          return held === undefined ? [] : clone(held.value);
        }
      } catch (error) {
        stats.error += 1;
        trace(logging, 'worker-fail ' + (error && error.message) + ' -> fallback');
      }
    }
    return fallback(target, signal);
  }

  const wrapped = function fileApplications(target, signal) {
    return cached(target, signal);
  };
  wrapped.__dshFileAppsCache = true;

  ctx.effect(() => {
    controller.fileApplications = wrapped;
    trace(
      logging,
      'wrapped keyMode=' + keyMode + ' worker=' + useWorker + ' script=' + workerScript + ' workerTimeoutMs=' + workerTimeoutMs + ' fallbackRaceMs=' + missRaceMs
    );
    /* 预热：插件装好后的 1.1 秒用来编译 C#，别留到用户第一次右键。 */
    if (useWorker && cfg.workerEager !== false) {
      spawnWorker()
        .then(() => askWorker(process.execPath).then(
          (line) => {
            const parsed = validEntries(JSON.parse(line));
            trace(logging, 'worker warmup apps=' + (parsed === undefined ? 'invalid' : parsed.length));
          },
          (error) => trace(logging, 'worker warmup failed ' + (error && error.message))
        ))
        .catch((error) => trace(logging, 'worker eager spawn failed ' + (error && error.message)));
    }
    return () => {
      if (controller.fileApplications === wrapped) controller.fileApplications = original;
      cache.clear();
      inflight.clear();
      killWorker('plugin disposed');
      trace(logging, 'restored stats=' + JSON.stringify(stats));
    };
  }, 'dsh-file-apps-cache: file applications worker + cache');

  trace(logging, 'ready');
}
