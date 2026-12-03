/** @file 组装 Electron 主进程、窗口、托盘、计时与数据持久化。 */

'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, globalShortcut, ipcMain, powerMonitor, session } = require('electron');
const {
  APP_PHASES, IPC_CHANNELS, PET_STYLES,
  SUPPORTED_CUSTOM_IMAGE_EXTENSIONS, SUPPORTED_CUSTOM_VIDEO_EXTENSIONS,
} = require('../shared/ipc-contract');
const { detectCustomMediaType, mergeSettings } = require('../shared/settings-validator');
const { WindowsActivityMonitor } = require('./activity-monitor');
const { OverlayManager } = require('./overlay-manager');
const { BreakSchedulerStateMachine } = require('./scheduler-state-machine');
const { AppStore } = require('./store');
const { TrayManager, createPawIcon } = require('./tray-manager');

const PRELOAD_PATH = path.join(__dirname, '../preload/bridge.js');
const DASHBOARD_HTML = path.join(__dirname, '../renderer/dashboard/index.html');
const OVERLAY_HTML = path.join(__dirname, '../renderer/overlay/index.html');
const DASHBOARD_URL = pathToFileURL(DASHBOARD_HTML).href.toLowerCase();
const OVERLAY_URL = pathToFileURL(OVERLAY_HTML).href.toLowerCase();
const EMERGENCY_SHORTCUT = 'CommandOrControl+Shift+X';
const STATS_SAVE_INTERVAL_MS = 30_000;
const SMOKE_TEST = process.argv.includes('--smoke-test');
const START_SILENT = process.argv.includes('--silent');

// 稳态轻量化：禁用重型硬件 GPU 驱动栈以削减约 140MB 常驻私有内存，
// 但严禁使用 --in-process-gpu（Windows 下与透明分层窗口销毁易引发主进程死锁崩溃）与过紧 V8 堆硬限，
// 同时关闭无关 Chromium 后台服务并限制磁盘缓存。
app.disableHardwareAcceleration();
app.commandLine.appendSwitch(
  'disable-features',
  'MediaRouter,HardwareMediaKeyHandling,AutofillServerCommunication,OptimizationHints,Translate'
);
app.commandLine.appendSwitch('disk-cache-size', '1');

let dashboardWindow = null;
let store;
let scheduler;
let overlayManager;
let trayManager;
let activityMonitor;
let customMediaDirectory;
let savedStats;
let lastStatsSaveAttempt = 0;
let emergencyShortcutRegistered = false;

/** 返回仍可使用的主面板窗口。 */
function getDashboardWindow() {
  return dashboardWindow && !dashboardWindow.isDestroyed() ? dashboardWindow : null;
}

