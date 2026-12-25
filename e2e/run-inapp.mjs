/**
 * 应用内驱动 e2e 编排器（真窗口 + 真 Rust 后端 + 真 LUMEN sidecar）。
 *
 * 为什么不用 Playwright：本机 WebView2 的 `--remote-debugging-port` **只服务
 * 第一个 HTTP 请求**，第二个请求（`/json/list`）就永久卡死 → `connectOverCDP`
 * 必然超时（详见 `.plan/lumen-preset-autotone-console-diagnosis-2026-10-15.md`）。
 * 旧编排器 `e2e/run.mjs` 仍在等 CDP 页面 target，因此在本机只会白等到超时。
 *
 * 因此改为：**应用内**执行场景（`src/devtools/e2eRunner.ts`）→ 每步日志同源
 * POST 到 Vite 的 `/__e2e_log` → 本脚本读 `e2e/.tmp/e2e-app.log` 断言 UI 部分，
 * 并直接读文件系统断言落盘与清单（浏览器里读不到目录，账实对账必须在这边做）。
 *
 * 用法：
 *   node e2e/run-inapp.mjs --scenario=render-export
 *   node e2e/run-inapp.mjs --scenario=lumen-preset
 *   node e2e/run-inapp.mjs --scenario=session-restore
 *   node e2e/run-inapp.mjs --scenario=thumb-cache
 *   node e2e/run-inapp.mjs --scenario=render-export --timeout=600000
 *
 * 退出码：全绿 0，断言失败 1，启动/超时 2。
 *
 * 注意：启动前会 `killApp()` 收掉本机正在跑的 gallery-culling（含手动开的），
 * 这是既有 e2e 行为 —— 1420 端口只允许一个实例，不允许两个并存。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  spawnDevTree,
  killApp,
  killDevTree,
  closeAppGracefully,
  waitForLog,
  resetE2eDataDir,
  E2E_DATA_DIR,
  REAL_DEV_DB,
  PROJECT_ROOT,
} from './lib/app.mjs';
import { generateFixtures, JPG, RAW, OUT } from './fixtures/generate.mjs';
import { prepareDetailRaw } from './lib/real-raw.mjs';
import {
  evaluateExpectedAssertions,
  expectedForScenario,
  parseAssertionLines,
} from './lib/assertions.mjs';
import { parseT3Reading } from './lib/thumbReading.mjs';

const LOG_FILE = path.join(PROJECT_ROOT, 'e2e', '.tmp', 'e2e-app.log');
const DEV_LOG = path.join(PROJECT_ROOT, 'e2e', '.tmp', 'tauri-dev.log');

const argv = process.argv.slice(2);
const arg = (k) => argv.find((a) => a.startsWith('--' + k + '='))?.split('=')[1];

const scenario = arg('scenario') || 'render-export';
const timeoutMs = Number(arg('timeout') || 20 * 60_000);
/** 真实素材目录：`detail-1to1` 可显式指定；留空则自动探测 `~/Pictures/Camera Roll`。 */
const rawDir = arg('raw-dir') || process.env.GALLERY_REAL_RAW_DIR || '';

