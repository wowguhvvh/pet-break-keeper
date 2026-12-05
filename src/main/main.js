/** @file 组装 Electron 主进程、窗口、托盘、计时与数据持久化，具备异常自愈与稳态轻量化管理。 */

'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, powerMonitor, session } = require('electron');
const {
  APP_PHASES, IPC_CHANNELS, PET_STYLES,
  SUPPORTED_CUSTOM_IMAGE_EXTENSIONS, SUPPORTED_CUSTOM_VIDEO_EXTENSIONS,
} = require('../shared/ipc-contract');
const { detectCustomMediaType, mergeSettings } = require('../shared/settings-validator');
const { ActivityMonitor } = require('./activity-monitor');
const { createPlatformAdapter } = require('./platform');
const { OverlayManager } = require('./overlay-manager');
const { BreakSchedulerStateMachine } = require('./scheduler-state-machine');
const { AppStore } = require('./store');
const { TrayManager, createPawIcon } = require('./tray-manager');

const PRELOAD_PATH = path.join(__dirname, '../preload/bridge.js');
const DASHBOARD_HTML = path.join(__dirname, '../renderer/dashboard/index.html');
const OVERLAY_HTML = path.join(__dirname, '../renderer/overlay/index.html');
const DASHBOARD_URL = pathToFileURL(DASHBOARD_HTML).href;
const OVERLAY_URL = pathToFileURL(OVERLAY_HTML).href;
const EMERGENCY_SHORTCUT = 'CommandOrControl+Shift+X';
const STATS_SAVE_INTERVAL_MS = 30_000;
const MAX_RUNTIME_LOG_BYTES = 256 * 1024;
const SMOKE_TEST = process.argv.includes('--smoke-test');
const platformAdapter = createPlatformAdapter();

// 稳态轻量化：禁用重型硬件 GPU 驱动栈以削减约 140MB 常驻私有内存；
// 严禁使用 --in-process-gpu（Windows 透明分层窗口销毁会触发 0xc0000005）与过紧 V8 堆硬限。
if (platformAdapter.shouldDisableHardwareAcceleration()) app.disableHardwareAcceleration();
app.commandLine.appendSwitch(
  'disable-features',
  'MediaRouter,HardwareMediaKeyHandling,AutofillServerCommunication,OptimizationHints,Translate'
);
app.commandLine.appendSwitch('disk-cache-size', '1');

let dashboardWindow = null;
let appInitialized = false;
let pendingDashboardOpen = false;
let openingDashboardPromise = null;
let trayAvailable = false;
let trayRetryTimer = null;
let store;
let scheduler;
let overlayManager;
let trayManager;
let activityMonitor;
let customMediaDirectory;
let runtimeLogPath = '';
let savedStats;
let lastStatsSaveAttempt = 0;
let emergencyShortcutRegistered = false;
/** 缓存解析后的本地自定义素材 URL，避免在每秒状态广播中反复同步访问磁盘。 */
const mediaUrlCache = {
  entryPath: '',
  entryUrl: '',
  sleepPath: '',
  sleepUrl: '',
};

/** 写入轻量化运行时诊断日志（超过 256KB 自动截断），便于事后定位任何异常。 */
function appendRuntimeLog(level, message, detail) {
  if (!runtimeLogPath) return;
  try {
    if (fs.existsSync(runtimeLogPath) && fs.statSync(runtimeLogPath).size > MAX_RUNTIME_LOG_BYTES) {
      fs.writeFileSync(runtimeLogPath, '', 'utf8');
    }
    const detailText = detail instanceof Error
      ? (detail.stack || detail.message)
      : detail !== undefined
        ? JSON.stringify(detail)
        : '';
    const line = `[${new Date().toISOString()}] [${level}] ${message}${detailText ? ` | ${detailText}` : ''}\n`;
    fs.appendFileSync(runtimeLogPath, line, 'utf8');
  } catch (_error) {
    // 日志落盘异常绝不反向中断主业务流程
  }
}

/** 返回仍可使用的主面板窗口。 */
function getDashboardWindow() {
  return dashboardWindow && !dashboardWindow.isDestroyed() ? dashboardWindow : null;
}

/** 根据当前有效面板和托盘入口同步程序坞，旧窗口的迟到关闭不影响新窗口。 */
function syncDockVisibility() {
  platformAdapter.syncDockVisibility(app, { hasDashboard: Boolean(getDashboardWindow()), trayAvailable });
}