/** 打开或聚焦主面板，窗口关闭后释放渲染资源。 */
async function openDashboard() {
  const existingWindow = getDashboardWindow();
  if (existingWindow) {
    if (existingWindow.isMinimized()) existingWindow.restore();
    existingWindow.show();
    existingWindow.focus();
    return;
  }

  const window = new BrowserWindow({
    width: 460,
    height: 670,
    minWidth: 380,
    minHeight: 540,
    autoHideMenuBar: true,
    icon: createPawIcon(),
    title: 'Pet Gatekeeper · 萌宠休息助手',
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  dashboardWindow = window;

  /** 当全部渲染窗口均已关闭时，主动清理 Chromium 会话缓存以压低托盘常驻内存。 */
function releaseIdleMemoryIfNoWindows() {
  if (BrowserWindow.getAllWindows().length > 0) return;
  session.defaultSession.clearCache().catch(() => {});
}

/** 窗口销毁后清除引用，便于用户从托盘重开。 */
  window.once('closed', () => {
    if (dashboardWindow === window) dashboardWindow = null;
    releaseIdleMemoryIfNoWindows();
  });

  try {
    await window.loadFile(DASHBOARD_HTML);
    if (!window.isDestroyed()) window.show();
  } catch (error) {
    if (window.isDestroyed()) return;
    window.destroy();
    throw error;
  }
}

/** 校验本地自定义素材文件可读并返回安全 file:// URL，不可读时返回空字符串。 */
function resolveReadableFileUrl(filePath) {
  if (!filePath) return '';
  try {
    if (fs.statSync(filePath).isFile()) {
      fs.accessSync(filePath, fs.constants.R_OK);
      return pathToFileURL(filePath).href;
    }
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes(error.code)) {
      console.warn('检查自定义素材失败', error);
    }
  }
  return '';
}

/** 组装页面快照，并将可读的两段式本地素材路径转换为文件 URL。 */
function buildClientSnapshot(state = scheduler.getSnapshot()) {
  const settings = { ...scheduler.settings };
  return {
    settings,
    state,
    customMediaUrl: resolveReadableFileUrl(settings.customMediaPath),
    customSleepMediaUrl: resolveReadableFileUrl(settings.customSleepMediaPath),
  };
}

/** 汇总 Electron 进程的私有内存（贴近 Windows 任务管理器读数）、工作集和当前窗口数。 */
function getResourceStats() {
  const metrics = app.getAppMetrics();
  const totalPrivateKb = metrics.reduce(
    (sum, { memory }) => sum + (memory?.privateBytes ?? memory?.workingSetSize ?? 0),
    0
  );
  const totalWorkingSetKb = metrics.reduce(
    (sum, { memory }) => sum + (memory?.workingSetSize ?? 0),
    0
  );
  return {
    totalMemoryMb: Number((totalPrivateKb / 1024).toFixed(1)),
    workingSetMb: Number((totalWorkingSetKb / 1024).toFixed(1)),
    processCount: metrics.length,
    openWindows: BrowserWindow.getAllWindows().length,
  };
}

/** 写入最新日统计，并记录成功写入的版本。 */
function flushStats(stats = scheduler.getPersistableStats()) {
  lastStatsSaveAttempt = Date.now();
  if (store.flushStatsNow(stats)) savedStats = stats;
}

/** 更新托盘与打开的页面，并将变化的日统计按间隔刷盘。 */
function onStateChange(state) {
  trayManager.updateFromSnapshot(state);
  const dashboard = getDashboardWindow();
  const dashboardReady = dashboard?.isVisible() && !dashboard.webContents.isDestroyed();
  const overlayOpen = overlayManager.isOverlayOpen();
  if (dashboardReady || overlayOpen) {
    const snapshot = buildClientSnapshot(state);
    if (dashboardReady) {
      try {
        dashboard.webContents.send(IPC_CHANNELS.STATE_UPDATED, snapshot);
      } catch (error) {
        console.warn('推送主面板状态失败', error);
      }
    }
    if (overlayOpen) overlayManager.pushSnapshot(snapshot);
  }

  if (Date.now() - lastStatsSaveAttempt < STATS_SAVE_INTERVAL_MS) return;
  const stats = scheduler.getPersistableStats();
  if (
    stats.statsDate !== savedStats.statsDate ||
    stats.todayActiveSeconds !== savedStats.todayActiveSeconds ||
    stats.todayCompletedBreaks !== savedStats.todayCompletedBreaks
  ) {
    flushStats(stats);
  }
}

/** 在休息开始时展示浮层，并尝试绑定紧急退出快捷键。 */
function onBreakStart(state) {
  overlayManager.showOverlay(buildClientSnapshot(state));
  if (emergencyShortcutRegistered) return;
  try {
    emergencyShortcutRegistered = globalShortcut.register(EMERGENCY_SHORTCUT, skipBreak);
    if (!emergencyShortcutRegistered) console.warn('紧急退出快捷键已被占用');
  } catch (error) {
    console.warn('注册紧急退出快捷键失败', error);
  }
}

/** 注销本应用注册的紧急退出快捷键。 */
function unregisterEmergencyShortcut() {
  if (!emergencyShortcutRegistered) return;
  try {
    globalShortcut.unregister(EMERGENCY_SHORTCUT);
    emergencyShortcutRegistered = false;
  } catch (error) {
    console.warn('注销紧急退出快捷键失败', error);
  }
}

/** 跳过休息，为快捷键和 IPC 共用同一状态转换。 */
function skipBreak() {
  return scheduler.skipBreak();
}

/** 销毁休息浮层、注销快捷键、释放空闲缓存，并立即保存日统计。 */
function onBreakEnd() {
  try {
    overlayManager.hideAndDestroyOverlay();
  } finally {
    unregisterEmergencyShortcut();
    flushStats();
    releaseIdleMemoryIfNoWindows();
  }
}

/** 将开机自启选项同步到 Windows（兼容绿色便携 exe 真实路径，自启默认静默驻留托盘）。 */
function syncLoginItem(settings) {
  try {
    const executablePath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    app.setLoginItemSettings({
      openAtLogin: Boolean(settings.autoLaunch),
      path: executablePath,
      args: ['--silent'],
    });
  } catch (error) {
    console.warn('同步开机自启设置失败', error);
  }
}

/** 保存校验后的设置，同步自启选项并应用到状态机。 */
function applySettings(patch) {
  const previousSettings = scheduler.settings;
  const nextSettings = mergeSettings(previousSettings, patch);
  if (!store.saveSettings(nextSettings)) {
    store.saveSettings(previousSettings);
    throw new Error('保存应用设置失败');
  }
  if (nextSettings.autoLaunch !== previousSettings.autoLaunch) syncLoginItem(nextSettings);
  return buildClientSnapshot(scheduler.updateSettings(patch));
}

/** 保存页面提交的配置字段，素材路径由导入和清除接口管理。 */
function updateDashboardSettings(patch) {
  assert(patch && typeof patch === 'object' && !Array.isArray(patch), '无效的配置增量');
  const allowedPatch = { ...patch };
  delete allowedPatch.customMediaPath;
  delete allowedPatch.customMediaType;
  delete allowedPatch.customSleepMediaPath;
  delete allowedPatch.customSleepMediaType;
  return applySettings(allowedPatch);
}

/** 删除一个由应用管理的素材副本。 */
function removeCustomMediaFile(filePath) {
  if (!filePath || path.dirname(path.resolve(filePath)) !== customMediaDirectory) return;
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('清理自定义素材副本失败', error);
  }
}

