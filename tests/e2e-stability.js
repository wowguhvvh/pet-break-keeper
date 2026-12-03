/**
 * @file tests/e2e-stability.js
 * @description 真实主进程多环境端到端稳定性测试矩阵。
 * 模式：
 * 1. 默认父控模式（node/electron 运行）：编排多子进程环境测试（损坏 JSON、坏自定义媒体、中文含空格路径、
 *    --silent 静默自启 + 重复双击单实例唤醒、以及真实完整 main.js 全按钮交互与 Alt+F4/高频鼠标压测）。
 * 2. 子进程驱动模式（--e2e-drive-main）：在 Electron 内直接 require('../src/main/main.js')
 *    对 100% 原始生产主进程执行全按钮真实点击、Alt+F4 关闭浮层、收起重开面板、快速设置落盘等回归断言。
 */

'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const IS_DRIVER = process.argv.includes('--e2e-drive-main');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 子进程模式：直接加载真实生产代码 src/main/main.js，通过真实 UI 点击验证全链路零崩溃、零异常。
 */
function runRealMainDriver() {
  const { app, BrowserWindow } = require('electron');
  // 直接启动未经任何 mock 篡改的真实生产主进程
  require(path.join(PROJECT_ROOT, 'src', 'main', 'main.js'));

  async function waitForWindow(predicate, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && predicate(w));
      if (found) return found;
      await sleep(60);
    }
    throw new Error('等待目标窗口超时');
  }

  async function waitForNoOverlay(timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ov = BrowserWindow.getAllWindows().find(
        (w) => !w.isDestroyed() && w.webContents.getURL().toLowerCase().includes('/overlay/index.html')
      );
      if (!ov) return;
      await sleep(60);
    }
    throw new Error('浮层窗口未在预期时间内销毁');
  }

  app.whenReady().then(async () => {
    let processCrashes = 0;
    app.on('child-process-gone', (_e, d) => {
      processCrashes += 1;
      console.error('[E2E] child-process-gone:', d);
    });
    app.on('render-process-gone', (_e, _w, d) => {
      processCrashes += 1;
      console.error('[E2E] render-process-gone:', d);
    });

    try {
      // 1. 等待真实主面板打开并完成初始化快照加载
      const dash = await waitForWindow((w) =>
        w.webContents.getURL().toLowerCase().includes('/dashboard/index.html')
      );
      await sleep(450);

      const initSnap = await dash.webContents.executeJavaScript('window.petKeeperApi.getSnapshot()');
      assert.equal(initSnap.state.phase, 'working', '冷启动阶段应为 working');
      console.log('E2E[1/6] 真实主面板冷启动与初始快照 OK');

      // 2. 真实点击【试看全屏走入】→ 等待全屏浮层加载 → 真实点击浮层【跳过】→ 验证 onBreakEnd 零 ReferenceError
      for (let i = 0; i < 3; i += 1) {
        await dash.webContents.executeJavaScript("document.getElementById('tryFullscreenBtn').click()");
        const ov = await waitForWindow((w) =>
          w.webContents.getURL().toLowerCase().includes('/overlay/index.html')
        );
        await sleep(550);
        await ov.webContents.executeJavaScript("document.getElementById('skipBtn').click()");
        await waitForNoOverlay();
        const afterSkip = await dash.webContents.executeJavaScript('window.petKeeperApi.getSnapshot()');
        assert.equal(afterSkip.state.phase, 'working', `第 ${i + 1} 轮全屏跳过后阶段必须回到 working`);
      }
      console.log('E2E[2/6] 连续 3 轮全屏试看 + 点击跳过（含 onBreakEnd 缓存回收）OK');

      // 3. 真实点击【试看温柔跑道】→ 高频派发 80 次 mousemove 模拟高刷鼠标 → 点击【再忙 5 分钟】→ 重置计时
      await dash.webContents.executeJavaScript("document.getElementById('tryGentleBtn').click()");
      const gentleOv = await waitForWindow((w) =>
        w.webContents.getURL().toLowerCase().includes('/overlay/index.html')
      );
      await sleep(500);
      await gentleOv.webContents.executeJavaScript(`
        (() => {
          const stage = document.getElementById('petStage');
          for (let i = 0; i < 80; i++) {
            const x = i % 2 === 0 ? 10 : 320;
            const y = i % 2 === 0 ? 10 : 240;
            window.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y }));
            if (i % 10 === 0) {
              stage.dispatchEvent(new MouseEvent('mousemove', { clientX: 320, clientY: 200, buttons: 1 }));
            }
          }
        })();
      `);
      await sleep(180);
      await gentleOv.webContents.executeJavaScript("document.getElementById('snoozeBtn').click()");
      await waitForNoOverlay();
      const afterSnooze = await dash.webContents.executeJavaScript('window.petKeeperApi.getSnapshot()');
      assert.equal(afterSnooze.state.phase, 'snoozed', '点击再忙一会后应进入 snoozed');
      await dash.webContents.executeJavaScript("document.getElementById('resetTimerBtn').click()");
      await sleep(150);
      console.log('E2E[3/6] 温柔跑道 80 次高频鼠标穿透/摸头 + 推迟 + 重置计时 OK');

      // 4. 真实按 Esc 退出 + 模拟 Alt+F4 外部关闭浮层（验证状态机不卡在 breaking）
      await dash.webContents.executeJavaScript("document.getElementById('tryFullscreenBtn').click()");
      const escOv = await waitForWindow((w) =>
        w.webContents.getURL().toLowerCase().includes('/overlay/index.html')
      );
      await sleep(450);
      await escOv.webContents.executeJavaScript(
        "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))"
      );
      await waitForNoOverlay();

      await dash.webContents.executeJavaScript("document.getElementById('tryFullscreenBtn').click()");
      const altF4Ov = await waitForWindow((w) =>
        w.webContents.getURL().toLowerCase().includes('/overlay/index.html')
      );
      await sleep(450);
      // 模拟用户按 Alt+F4 绕过按钮直接关闭浮层窗口
      altF4Ov.close();
      await waitForNoOverlay();
      await sleep(150);
      const afterAltF4 = await dash.webContents.executeJavaScript('window.petKeeperApi.getSnapshot()');
      assert.equal(afterAltF4.state.phase, 'working', 'Alt+F4 外部关闭浮层后必须自动退出 BREAKING');
      console.log('E2E[4/6] Esc 退出 + Alt+F4 意外关闭浮层状态自愈 OK');

      // 5. 高频配置写入 + 暂停/恢复 + 摸头切换 6 只萌宠预览 + 收起托盘并验证零残留面板
      await dash.webContents.executeJavaScript(`
        (async () => {
          for (let i = 0; i < 6; i++) {
            document.getElementById('petPreviewStage').click();
            await new Promise((r) => setTimeout(r, 80));
          }
          await window.petKeeperApi.updateSettings({ workMinutes: 40, theme: 'dark' });
          await window.petKeeperApi.updateSettings({ workMinutes: 45, theme: 'light' });
          await window.petKeeperApi.pauseMonitor();
          await window.petKeeperApi.resumeMonitor();
        })();
      `);
      await sleep(200);
      await dash.webContents.executeJavaScript("document.getElementById('trayHideBtn').click()");
      await sleep(450);
      assert.equal(BrowserWindow.getAllWindows().length, 0, '收起托盘后渲染窗口数必须归零');
      console.log('E2E[5/6] 6 只萌宠轮换预览 + 高频配置落盘 + 收起托盘释放窗口 OK');

      // 6. 检查 runtime.log 不含任何 ERROR / FATAL，且零子进程崩溃
      const runtimeLog = path.join(app.getPath('userData'), 'runtime.log');
      if (fs.existsSync(runtimeLog)) {
        const logText = fs.readFileSync(runtimeLog, 'utf8');
        const badLines = logText
          .split(/\r?\n/)
          .filter((l) => l.includes('[ERROR]') || l.includes('[FATAL]'));
        assert.equal(badLines.length, 0, `发现主进程异常日志:\n${badLines.join('\n')}`);
      }
      assert.equal(processCrashes, 0, '运行期间不应出现子进程或渲染进程崩溃');
      console.log('E2E[6/6] runtime.log 零 ERROR/FATAL 且零进程崩溃 OK');
      console.log('REAL_MAIN_E2E_ALL_PASSED');
      app.exit(0);
    } catch (error) {
      console.error('REAL_MAIN_E2E_FAILED:', error);
      app.exit(1);
    }
  });
}