/** 模块顶层函数：当全部渲染窗口均已关闭时，主动清理 Chromium 会话缓存以压低托盘常驻内存。 */
function releaseIdleMemoryIfNoWindows() {
  if (!app.isReady() || BrowserWindow.getAllWindows().length > 0) return;
  try {
    session.defaultSession.clearCache().catch(() => {});
  } catch (_error) {
    // 退出阶段 session 可能已不可用，静默忽略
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

/** 刷新并缓存当前配置对应的两段式自定义素材 file:// URL（仅在初始化和配置变更时触盘）。 */
function refreshMediaUrlCache(settings = scheduler?.settings) {
  if (!settings) return;
  if (settings.customMediaPath !== mediaUrlCache.entryPath) {
    mediaUrlCache.entryPath = settings.customMediaPath || '';
    mediaUrlCache.entryUrl = resolveReadableFileUrl(mediaUrlCache.entryPath);
  }
  if (settings.customSleepMediaPath !== mediaUrlCache.sleepPath) {
    mediaUrlCache.sleepPath = settings.customSleepMediaPath || '';
    mediaUrlCache.sleepUrl = resolveReadableFileUrl(mediaUrlCache.sleepPath);
  }
}

/** 强制重新校验一次缓存路径（用于打开面板或重新导入后刷新磁盘状态）。 */
function forceRefreshMediaUrlCache(settings = scheduler?.settings) {
  mediaUrlCache.entryPath = '__stale__';
  mediaUrlCache.sleepPath = '__stale__';
  refreshMediaUrlCache(settings);
}

/** 打开或聚焦主面板，带并发防重入与渲染崩溃自愈能力；关闭窗口后释放渲染资源。 */
async function openDashboard() {
  const existingWindow = getDashboardWindow();
  if (existingWindow) {
    if (existingWindow.isMinimized()) existingWindow.restore();
    existingWindow.show();
    existingWindow.focus();
    platformAdapter.focusApp(app);
    return;
  }
  if (openingDashboardPromise) {
    return openingDashboardPromise;
  }

  openingDashboardPromise = (async () => {
    forceRefreshMediaUrlCache();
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
    syncDockVisibility();

    /** 窗口销毁后清除引用并释放空闲缓存，便于用户从托盘重开。 */
    window.once('closed', () => {
      if (dashboardWindow === window) dashboardWindow = null;
      syncDockVisibility();
      releaseIdleMemoryIfNoWindows();
    });

    /** 面板渲染进程崩溃自愈：立即摘除受损引用并销毁坏窗口，下次托盘点击自动重建全新面板。 */
    window.webContents.on('render-process-gone', (_event, details) => {
      appendRuntimeLog('ERROR', '主面板渲染进程异常退出，已清理受损窗口等待重建', details);
      if (dashboardWindow === window) dashboardWindow = null;
      if (!window.isDestroyed()) window.destroy();
    });

    try {
      await window.loadFile(DASHBOARD_HTML);
      if (dashboardWindow === window && !window.isDestroyed()) {
        window.show();
        platformAdapter.focusApp(app);
      }
    } catch (error) {
      appendRuntimeLog('ERROR', '加载主面板页面失败', error);
      if (dashboardWindow === window) dashboardWindow = null;
      if (!window.isDestroyed()) window.destroy();
    }
  })().finally(() => {
    openingDashboardPromise = null;
  });

  return openingDashboardPromise;
}

/** 组装页面快照（直接读取内存缓存 URL，零磁盘 I/O 开销）。 */
function buildClientSnapshot(state = scheduler.getSnapshot()) {
  const settings = { ...scheduler.settings };
  refreshMediaUrlCache(settings);
  return {
    platform: platformAdapter.platform,
    settings,
    state,
    customMediaUrl: mediaUrlCache.entryUrl,
    customSleepMediaUrl: mediaUrlCache.sleepUrl,
    trayAvailable,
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
  trayManager?.updateFromSnapshot(state);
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
    emergencyShortcutRegistered = globalShortcut.register(EMERGENCY_SHORTCUT, () => {
      try {
        skipBreak();
      } catch (error) {
        appendRuntimeLog('ERROR', '全局紧急退出快捷键执行异常', error);
      }
    });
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

/** 跳过休息，为快捷键、意外关闭回调和 IPC 共用同一状态转换。 */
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

/** 当浮层被外部（如 Alt+F4、渲染崩溃或加载失败）意外关闭时，按跳过收尾一次，防止状态机卡死在 BREAKING。 */
function onOverlayUnexpectedClose(reason) {
  appendRuntimeLog('WARN', `休息浮层意外关闭，自动退出休息状态：${reason}`);
  if (scheduler && scheduler.getSnapshot().phase === APP_PHASES.BREAKING) {
    scheduler.skipBreak();
  } else {
    unregisterEmergencyShortcut();
    releaseIdleMemoryIfNoWindows();
  }
}

/** 将当前自启设置转换为对应平台的原生登录项。 */
function syncLoginItem(settings) {
  try {
    app.setLoginItemSettings(platformAdapter.getLoginItemOptions(settings.autoLaunch, process));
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
  const nextState = scheduler.updateSettings(patch);
  forceRefreshMediaUrlCache(scheduler.settings);
  return buildClientSnapshot(nextState);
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

/** 异步选择、校验并复制自定义萌宠素材，避免大文件同步复制阻塞主线程。 */
async function importCustomMediaSlot({ title, pathField, typeField, switchToCustom }) {
  const options = {
    title,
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
  await fs.promises.mkdir(customMediaDirectory, { recursive: true });
  await fs.promises.copyFile(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);

  const previousPath = scheduler.settings[pathField];
  const patch = {
    [pathField]: destinationPath,
    [typeField]: mediaType,
  };
  if (switchToCustom) {
    patch.petStyle = PET_STYLES.CUSTOM;
  }

  try {
    const snapshot = applySettings(patch);
    removeCustomMediaFile(previousPath);
    return snapshot;
  } catch (error) {
    if (scheduler.settings[pathField] !== destinationPath) removeCustomMediaFile(destinationPath);
    throw error;
  }
}

/** 选择第一段（出场动作）自定义素材。 */
function selectCustomMedia() {
  return importCustomMediaSlot({
    title: '选择自定义萌宠素材（出场动作）',
    pathField: 'customMediaPath',
    typeField: 'customMediaType',
    switchToCustom: true,
  });
}

/** 选择第二段（趴睡/陪伴循环）自定义素材（全程异步不阻塞主线程）。 */
function selectCustomSleepMedia() {
  return importCustomMediaSlot({
    title: '选择第二段趴睡/陪伴循环素材（WebM / GIF / 图片）',
    pathField: 'customSleepMediaPath',
    typeField: 'customSleepMediaType',
    switchToCustom: false,
  });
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

/** 校验 IPC 来自主面板或浮层的主框架，再调用对应操作；对关闭中窗口的迟到透传请求安静放行。 */
function registerHandler(channel, handler, options = {}) {
  const allowOverlay = Boolean(options.allowOverlay);
  const silentWhenClosing = Boolean(options.silentWhenClosing);
  ipcMain.handle(channel, function handleRequest(event, ...args) {
    const dashboard = getDashboardWindow();
    const overlay = overlayManager.getOverlayWindow();
    const sourceFrame = event.senderFrame;
    const frameUrl = sourceFrame?.url ?? '';
    const isValidFrame = Boolean(sourceFrame && sourceFrame === event.sender.mainFrame);
    const dashboardPage = platformAdapter.matchesPageUrl(frameUrl, DASHBOARD_URL);
    const overlayPage = platformAdapter.matchesPageUrl(frameUrl, OVERLAY_URL);
    const isDashboard = isValidFrame && event.sender === dashboard?.webContents && dashboardPage;
    const isOverlay = isValidFrame && allowOverlay && event.sender === overlay?.webContents && overlayPage;

    if (!isDashboard && !isOverlay) {
      // 窗口刚关闭/切换瞬间，渲染端可能有一条迟到的穿透/取消指令，静默忽略不报错
      if (silentWhenClosing && isValidFrame && (overlayPage || dashboardPage)) {
        return false;
      }
      throw new Error('无权调用该应用接口');
    }
    return handler(...args);
  });
}

/** 注册前端约定的全部 IPC 请求处理器。 */
function registerIpcHandlers() {
  registerHandler(IPC_CHANNELS.GET_SNAPSHOT, () => buildClientSnapshot(), { allowOverlay: true });
  registerHandler(IPC_CHANNELS.UPDATE_SETTINGS, updateDashboardSettings);
  registerHandler(IPC_CHANNELS.PAUSE_MONITOR, () => buildClientSnapshot(scheduler.pause()));
  registerHandler(IPC_CHANNELS.RESUME_MONITOR, () => buildClientSnapshot(scheduler.resume()));
  registerHandler(IPC_CHANNELS.RESET_TIMER, () => buildClientSnapshot(scheduler.resetTimer()));
  registerHandler(IPC_CHANNELS.TRIGGER_BREAK_NOW, (options = {}) => {
    assert(options && typeof options === 'object' && !Array.isArray(options), '无效的休息选项');
    return buildClientSnapshot(scheduler.triggerBreakNow(options));
  });
  registerHandler(IPC_CHANNELS.SNOOZE_BREAK, () => buildClientSnapshot(scheduler.snoozeBreak()), {
    allowOverlay: true,
    silentWhenClosing: true,
  });
  registerHandler(IPC_CHANNELS.SKIP_BREAK, () => buildClientSnapshot(skipBreak()), {
    allowOverlay: true,
    silentWhenClosing: true,
  });
  registerHandler(IPC_CHANNELS.SELECT_CUSTOM_MEDIA, selectCustomMedia);
  registerHandler(IPC_CHANNELS.CLEAR_CUSTOM_MEDIA, clearCustomMedia);
  registerHandler(IPC_CHANNELS.SELECT_CUSTOM_SLEEP_MEDIA, selectCustomSleepMedia);
  registerHandler(IPC_CHANNELS.CLEAR_CUSTOM_SLEEP_MEDIA, clearCustomSleepMedia);
  /** 温柔跑道模式下允许浮层按鼠标位置切换空白区穿透；迟到消息安静忽略。 */
  registerHandler(
    IPC_CHANNELS.SET_OVERLAY_CLICK_THROUGH,
    (ignore) => overlayManager.setClickThrough(Boolean(ignore)),
    { allowOverlay: true, silentWhenClosing: true }
  );
  /** 收起主面板：先摘除全局引用防止重开竞态，再隐藏并异步安全销毁旧窗口。 */
  registerHandler(IPC_CHANNELS.MINIMIZE_TO_TRAY, () => {
    if (!trayAvailable) {
      // 若系统托盘异常不可用，仅最小化到任务栏以防窗口消失找不回
      getDashboardWindow()?.minimize();
      return;
    }
    const win = getDashboardWindow();
    if (!win) return;
    dashboardWindow = null;
    syncDockVisibility();
    try {
      win.hide();
    } catch (_error) {
      // 忽略关闭途中的隐藏异常
    }
    setImmediate(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  }, { silentWhenClosing: true });
  registerHandler(IPC_CHANNELS.GET_RESOURCE_STATS, getResourceStats);
}

/** 尝试初始化托盘，失败时不退出整应用，支持延迟重试 3 次并在托盘不可用时展示面板。 */
function ensureTrayWithRetry(attemptsLeft = 3) {
  if (trayManager.create()) {
    trayAvailable = true;
    if (appInitialized) syncDockVisibility();
    trayManager.updateFromSnapshot(scheduler.getSnapshot());
    return true;
  }
  trayAvailable = false;
  appendRuntimeLog('WARN', `托盘初始化失败，剩余重试次数：${attemptsLeft}`);
  if (attemptsLeft > 0) {
    clearTimeout(trayRetryTimer);
    trayRetryTimer = setTimeout(() => {
      ensureTrayWithRetry(attemptsLeft - 1);
    }, 3000);
    trayRetryTimer.unref();
  }
  return false;
}

/** 停止后台监测、释放托盘与浮层，退出前保存最新统计。 */
function cleanup() {
  clearTimeout(trayRetryTimer);
  trayRetryTimer = null;
  activityMonitor?.stop();
  unregisterEmergencyShortcut();
  overlayManager?.hideAndDestroyOverlay();
  trayManager?.destroy();
  if (scheduler && !SMOKE_TEST) flushStats();
}

/** 初始化全部后端模块，并根据启动模式打开主面板或打印冒烟结果。 */
async function initialize() {
  const menuTemplate = platformAdapter.buildApplicationMenuTemplate(app.name);
  if (menuTemplate) Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate));
  const dataDirectory = app.getPath('userData');
  customMediaDirectory = path.join(dataDirectory, 'custom-media');
  runtimeLogPath = path.join(dataDirectory, 'runtime.log');

  let loginItemSettings;
  if (platformAdapter.platform === 'darwin') {
    try {
      loginItemSettings = app.getLoginItemSettings();
    } catch (error) {
      appendRuntimeLog('WARN', '读取 macOS 登录启动项状态失败，按普通启动处理', error);
    }
  }
  const startSilent = platformAdapter.shouldStartSilent({
    argv: process.argv,
    loginItemSettings,
  });

  store = new AppStore({ dataFilePath: path.join(dataDirectory, 'data.json'), logger: console });
  const { settings, stats } = store.load();

  overlayManager = new OverlayManager({
    preloadPath: PRELOAD_PATH,
    overlayHtmlPath: OVERLAY_HTML,
    onUnexpectedClose: onOverlayUnexpectedClose,
    onEscapePressed: skipBreak,
    platformAdapter,
    logger: console,
  });
  scheduler = new BreakSchedulerStateMachine({ settings, initialStats: stats, onStateChange, onBreakStart, onBreakEnd });
  forceRefreshMediaUrlCache(scheduler.settings);
  savedStats = scheduler.getPersistableStats();
  lastStatsSaveAttempt = Date.now();
  trayManager = new TrayManager({
    platformAdapter,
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

  const trayCreated = ensureTrayWithRetry(SMOKE_TEST ? 0 : 3);

  activityMonitor = new ActivityMonitor({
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

  // 记录子进程异常信息（例如软渲染或网络子进程偶发退出）而不杀死主进程
  app.on('child-process-gone', (_event, details) => {
    appendRuntimeLog('WARN', '子进程退出', details);
  });

  if (SMOKE_TEST) {
    const snapshot = buildClientSnapshot();
    assert.equal(typeof snapshot.settings.enabled, 'boolean', '预检快照缺少有效配置');
    const result = { ...getResourceStats(), phase: snapshot.state.phase, trayAvailable: trayCreated };
    await new Promise(function writeSmokeResult(resolve, reject) {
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
  // 托盘可用且处于静默模式（且未收到二次唤醒）才隐藏面板；否则务必展示可操作主面板，防止无入口静默消失
  if (pendingDashboardOpen || !startSilent || !trayCreated) {
    pendingDashboardOpen = false;
    await openDashboard();
  } else {
    syncDockVisibility();
  }
  appInitialized = true;
}

/** 处理启动失败并释放已成功初始化的资源。 */
function handleStartupFailure(error) {
  appendRuntimeLog('FATAL', '应用初始化失败', error);
  console.error('应用初始化失败', error);
  try {
    cleanup();
  } finally {
    app.exit(1);
  }
}

// 主进程全局兜底日志：防止非致命异步回调未捕获错误引发应用静默闪退
process.on('uncaughtException', (error) => {
  appendRuntimeLog('ERROR', '主进程捕获未处理同步异常', error);
  console.error('主进程未处理异常:', error);
});
process.on('unhandledRejection', (reason) => {
  appendRuntimeLog('ERROR', '主进程捕获未处理 Promise 拒绝', reason);
  console.error('主进程未处理 Promise 拒绝:', reason);
});

if (app.requestSingleInstanceLock()) {
  /** 忽略启动期的激活事件，初始化完成后才响应用户唤醒。 */
  app.on('activate', () => {
    if (appInitialized) openDashboard().catch((error) => appendRuntimeLog('ERROR', '激活主面板失败', error));
  });
  /** 重复启动时，在主实例初始化完成后打开或聚焦主面板，避免启动期抢跑。 */
  app.on('second-instance', (_event, argv) => {
    if (SMOKE_TEST || argv.includes('--smoke-test')) return;
    if (!appInitialized) {
      pendingDashboardOpen = true;
      return;
    }
    openDashboard().catch((error) => {
      appendRuntimeLog('ERROR', '重复启动唤醒主面板失败', error);
    });
  });
  /** 注册此事件后，Electron 在所有窗口关闭时继续驻留托盘运行。 */
  app.on('window-all-closed', () => {});
  app.on('will-quit', cleanup);
  app.whenReady().then(initialize).catch(handleStartupFailure);
} else {
  app.exit(SMOKE_TEST ? 1 : 0);
}