/** 选择、验证并复制用户素材，成功保存配置后清理上一份副本。 */
async function selectCustomMedia() {
  const options = {
    title: '选择自定义萌宠素材',
    properties: ['openFile'],
    filters: [{
      name: '萌宠图片与视频',
      extensions: [...SUPPORTED_CUSTOM_IMAGE_EXTENSIONS, ...SUPPORTED_CUSTOM_VIDEO_EXTENSIONS]
        /** 将契约后缀转换成文件选择器接受的格式。 */
        .map((extension) => extension.slice(1)),
    }],
  };
  const dashboard = getDashboardWindow();
  const selection = await (dashboard
    ? dialog.showOpenDialog(dashboard, options)
    : dialog.showOpenDialog(options));
  if (selection.canceled || selection.filePaths.length === 0) return buildClientSnapshot();

  const [sourcePath] = selection.filePaths;
  const mediaType = detectCustomMediaType(sourcePath);
  assert(mediaType, '不支持所选素材的文件类型');
  const destinationPath = path.join(customMediaDirectory, randomUUID() + path.extname(sourcePath).toLowerCase());
  await fs.promises.mkdir(customMediaDirectory, { recursive: true });
  await fs.promises.copyFile(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);

  const previousPath = scheduler.settings.customMediaPath;
  try {
    const snapshot = applySettings({
      customMediaPath: destinationPath,
      customMediaType: mediaType,
      petStyle: PET_STYLES.CUSTOM,
    });
    removeCustomMediaFile(previousPath);
    return snapshot;
  } catch (error) {
    if (scheduler.settings.customMediaPath !== destinationPath) removeCustomMediaFile(destinationPath);
    throw error;
  }
}

/** 选择并复制第二段（趴睡/陪伴循环）自定义素材，成功后清理旧副本。 */
async function selectCustomSleepMedia() {
  const options = {
    title: '选择第二段趴睡/陪伴循环素材（WebM / GIF / 图片）',
    properties: ['openFile'],
    filters: [{
      name: '萌宠图片与视频',
      extensions: [...SUPPORTED_CUSTOM_IMAGE_EXTENSIONS, ...SUPPORTED_CUSTOM_VIDEO_EXTENSIONS]
        .map((extension) => extension.slice(1)),
    }],
  };
  const dashboard = getDashboardWindow();
  const selection = await (dashboard
    ? dialog.showOpenDialog(dashboard, options)
    : dialog.showOpenDialog(options));
  if (selection.canceled || selection.filePaths.length === 0) return buildClientSnapshot();

  const [sourcePath] = selection.filePaths;
  const mediaType = detectCustomMediaType(sourcePath);
  assert(mediaType, '不支持所选素材的文件类型');
  const destinationPath = path.join(customMediaDirectory, randomUUID() + path.extname(sourcePath).toLowerCase());
  fs.mkdirSync(customMediaDirectory, { recursive: true });
  fs.copyFileSync(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);

  const previousPath = scheduler.settings.customSleepMediaPath;
  try {
    const snapshot = applySettings({
      customSleepMediaPath: destinationPath,
      customSleepMediaType: mediaType,
    });
    removeCustomMediaFile(previousPath);
    return snapshot;
  } catch (error) {
    if (scheduler.settings.customSleepMediaPath !== destinationPath) removeCustomMediaFile(destinationPath);
    throw error;
  }
}