/** 极简断言收集器：每条 check 立即打印，最后汇总失败明细。 */
function createReporter() {
  const rows = [];
  return {
    check(name, ok, detail) {
      rows.push({ name, ok: !!ok, detail });
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' :: ' + detail : ''}`);
      return !!ok;
    },
    note(msg) {
      console.log('  ·  ' + msg);
    },
    summary() {
      const failures = rows.filter((r) => !r.ok);
      return { total: rows.length, failed: failures.length, failures };
    },
  };
}

/** 读文件尾部（诊断用；读不到返回空串而不是抛错）。 */
function tailOf(file, n = 2000) {
  try {
    return fs.readFileSync(file, 'utf8').slice(-n);
  } catch {
    return '';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 用 python sqlite3 读 sessions 表（issue #108 复现命令的同一口径）。
 *
 * 编排器侧读库，不经浏览器 —— 浏览器里读不到目录，账实对账必须在这边做。
 * 返回 [[jpg_folder, last_index], …]；库文件不存在返回 []。
 */
function readSessionsTable() {
  const db = path.join(E2E_DATA_DIR, 'gallery_culling.db');
  if (!fs.existsSync(db)) return [];
  const script = [
    'import sqlite3,sys,json',
    'rows = sqlite3.connect(sys.argv[1]).execute(',
    '  "select jpg_folder,last_index from sessions").fetchall()',
    'print(json.dumps(rows))',
  ].join('\n');
  const out = execFileSync('python', ['-c', script, db], { encoding: 'utf8' });
  return JSON.parse(out);
}

/**
 * sessions 表里某目录的 last_index。
 *
 * 键归一化与 Rust `normalize_session_key` 同口径（正斜杠 + 去尾分隔符 + 小写），
 * 否则 Windows 下 `C:\...` 与库里存的小写正斜杠键对不上，会误判成「没有记录」。
 */
function sessionLastIndex(jpgFolder) {
  const norm = (p) =>
    String(p)
      .trim()
      .replace(/[/\\]+$/, '')
      .replace(/\\/g, '/')
      .toLowerCase();
  const row = readSessionsTable().find((r) => norm(r[0]) === norm(jpgFolder));
  return row ? row[1] : null;
}

/** 缩略图缓存目录快照：文件名 -> `size:mtimeMs`（mtime 变 = 重新生成过）。 */
function snapshotCacheDir() {
  const dir = path.join(E2E_DATA_DIR, 'cache');
  const snap = {};
  if (!fs.existsSync(dir)) return snap;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    try {
      const st = fs.statSync(p);
      if (st.isFile()) snap[f] = `${st.size}:${st.mtimeMs}`;
    } catch {
      /* 竞态删除忽略 */
    }
  }
  return snap;
}

const sameSnap = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** 超时 / 失败路径的诊断输出 + 硬收尾（与既有超时分支同口径）。 */
async function dumpTailsAndKill() {
  console.error('--- e2e-app.log 尾部 ---\n' + (tailOf(LOG_FILE, 1500) || '(空)'));
  console.error('--- tauri-dev.log 尾部 ---\n' + (tailOf(DEV_LOG) || '(空)'));
  await closeAppGracefully().catch(() => {});
  killApp();
}

/** 需要两段进程（首启 → 优雅关闭 → 同数据目录重开）的场景。 */
const RESTART_SCENARIOS = ['session-restore', 'thumb-cache'];

/**
 * 真实开发库的指纹：`size + mtimeMs + sha256`（issue #81）。
 *
 * 三者都要：只看 mtime 会把「checkpoint 改了时间但内容没变」误判成写入，
 * 只看内容又会漏掉「打开顺手写了一下又改回来」——而这条断言要证明的是
 * **一个字节都没碰**。库本来就不存在时返回 `absent`，e2e 也不该把它建出来。
 */
function dbFingerprint(file) {
  try {
    const st = fs.statSync(file);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    return `${st.size}:${st.mtimeMs}:${hash}`;
  } catch {
    return 'absent';
  }
}

/**
 * 成片导出的落盘与清单对账。
 *
 * 断言的是**账实一致性**，不是「渲出来几张」：夹具里走 RAW 的那几张必然失败
 * （RAW 是 JPEG 改后缀），纯 JPG 那几张能否成功取决于引擎，写死就会变成脆断言。
 * 真正必须成立的是：清单说的和磁盘上的一致、失败项没有偷偷落地、没有半成品残留。
 */
function checkRenderOutput(log, R) {
  const files = fs.readdirSync(OUT);
  R.note('OUT: ' + (files.join(', ') || '(空)'));

  R.check(
    '无残留临时目录',
    !files.some((f) => f.includes('.gallery-export-tmp-')),
    files.join(','),
  );
  R.check('写入 .gallery-export.json', files.includes('.gallery-export.json'));

  const manifestPath = path.join(OUT, '.gallery-export.json');
  if (!fs.existsSync(manifestPath)) return;

  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  R.note('清单: ' + JSON.stringify(m).slice(0, 400));

  R.check('清单 mode=render', m.mode === 'render', String(m.mode));
  R.check('清单 render.format=jpg', m.render?.format === 'jpg', JSON.stringify(m.render));
  R.check(
    '清单未出现 longEdge（选的是「原始」）',
    !!m.render && !('longEdge' in m.render),
    JSON.stringify(m.render),
  );

  const items = m.items || [];
  const results = items.map((i) => i.result);
  R.check('清单非空', items.length > 0);
  // 渲染模式不得复用复制模式的词 —— 用户要能一眼看出这批是渲出来的
  R.check('渲染模式不复用 copied 一词', !results.includes('copied'), results.join(','));
  R.check(
    '逐项结果只在 rendered|failed 中',
    results.every((r) => r === 'rendered' || r === 'failed'),
    results.join(','),
  );

  const rendered = items.filter((i) => i.result === 'rendered');
  const failed = items.filter((i) => i.result === 'failed');
  const missing = rendered.filter((i) => !fs.existsSync(i.dst));
  const leaked = failed.filter((i) => fs.existsSync(i.dst));

  R.check(
    `rendered 项均已落地（${rendered.length}）`,
    missing.length === 0,
    missing.map((i) => i.dst).join(','),
  );
  R.check(
    `failed 项均未落地（${failed.length}）`,
    leaked.length === 0,
    leaked.map((i) => i.dst).join(','),
  );

  const expectStatus = failed.length ? 'failed' : 'completed';
  R.check(
    `清单 status 与失败数一致（期望 ${expectStatus}）`,
    m.status === expectStatus,
    String(m.status),
  );

  // 结果条读数 vs 清单：两处口径必须一致，否则用户看到的数与磁盘上的数对不上
  const reading = log.match(/读数 exported=(\d+) failed=(\d+)/);
  if (!reading) {
    R.check('解析到结果条读数', false, '日志里没有「读数 exported=…」行');
    return;
  }
  R.check(
    `结果条「已生成」数 = 清单 rendered 数（${reading[1]}）`,
    Number(reading[1]) === rendered.length,
    `日志=${reading[1]} 清单=${rendered.length}`,
  );
  R.check(
    `结果条「失败」数 = 清单 failed 数（${reading[2]}）`,
    Number(reading[2]) === failed.length,
    `日志=${reading[2]} 清单=${failed.length}`,
  );
}

/**
 * 读 JPEG 的像素尺寸（只认 SOF 段）。
 *
 * 不为一条断言引入 sharp 之类的原生依赖；JPEG 的 SOF 解析只有二十行。
 * 读不出来返回 null（调用方当失败处理，别静默放过）。
 */
function jpegSize(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    // SOF0/1/2/3、5/6/7、9/10/11、13/14/15（排除 DHT=C4、JPG=C8、DAC=CC）
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (i + 3 >= buf.length) return null;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

/** 细节缓存目录：跟随 `GALLERY_DATA_DIR`（issue #81/#107 的同一口径）。
 *
 * 不能写 `项目根/src-tauri/app_cache`：e2e 数据目录被隔离到 `e2e/.tmp/data`，
 * 缓存实际落在 `<data>/cache/gallery/lumen`。旧写死路径在场景首次跑通时
 * 会把「产物存在」误报成失败（issue #212 实测）。 */
function detailCacheDir() {
  return path.join(E2E_DATA_DIR, 'cache', 'gallery', 'lumen');
}

/**
 * FR-05 的落盘断言：细节缓存里必须是**原生尺寸**的 JPEG。
 *
 * 只认磁盘，不看日志：UI 说「已生成」和文件真的存在是两件事。
 * 长边 ≥4000 是这条用例的核心 —— 1600 预览再怎么拉大也到不了这个数，
 * 所以它能区分「真 1:1」和「把预览放大」。
 */
function checkDetailCache(R) {
  const dir = detailCacheDir();
  const all = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const details = all.filter((f) => f.endsWith('_detail_lumen.jpg'));
  R.note(`细节缓存 ${details.length} 份：${details.slice(0, 4).join(', ') || '(空)'}`);
  R.check('细节缓存产物存在', details.length >= 1, `目录 ${dir}`);

  const bad = [];
  for (const f of details) {
    const p = path.join(dir, f);
    const size = fs.statSync(p).size;
    const dim = jpegSize(p);
    if (!dim) bad.push(`${f}: 不是可解析的 JPEG`);
    else if (Math.max(dim.width, dim.height) < 4000)
      bad.push(`${f}: ${dim.width}x${dim.height}（像是预览放大）`);
    if (size < 1_000_000) bad.push(`${f}: ${size}B`);
  }
  R.check('每份细节都是原生尺寸且 >1MB', bad.length === 0, bad.join(' | '));

  const leftovers = all.filter((f) => f.includes('_detail_lumen.tmp.'));
  R.check('没有残留的临时文件', leftovers.length === 0, leftovers.join(','));
}

/**
 * 两段进程场景的编排（issue #108 / #107 的「重启」接线）。
 *
 * 为什么不走 `lib/app.mjs` 的 `restartApp`：它靠 CDP 重连页面，而本机 WebView2
 * 的 CDP 端口只服务第一个请求（见文件头说明）。这里走**应用内驱动的零 CDP
 * 重启路径**：`closeAppGracefully`（真窗口优雅关窗，触发 onCloseRequested →
 * 会话 flush）→ `killDevTree`（整棵回收，否则 npm/vite 残留抢 1420）→
 * `spawnDevTree` 同数据目录重开。**数据目录中途不能重置** —— 会话恢复与缓存
 * 复用要证明的正是「跨进程活着」。
 *
 * 段间硬断言（python 读库 / 磁盘缓存快照）由本函数直接做并写进同一个 R；
 * 返回拼接后的全量日志（两段都在同一份 e2e-app.log 里）供 [A] 段解析。
 * 超时返回 null（调用方 exit 2）。
 */
async function runRestartScenario(scenario, commonEnv, R, timeoutMs) {
  const envFor = (phase) => ({
    ...commonEnv,
    VITE_E2E_PHASE: phase,
  });

  console.log('--- 启动应用（phase 1 / 首启）---');
  await spawnDevTree({ logFile: DEV_LOG, extraEnv: envFor('1') });
  let hit = await waitForLog(LOG_FILE, (c) => /=== e2e phase1 done \(/.test(c), { timeoutMs });
  if (!hit) {
    console.error(`\nphase 1 未在 ${Math.round(timeoutMs / 1000)}s 内结束。`);
    await dumpTailsAndKill();
    return null;
  }
  const log1 = hit.content;
  console.log(`phase 1 结束（${Math.round(hit.elapsedMs / 1000)}s）`);

  let expectIndex = -1;
  let expectBase = '';
  let expectThumb = '';
  let snap1 = null;

  console.log("\n[B'] 段间硬断言（python sqlite / 磁盘缓存快照）");
  if (scenario === 'session-restore') {
    const s1 = log1.match(/counter=(\d+) \/ (\d+) base=(\S+)/);
    R.check(
      'S1 解析到 phase 1 实测读数（counter / base）',
      !!s1,
      s1 ? `${s1[1]} / ${s1[2]} base=${s1[3]}` : '日志里没有 S1 读数行',
    );
    if (s1) {
      expectIndex = Number(s1[1]) - 1;
      expectBase = s1[3];
    }
    const preClose = sessionLastIndex(JPG);
    R.check(
      'S2 关闭前 python sqlite 读 last_index = N-1',
      preClose === expectIndex,
      `db=${preClose} 期望=${expectIndex}`,
    );
  } else {
    snap1 = snapshotCacheDir();
    const t1 = log1.match(/冷启动 IPC=(\d+) 可见格子=(\d+)/);
    R.check(
      'T1 解析到冷启动读数',
      !!t1,
      t1 ? `IPC=${t1[1]} 格子=${t1[2]}` : '日志里没有 T1 读数行',
    );
    if (t1) {
      R.check(
        'T2 磁盘缓存文件数 = 冷启动 IPC 数（phase 1 不变量；变异杀灭在 T7/T6/T6b）',
        Object.keys(snap1).length === Number(t1[1]),
        `磁盘=${Object.keys(snap1).length} IPC=${t1[1]}`,
      );
    }
    const t4 = log1.match(/切面板回来 IPC=(\d+)（切前 (\d+)）/);
    R.check(
      'T4 切面板回来 IPC 计数不涨（编排器侧重读日志对账）',
      !!t4 && Number(t4[1]) === Number(t4[2]),
      t4 ? `${t4[1]} vs ${t4[2]}` : '日志里没有 T4 读数行',
    );
    // T7 的期望值 = phase 1 异写法探键（T3）实际返回的缓存文件名。phase 2
    // 的冷索引探键必须钉这个「外部真值」——不能同进程内互比（PathBuf 组件比较
    // 会把两次调用互相吸收，2026-11-10 三次实测变异活着但互比仍同哈希）。
    // issue #190 缺陷 B：解析抽成纯函数（`./lib/thumbReading.mjs`），容忍路径 /
    // 文件名里的空格、全角括号与中文标点；旧 `\S+` 跨不过空格会整条 match 落空。
    const t3 = parseT3Reading(log1);
    R.check(
      'T3 解析到 phase 1 异写法探键返回的缓存文件名（phase 2 T7 期望值）',
      !!t3,
      t3 ? `alt=${t3.alt} ret=${t3.ret}` : '日志里没有 T3 读数行',
    );
    expectThumb = t3 ? t3.ret : '';
  }

  console.log('--- 优雅关闭并重启（in-app 路径，零 CDP）---');
  await closeAppGracefully();
  killDevTree();
  await sleep(1500);

  if (scenario === 'session-restore') {
    const postClose = sessionLastIndex(JPG);
    R.check(
      'S3 优雅关闭后 last_index 仍 = N-1（close flush 未丢未覆盖）',
      postClose === expectIndex,
      `db=${postClose} 期望=${expectIndex}`,
    );
  }

  const phase2Env = envFor('2');
  if (scenario === 'session-restore') {
    phase2Env.VITE_E2E_EXPECT_INDEX = String(expectIndex);
    phase2Env.VITE_E2E_EXPECT_BASE = expectBase;
  }
  if (scenario === 'thumb-cache') {
    phase2Env.VITE_E2E_EXPECT_THUMB = expectThumb;
  }
  // 诊断（2026-11-10 T7 未注入排查）：把编排器内存里的值与将要下发的 env 打出来，
  // 与 vite 端 [e2e-endpoint] 就绪行、应用侧 [boot-v2] 行三处对账，定位断点。
  console.log(
    `[phase2-env] scenario=${scenario} VITE_E2E_PHASE=${phase2Env.VITE_E2E_PHASE} ` +
      `VITE_E2E_EXPECT_THUMB=${JSON.stringify(phase2Env.VITE_E2E_EXPECT_THUMB)} ` +
      `(t3=${JSON.stringify(expectThumb)})`,
  );
  console.log('--- 启动应用（phase 2 / 重启后）---');
  await spawnDevTree({ logFile: DEV_LOG, extraEnv: phase2Env });

  if (scenario === 'session-restore') {
    // 核心断言窗口：启动防抖（500ms）早已定型，此刻读库最能说明「未被 0 覆盖」。
    hit = await waitForLog(
      LOG_FILE,
      (c) => /=== e2e startup-settled \(session-restore\) ===/.test(c),
      { timeoutMs: 90_000 },
    );
    if (!hit) {
      console.error('\nphase 2 未等到 startup-settled 标记。');
      await dumpTailsAndKill();
      return null;
    }
    const startup = sessionLastIndex(JPG);
    R.check(
      'S5 启动防抖窗后 python sqlite 读 last_index 仍 = N-1（未被 0 覆盖）',
      startup === expectIndex,
      `db=${startup} 期望=${expectIndex}`,
    );
  } else {
    hit = await waitForLog(LOG_FILE, (c) => /=== e2e thumb restart-settled ===/.test(c), {
      timeoutMs: 120_000,
    });
    if (!hit) {
      console.error('\nphase 2 未等到 thumb restart-settled 标记。');
      await dumpTailsAndKill();
      return null;
    }
    const snapMid = snapshotCacheDir();
    R.check(
      'T6 磁盘缓存跨重启复用（文件集 + size + mtime 全不变）',
      !!snap1 && sameSnap(snap1, snapMid),
      `phase1=${JSON.stringify(snap1).slice(0, 240)} phase2=${JSON.stringify(snapMid).slice(0, 240)}`,
    );
  }

  hit = await waitForLog(LOG_FILE, (c) => /=== e2e done \(/.test(c), { timeoutMs });
  if (!hit) {
    console.error(`\nphase 2 未在 ${Math.round(timeoutMs / 1000)}s 内结束。`);
    await dumpTailsAndKill();
    return null;
  }
  console.log(`phase 2 结束（${Math.round(hit.elapsedMs / 1000)}s）`);

  if (scenario === 'thumb-cache') {
    const t5 = hit.content.match(/重开后 IPC=(\d+) 可见格子=(\d+)/);
    R.check('T5 解析到重开读数', !!t5, t5 ? `IPC=${t5[1]} 格子=${t5[2]}` : '日志里没有 T5 读数行');
    if (t5) {
      R.check(
        'T5b 重开后每格仍恰好一次 IPC（前端重发但无重复）',
        Number(t5[1]) === Number(t5[2]),
        `IPC=${t5[1]} 格子=${t5[2]}`,
      );
    }
    const snapFinal = snapshotCacheDir();
    R.check('T6b 场景收尾时磁盘缓存仍未变', sameSnap(snap1, snapFinal), '见 T6 明细');
  } else {
    const final = sessionLastIndex(JPG);
    R.check(
      'S10 场景收尾 python sqlite 读 last_index 仍 = N-1',
      final === expectIndex,
      `db=${final} 期望=${expectIndex}`,
    );
  }

  return hit.content;
}

async function main() {
  const t0 = Date.now();
  console.log(`=== 应用内 e2e：${scenario} ===`);

  console.log('--- 重建测试素材 ---');
  const fx = generateFixtures();
  console.log('素材：' + fx.root);

  // detail-1to1 要**真实 ARW**：夹具里的 RAW 是 JPEG 改后缀，photo.export
  // 解不出图，1:1 永远走不到 —— 用夹具跑出来的「通过」毫无意义。
  // 不写死绝对目录：显式 `--raw-dir` / `GALLERY_REAL_RAW_DIR` 优先，留空则
  // 自动探测 `~/Pictures/Camera Roll`，只把选中的两张硬链接到 e2e/.tmp/realraw。
  let detailRaw = '';
  let detailNames = '';
  if (scenario === 'detail-1to1') {
    const prepared = prepareDetailRaw({
      explicitDir: rawDir,
      dest: path.join(PROJECT_ROOT, 'e2e', '.tmp', 'realraw'),
    });
    if (!prepared.ok) {
      console.error(prepared.message);
      return 2;
    }
    detailRaw = prepared.dir;
    detailNames = prepared.names.join(',');
    console.log(`真实 RAW：${prepared.sourceDir} → ${detailNames}（已链接到 ${detailRaw}）`);
  }

  // issue #75：引擎下载失败场景要一个「坏下载源」+ 干净缓存目录。
  // 本地起服务而不是断网：断网会让错误文案依赖代理/系统环境，不确定；
  // 返回 200 + 长度不对的内容，命中「zip 大小不符」这条确定路径。
  let badEngineServer = null;
  let engineCacheDir = '';
  let engineUrl = '';
  if (scenario === 'engine-download') {
    engineCacheDir = path.join(PROJECT_ROOT, 'e2e', '.tmp', 'engine-cache');
    fs.rmSync(engineCacheDir, { recursive: true, force: true });
    badEngineServer = http.createServer((_req, res) => {
      const body = Buffer.from('this is not a lumen-cli zip');
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(body.length),
      });
      res.end(body);
    });
    await new Promise((resolve) => badEngineServer.listen(0, '127.0.0.1', resolve));
    const port = badEngineServer.address().port;
    engineUrl = `http://127.0.0.1:${port}/lumen-cli-1.6.0-win-x64.zip`;
    console.log(`坏引擎服务：${engineUrl}（缓存目录 ${engineCacheDir}）`);
  }

  // 先收上一轮（含 vite）再清空日志：否则旧 vite 会在清空后继续追加，
  // 上一轮的 `=== e2e done` 会让 waitForLog 立刻假命中。
  killApp();

  // issue #81：数据隔离。先给真实开发库拍指纹（必须在上面的 killApp 之后 ——
  // 关闭旧实例时的 WAL checkpoint 会改 mtime），再重建 e2e 自己的空库目录。
  const realDbBefore = dbFingerprint(REAL_DEV_DB);
  const dataDir = resetE2eDataDir();
  console.log(`--- e2e 数据目录（隔离）：${dataDir} ---`);

  // 细节缓存必须清空：留着上一轮产物，「首次 ≤10s」就变成在测缓存命中，
  // D2「此时还是预览」也会直接红 —— 这条用例的全部意义就是**真渲染**那一次。
  if (scenario === 'detail-1to1') {
    const cacheDir = detailCacheDir();
    const stale = fs.existsSync(cacheDir)
      ? fs.readdirSync(cacheDir).filter((f) => f.includes('_detail_lumen'))
      : [];
    for (const f of stale) fs.rmSync(path.join(cacheDir, f), { force: true });
    console.log(`清空细节缓存 ${stale.length} 份（首次必须走真渲染）`);
  }

  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  fs.writeFileSync(LOG_FILE, '', 'utf8');

  const commonEnv = {
    VITE_E2E_SCENARIO: scenario,
    VITE_E2E_JPG: JPG,
    VITE_E2E_RAW: scenario === 'detail-1to1' ? detailRaw : RAW,
    VITE_E2E_MIXED: fx.mixedDir,
    // #105：格头拥挤夹具（107 张）。只有 ui-contract 场景的几何断言读它。
    VITE_E2E_WIDE: fx.wideDir,
    VITE_E2E_OUT: OUT,
    VITE_E2E_NAMES: detailNames,
    // issue #75：只有 engine-download 场景才覆盖下载源与缓存根目录；
    // 其余场景保持真实应用行为（缓存缺失时从 Release 资产下载）。
    ...(engineUrl
      ? {
          GALLERY_ENGINE_URL: engineUrl,
          GALLERY_ENGINE_CACHE_DIR: engineCacheDir,
        }
      : {}),
    // 刻意**不传** WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS：
    //   1. 应用内驱动不需要 CDP（本机 CDP 也只服务第一个请求，连不上）；
    //   2. main.rs 只在变量**未设置**时才写 `--in-process-gpu`，这里一旦传了
    //      别的值就会把它抹掉 → GPU 子进程 9 连崩 → 白屏 +
    //      `msedgewebview2 has stopped working`（2026-10-17 实际踩到的回归）。
    // 需要加参数时请用 `webviewArgs()`，它会显式带上 `--in-process-gpu`。
  };

  const R = createReporter();

  let log = '';
  if (RESTART_SCENARIOS.includes(scenario)) {
    console.log('--- 两段进程：首启 → 优雅关闭 → 同数据目录重开 ---');
    log = await runRestartScenario(scenario, commonEnv, R, timeoutMs);
    if (log === null) return 2;
  } else {
    console.log('--- 启动应用（首次/改动 Rust 要编译，耐心等）---');
    await spawnDevTree({
      logFile: DEV_LOG,
      // #99：状态栏窄窗几何要 1280 宽的真窗（tauri.conf.json 默认 1400），
      // 其余场景保持原窗宽，避免改动已调校过的断言环境。
      windowWidth: scenario === 'ui-contract' ? 1280 : 0,
      extraEnv: commonEnv,
    });

    console.log('--- 等待场景跑完（e2e/.tmp/e2e-app.log）---');
    const hit = await waitForLog(LOG_FILE, (c) => /=== e2e done \(/.test(c), { timeoutMs });
    if (!hit) {
      console.error(`\n场景未在 ${Math.round(timeoutMs / 1000)}s 内结束。`);
      await dumpTailsAndKill();
      return 2;
    }
    console.log(`场景结束（${Math.round(hit.elapsedMs / 1000)}s）`);
    log = hit.content;
  }

  console.log('--- 关闭应用 ---');
  await closeAppGracefully().catch(() => {});
  // 发版流程会在 e2e 之后紧接着跑签名构建：这里必须把 dev 树收干净，
  // 别留下 gallery-culling / cargo / vite 残留（见 lib/app.mjs:98 的 killApp 说明）。
  killApp();
  if (badEngineServer) {
    await new Promise((resolve) => badEngineServer.close(resolve));
    badEngineServer = null;
  }

  // ── A. UI 层（读场景日志）─────────────────────────────────
  console.log('\n[A] 场景日志断言');
  R.check('应用挂载', /应用挂载 = true/.test(log));
  R.check('主界面就绪', /主界面就绪 = true/.test(log));
  // engine-download 场景刻意不扫描（它验的是引擎下载失败时界面仍可用），
  // 其余场景仍必须跑完扫描，别让这条变成永远真。
  if (scenario !== 'engine-download') {
    R.check('扫描完成', /扫描完成（[^）]*）= true/.test(log));
  }
  R.check('无 FATAL', !/FATAL:/.test(log), (log.match(/FATAL:[^\n]*/g) || []).join(' | '));

  // 场景里每条 `>>> 断言X … = true|false` 都必须为真。
  // 正则不要求 `=` 前有空格：首轮就因为两行写成 `」= true` / `）= true`
  // 被静默漏掉（日志里有 14 条，只解析到 12 条，还显示"全部为真"）。
  //
  // issue #188：旧口径只比「解析数 == 出现数」，某条断言没下发时出现数同步少 1，
  // 等式仍成立 → 少发一条仍绿。这里改为按场景期望表点名必备 token、条件跳过
  // 白名单与互斥分支；纯函数在 `./lib/assertions.mjs`，单测见
  // `src/devtools/e2e-assertions.test.mjs`。
  const expected = expectedForScenario(scenario);
  const verdict = evaluateExpectedAssertions(log, scenario, expected);
  const { asserts, skipped, rawLines } = parseAssertionLines(log);
  const falseAsserts = asserts.filter((m) => m.value === 'false');

  // 解析完整性：每条 `>>> 断言` 行要么解析为 true/false，要么是已登记的显式跳过行。
  R.check(
    `断言行全部被解析（${asserts.length}/${rawLines}，跳过 ${skipped.length}）`,
    rawLines === 0 || asserts.length + skipped.length === rawLines,
    `解析 ${asserts.length} + 跳过 ${skipped.length} / 出现 ${rawLines}；有断言行没被正则匹配 —— 等于静默跳过`,
  );

  if (expected) {
    R.check(
      `必备断言行齐全（缺 ${verdict.missing.length}）`,
      verdict.missing.length === 0,
      `缺失：${verdict.missing.join(' | ') || '无'}`,
    );
    R.check(
      `条件降级断言均有落点（缺 ${verdict.missingConditional.length}）`,
      verdict.missingConditional.length === 0,
      `既无断言行也无跳过行：${verdict.missingConditional.join(' | ') || '无'}`,
    );
    if (verdict.branchHit.length > 0) {
      R.check(
        '互斥结果分支至少命中一组',
        verdict.branchHit.some(Boolean),
        `分支命中：${JSON.stringify(verdict.branchHit)}`,
      );
    }
    R.check(
      `断言行达到场景下限（${verdict.parsedCount}/${expected.minCount}）`,
      verdict.parsedCount >= expected.minCount,
      `解析 ${verdict.parsedCount}，下限 ${expected.minCount}`,
    );
  } else {
    // 未登记期望表的场景（遗留口径）：至少出现一条断言行且全部被解析。
    R.check(
      `断言行全部被解析（${asserts.length}/${rawLines}）`,
      rawLines > 0 && asserts.length === rawLines,
      '有断言行没被正则匹配 —— 等于静默跳过',
    );
  }

  R.check(
    `场景内断言全部为真（共 ${asserts.length} 条）`,
    asserts.length > 0 && falseAsserts.length === 0,
    falseAsserts.map((m) => m.token).join(' | '),
  );

  // ── B. 落盘 / 清单（读文件系统）──────────────────────────
  if (scenario === 'render-export') {
    console.log('\n[B] 落盘与清单断言');
    checkRenderOutput(log, R);
  } else if (scenario === 'detail-1to1') {
    console.log('\n[B] 细节缓存落盘断言');
    checkDetailCache(R);
  } else if (scenario === 'engine-download') {
    console.log('\n[B] 引擎缓存目录残留断言');
    const entries = fs.existsSync(engineCacheDir) ? fs.readdirSync(engineCacheDir) : [];
    R.note(`缓存目录 ${engineCacheDir}：${entries.join(', ') || '(空)'}`);
    R.check('失败后不留临时产物', entries.length === 0, entries.join(','));
    R.check(
      '没有落成最终目录',
      !fs.existsSync(path.join(engineCacheDir, 'lumen-cli-1.6.0')),
      '出现了未校验的最终目录',
    );
  }

  // ── C. 数据隔离（issue #81）──────────────────────────────
  // 这一节不依赖任何场景：它证明「e2e 真的换了库」且「没有顺手写用户库」。
  // 没有它的话，隔离失效会表现为某些场景偶尔绿、偶发红，很难指回根因。
  console.log('\n[C] 数据隔离断言');
  const isolatedDb = path.join(dataDir, 'gallery_culling.db');
  R.check(
    'e2e 使用独立数据目录且已建库',
    fs.existsSync(isolatedDb),
    `未生成 ${isolatedDb}（GALLERY_DATA_DIR 覆盖没生效？）`,
  );
  const realDbAfter = dbFingerprint(REAL_DEV_DB);
  R.check(
    '真实开发库未被 e2e 改写',
    realDbAfter === realDbBefore,
    `前=${realDbBefore.slice(0, 24)} 后=${realDbAfter.slice(0, 24)}`,
  );

  const sum = R.summary();
  console.log('\n' + '='.repeat(56));
  console.log(
    `合计 ${sum.total - sum.failed}/${sum.total} 通过，用时 ${Math.round(
      (Date.now() - t0) / 1000,
    )}s`,
  );
  if (sum.failed) {
    console.log('失败明细：');
    for (const f of sum.failures) {
      console.log('  - ' + f.name + (f.detail ? ' :: ' + f.detail : ''));
    }
    return 1;
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('\n编排异常：' + (err && err.stack ? err.stack : err));
    killApp();
    process.exit(2);
  });