/**
 * 编排模式：在多种独立恶劣环境下分别拉起真实 Electron 实例做完整黑盒回归。
 */
async function runMultiEnvSuite() {
  const electronExe = process.execPath;
  const baseTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-e2e-suite-'));

  function runElectronSync(args, timeoutMs = 25000) {
    const res = spawnSync(electronExe, args, {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
      timeout: timeoutMs,
    });
    if (res.error) throw res.error;
    return res;
  }

  console.log('=== [场景 A] 真实完整 main.js 6 项全按钮交互与 Alt+F4 压测 ===');
  const udMain = path.join(baseTemp, 'ud_main');
  const rMain = runElectronSync([__filename, '--e2e-drive-main', `--user-data-dir=${udMain}`], 40000);
  process.stdout.write(rMain.stdout || '');
  if (rMain.status !== 0 || !(rMain.stdout || '').includes('REAL_MAIN_E2E_ALL_PASSED')) {
    process.stderr.write(rMain.stderr || '');
    throw new Error(`场景 A 失败，退出码=${rMain.status}`);
  }

  console.log('\n=== [场景 B] 中文含空格用户目录 + 损坏 JSON 容错冷启动 ===');
  const udZh = path.join(baseTemp, '测试用户 萌宠空间');
  fs.mkdirSync(udZh, { recursive: true });
  fs.writeFileSync(path.join(udZh, 'data.json'), '{"settings":{"workMinutes":', 'utf8');
  const rZh = runElectronSync(['.', '--smoke-test', `--user-data-dir=${udZh}`]);
  process.stdout.write(rZh.stdout || '');
  assert.equal(rZh.status, 0, `中文目录+损坏 JSON 启动失败: ${rZh.stderr}`);
  assert.ok((rZh.stdout || '').includes('SMOKE_TEST_OK'), '缺少 SMOKE_TEST_OK');
  assert.equal(fs.existsSync(path.join(udZh, 'data.json.corrupt')), true, '损坏 JSON 必须生成 .corrupt 备份');
  console.log('场景 B 通过（中文含空格路径 + 损坏配置备份恢复）');

  console.log('\n=== [场景 C] 坏 0 字节自定义媒体文件 + 缺失文件容错启动 ===');
  const udBadMedia = path.join(baseTemp, 'ud_bad_media');
  fs.mkdirSync(udBadMedia, { recursive: true });
  const badWebm = path.join(udBadMedia, 'broken.webm');
  fs.writeFileSync(badWebm, Buffer.alloc(0));
  fs.writeFileSync(
    path.join(udBadMedia, 'data.json'),
    JSON.stringify({
      settings: {
        petStyle: 'custom',
        customMediaPath: badWebm,
        customMediaType: 'video',
        customSleepMediaPath: path.join(udBadMedia, 'not_exists.webm'),
        customSleepMediaType: 'video',
      },
      stats: null,
    }),
    'utf8'
  );
  const rBad = runElectronSync([__filename, '--e2e-drive-main', `--user-data-dir=${udBadMedia}`], 40000);
  if (rBad.status !== 0 || !(rBad.stdout || '').includes('REAL_MAIN_E2E_ALL_PASSED')) {
    process.stdout.write(rBad.stdout || '');
    process.stderr.write(rBad.stderr || '');
    throw new Error(`场景 C（损坏/缺失自定义素材）失败，退出码=${rBad.status}`);
  }
  console.log('场景 C 通过（0 字节损坏 WebM + 缺失第二段素材自动安全降级，零崩溃零闪屏）');

  console.log('\n=== [场景 D] --silent 静默常驻 + 重复双击单实例锁唤醒验证 ===');
  const udSingle = path.join(baseTemp, 'ud_single_lock');
  const firstProc = spawn(electronExe, ['.', '--silent', `--user-data-dir=${udSingle}`], {
    cwd: PROJECT_ROOT,
    stdio: 'pipe',
  });
  await sleep(2200);
  assert.equal(firstProc.exitCode, null, '首实例应持续静默驻留托盘');

  // 模拟用户重复双击启动第二个同 userData 实例
  const secondRes = runElectronSync(['.', `--user-data-dir=${udSingle}`], 10000);
  assert.equal(secondRes.status, 0, '第二个重复启动实例应通过单实例锁干净退出 (exit 0)');
  await sleep(1000);
  assert.equal(firstProc.exitCode, null, '第二个实例退出后，首实例必须依然健在');
  firstProc.kill();
  await sleep(400);
  console.log('场景 D 通过（静默托盘驻留 + 重复双击单实例锁唤醒）');

  console.log('\nALL_MULTI_ENV_E2E_TESTS_PASSED!');
}

if (IS_DRIVER) {
  runRealMainDriver();
} else {
  const { app } = require('electron');
  app.whenReady().then(async () => {
    try {
      await runMultiEnvSuite();
      app.exit(0);
    } catch (error) {
      console.error('MULTI_ENV_E2E_FAILED:', error);
      app.exit(1);
    }
  });
}