/** 清空第二段自定义素材并清理其应用副本。 */
function clearCustomSleepMedia() {
  const previousPath = scheduler.settings.customSleepMediaPath;
  const snapshot = applySettings({ customSleepMediaPath: '', customSleepMediaType: '' });
  removeCustomMediaFile(previousPath);
  return snapshot;
}

/** 恢复写实宠物并清理当前素材的应用副本。 */
function clearCustomMedia() {
  const previousPath = scheduler.settings.customMediaPath;
  const snapshot = applySettings({ customMediaPath: '', customMediaType: '', petStyle: PET_STYLES.REALISTIC });
  removeCustomMediaFile(previousPath);
  return snapshot;
}

/** 校验 IPC 来自主面板或浮层的主框架，再调用对应操作。 */
function registerHandler(channel, handler, allowOverlay = false) {
  /** 拒绝来自子框架或非应用页面的请求。 */
  ipcMain.handle(channel, function handleRequest(event, ...args) {
    const dashboard = getDashboardWindow();
    const overlay = overlayManager.getOverlayWindow();
    const sourceFrame = event.senderFrame;
    const frameUrl = typeof sourceFrame?.url === 'string' ? sourceFrame.url.toLowerCase() : '';
    assert(
      sourceFrame && sourceFrame === event.sender.mainFrame &&
      ((event.sender === dashboard?.webContents && frameUrl === DASHBOARD_URL) ||
        (allowOverlay && event.sender === overlay?.webContents && frameUrl === OVERLAY_URL)),
      '无权调用该应用接口'
    );
    return handler(...args);
  });
}

/** 注册前端约定的十二个请求处理器。 */
function registerIpcHandlers() {
  /** 获取页面初始快照。 */
  registerHandler(IPC_CHANNELS.GET_SNAPSHOT, () => buildClientSnapshot(), true);
  registerHandler(IPC_CHANNELS.UPDATE_SETTINGS, updateDashboardSettings);
  /** 返回手动暂停后的快照。 */
  registerHandler(IPC_CHANNELS.PAUSE_MONITOR, () => buildClientSnapshot(scheduler.pause()));
  /** 返回恢复监测后的快照。 */
  registerHandler(IPC_CHANNELS.RESUME_MONITOR, () => buildClientSnapshot(scheduler.resume()));
  /** 返回计时归零后的快照。 */
  registerHandler(IPC_CHANNELS.RESET_TIMER, () => buildClientSnapshot(scheduler.resetTimer()));
  /** 校验休息选项，再返回触发后的快照。 */
  registerHandler(IPC_CHANNELS.TRIGGER_BREAK_NOW, (options = {}) => {
    assert(options && typeof options === 'object' && !Array.isArray(options), '无效的休息选项');
    return buildClientSnapshot(scheduler.triggerBreakNow(options));
  });
  /** 返回推迟后的快照。 */
  registerHandler(IPC_CHANNELS.SNOOZE_BREAK, () => buildClientSnapshot(scheduler.snoozeBreak()), true);
  /** 返回跳过后的快照。 */
  registerHandler(IPC_CHANNELS.SKIP_BREAK, () => buildClientSnapshot(skipBreak()), true);
  registerHandler(IPC_CHANNELS.SELECT_CUSTOM_MEDIA, selectCustomMedia);
  registerHandler(IPC_CHANNELS.CLEAR_CUSTOM_MEDIA, clearCustomMedia);
  registerHandler(IPC_CHANNELS.SELECT_CUSTOM_SLEEP_MEDIA, selectCustomSleepMedia);
  registerHandler(IPC_CHANNELS.CLEAR_CUSTOM_SLEEP_MEDIA, clearCustomSleepMedia);
  /** 温柔跑道模式下允许浮层按鼠标位置切换空白区穿透。 */
  registerHandler(
    IPC_CHANNELS.SET_OVERLAY_CLICK_THROUGH,
    (ignore) => overlayManager.setClickThrough(Boolean(ignore)),
    true
  );
  /** 先立即隐藏主面板再异步销毁窗口释放渲染资源，避免 IPC 同步自毁产生竞态。 */
  registerHandler(IPC_CHANNELS.MINIMIZE_TO_TRAY, () => {
    const win = getDashboardWindow();
    if (!win) return;
    win.hide();
    setImmediate(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  });
  registerHandler(IPC_CHANNELS.GET_RESOURCE_STATS, getResourceStats);
}

/** 停止后台监测、释放托盘与浮层，退出前保存最新统计。 */
function cleanup() {
  activityMonitor?.stop();
  unregisterEmergencyShortcut();
  overlayManager?.hideAndDestroyOverlay();
  trayManager?.destroy();
  if (scheduler && !SMOKE_TEST) flushStats();
}

/** 初始化全部后端模块，并根据启动模式打开主面板或打印冒烟结果。 */
async function initialize() {
  const dataDirectory = app.getPath('userData');
  customMediaDirectory = path.join(dataDirectory, 'custom-media');
  store = new AppStore({ dataFilePath: path.join(dataDirectory, 'data.json'), logger: console });
  const { settings, stats } = store.load();

  overlayManager = new OverlayManager({ preloadPath: PRELOAD_PATH, overlayHtmlPath: OVERLAY_HTML, logger: console });
  scheduler = new BreakSchedulerStateMachine({ settings, initialStats: stats, onStateChange, onBreakStart, onBreakEnd });
  savedStats = scheduler.getPersistableStats();
  lastStatsSaveAttempt = Date.now();
  trayManager = new TrayManager({
    onOpenDashboard: openDashboard,
    /** 从托盘触发一次休息；若总开关关闭则以试看形式弹出，确保托盘点击始终有反馈。 */
    onTriggerBreak: () => scheduler.triggerBreakNow({ isPreview: !scheduler.settings.enabled }),
    /** 按当前阶段切换暂停状态。 */
    onTogglePause: () => scheduler.getSnapshot().phase === APP_PHASES.PAUSED
      ? scheduler.resume()
      : scheduler.pause(),
    onResetTimer: scheduler.resetTimer.bind(scheduler),
    onQuit: app.quit.bind(app),
    logger: console,
  });
  assert(trayManager.create(), '托盘初始化失败');
  trayManager.updateFromSnapshot(scheduler.getSnapshot());

  activityMonitor = new WindowsActivityMonitor({
    powerMonitor,
    onTick: scheduler.tick.bind(scheduler),
    onLock: scheduler.handleSystemLock.bind(scheduler),
    onUnlock: scheduler.handleSystemUnlock.bind(scheduler),
    onSuspend: scheduler.handleSystemSuspend.bind(scheduler),
    onResume: scheduler.handleSystemResume.bind(scheduler),
    logger: console,
  });
  registerIpcHandlers();
  activityMonitor.start();

  if (SMOKE_TEST) {
    const snapshot = buildClientSnapshot();
    assert.equal(typeof snapshot.settings.enabled, 'boolean', '预检快照缺少有效配置');
    const result = { ...getResourceStats(), phase: snapshot.state.phase };
    /** 等待标准输出写完后再退出，保留完整的冒烟结果。 */
    await new Promise(function writeSmokeResult(resolve, reject) {
      /** 将输出流错误传递给启动错误处理器。 */
      process.stdout.write(`SMOKE_TEST_OK ${JSON.stringify(result)}\n`, function onWritten(error) {
        if (error) reject(error);
        else resolve();
      });
    });
    cleanup();
    app.exit(0);
    return;
  }

  syncLoginItem(settings);
  if (!START_SILENT) {
    await openDashboard();
  }
}

/** 处理启动失败并释放已成功初始化的资源。 */
function handleStartupFailure(error) {
  console.error('应用初始化失败', error);
  try {
    cleanup();
  } finally {
    app.exit(1);
  }
}

if (app.requestSingleInstanceLock()) {
  /** 重复启动时，在主实例已就绪后打开或聚焦主面板。 */
  app.on('second-instance', (_event, argv) => {
    if (SMOKE_TEST || argv.includes('--smoke-test')) return;
    /** 记录重新打开面板失败，保留后台监测和托盘。 */
    app.whenReady().then(openDashboard).catch((error) => console.error('打开主面板失败', error));
  });
  /** 注册此事件后，Electron 在所有窗口关闭时继续运行。 */
  app.on('window-all-closed', () => {});
  app.on('will-quit', cleanup);
  app.whenReady().then(initialize).catch(handleStartupFailure);
} else {
  app.exit(SMOKE_TEST ? 1 : 0);
}
