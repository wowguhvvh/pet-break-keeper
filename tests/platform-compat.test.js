/** @file 在纯 Node 中验证双平台策略、主进程启动顺序和原生窗口事件。 */
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test, mock } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { compileFunction } = require('node:vm');
const { createPlatformAdapter } = require('../src/main/platform');
const { ActivityMonitor, WindowsActivityMonitor } = require('../src/main/activity-monitor');
const { TrayManager } = require('../src/main/tray-manager');
const { OverlayManager } = require('../src/main/overlay-manager');
const { IPC_CHANNELS, REMINDER_MODES } = require('../src/shared/ipc-contract');

/** 将模拟实例包装为支持 new 的依赖构造器。 */
function constructorFor(instance) {
  /** 向被测调用方返回本用例的实例。 */
  return function TestConstructor() { return instance; };
}

/** 记录窗口生命周期，保留已销毁窗口以模拟迟到事件。 */
class TestWindow extends EventEmitter {
  /** 捕获构造选项并提供可派发原生事件的页面对象。 */
  constructor(options) {
    super();
    this.options = options;
    this.calls = [];
    this.webContents = new EventEmitter();
    this.webContents.isDestroyed = () => this.isDestroyed();
    this.setAlwaysOnTop = mock.fn();
    this.hide = mock.fn();
    this.focus = mock.fn();
    this.restore = mock.fn();
  }
  /** 模拟未最小化状态，便于验证重复唤醒聚焦路径。 */
  isMinimized() { return false; }
  /** 记录跨桌面配置及其相对显示顺序。 */
  setVisibleOnAllWorkspaces(...args) { this.calls.push(args); }
  /** 记录全屏浮层或面板显示。 */
  show() { this.calls.push('show'); }
  /** 记录不抢焦点的浮层显示。 */
  showInactive() { this.calls.push('showInactive'); }
  /** 将真实加载路径编码为主框架地址。 */
  async loadFile(file) { this.webContents.mainFrame = { url: pathToFileURL(file).href }; }
  /** 查询当前销毁状态。 */
  isDestroyed() { return Boolean(this.destroyed); }
  /** 模拟原生关闭事件。 */
  destroy() { this.destroyed = true; this.emit('closed'); }
}

for (const platform of ['win32', 'darwin']) {
  const adapter = createPlatformAdapter(platform);
  const isMac = platform === 'darwin';

  /** 用同一组启动来源覆盖现代登录项、旧版隐藏启动以及手动启动。 */
  test(`${platform} 登录项参数与静默启动来源`, () => {
    for (const autoLaunch of [true, false]) {
      for (const portable of ['portable.exe', '']) {
        const options = adapter.getLoginItemOptions(autoLaunch, {
          env: { PORTABLE_EXECUTABLE_FILE: portable }, execPath: 'app.exe',
        });
        assert.deepEqual(options, isMac ? { openAtLogin: autoLaunch, openAsHidden: true }
          : { openAtLogin: autoLaunch, path: portable || 'app.exe', args: ['--silent'] });
      }
    }
    for (const [argv, loginItemSettings, expected] of [
      [[], undefined, false], [['--silent'], undefined, true], [['--silent-mode'], {}, false],
      [[], { openAtLogin: true, openAsHidden: true }, false],
      [[], { wasOpenedAtLogin: true, wasOpenedAsHidden: false }, isMac],
      [[], { wasOpenedAsHidden: true }, isMac], [[], { wasOpenedAtLogin: false }, false],
    ]) assert.equal(adapter.shouldStartSilent({ argv, loginItemSettings }), expected);
  });

  /** 验证四种面板与托盘组合，以及完整编码路径的授权边界。 */
  test(`${platform} 程序坞入口和页面地址`, () => {
    for (const hasDashboard of [true, false]) {
      for (const trayAvailable of [true, false]) {
        const dock = { show: mock.fn(), hide: mock.fn() };
        adapter.syncDockVisibility({ dock }, { hasDashboard, trayAvailable });
        assert.equal(dock.show.mock.callCount(), Number(isMac && (hasDashboard || !trayAvailable)));
        assert.equal(dock.hide.mock.callCount(), Number(isMac && !hasDashboard && trayAvailable));
      }
    }
    const url = pathToFileURL(path.resolve('中文 目录#1', 'Dashboard.html')).href;
    assert.match(url, /%20.*%23/);
    assert.equal(adapter.matchesPageUrl(url, url), true);
    assert.equal(adapter.matchesPageUrl(url.replace('Dashboard', 'dashboard'), url), !isMac);
    for (const invalid of [decodeURI(url), url.replace('%23', '#'), `${url}?x`, `${url}#x`]) {
      assert.equal(adapter.matchesPageUrl(invalid, url), false);
    }
    const focusMock = mock.fn();
    adapter.focusApp({ focus: focusMock });
    assert.deepEqual(focusMock.mock.calls.map((call) => call.arguments), isMac ? [[{ steal: true }]] : []);
  });

  /** 检查两个实际像素缓冲区、菜单绑定及 Windows 点击去重。 */
  test(`${platform} 托盘图标与点击策略`, () => {
    const image = { isEmpty: () => false, addRepresentation: mock.fn(), setTemplateImage: mock.fn() };
    const nativeImage = { createEmpty: mock.fn(() => image), createFromBitmap: mock.fn(() => image) };
    const tray = Object.assign(new EventEmitter(), { setContextMenu: mock.fn(), setToolTip: mock.fn() });
    const onOpenDashboard = mock.fn();
    const manager = new TrayManager({ platformAdapter: adapter, onOpenDashboard,
      onTriggerBreak: mock.fn(), onTogglePause: mock.fn(), onResetTimer: mock.fn(), onQuit: mock.fn(),
      electronApis: { Tray: constructorFor(tray), Menu: { buildFromTemplate: (menu) => menu }, nativeImage },
    });
    assert.equal(manager.create(), tray);
    assert.equal(nativeImage.createFromBitmap.mock.callCount(), Number(!isMac));
    if (isMac) {
      assert.deepEqual(image.setTemplateImage.mock.calls.map((call) => call.arguments), [[true]]);
      const representations = image.addRepresentation.mock.calls.map((call) => call.arguments[0]);
      assert.deepEqual(representations.map(({ scaleFactor, width, height }) => [scaleFactor, width, height]),
        [[1, 18, 18], [2, 36, 36]]);
      for (const { buffer, width, height } of representations) {
        assert.equal(buffer.length, width * height * 4);
        const alpha = new Set();
        for (let offset = 0; offset < buffer.length; offset += 4) {
          assert.equal(buffer.readUIntLE(offset, 3), 0);
          alpha.add(buffer[offset + 3]);
        }
        assert(alpha.has(0) && alpha.has(255) && alpha.size > 2);
      }
    } else {
      const [pixels, dimensions] = nativeImage.createFromBitmap.mock.calls[0].arguments;
      assert.deepEqual(dimensions, { width: 32, height: 32 });
      assert(pixels.some((value, index) => index % 4 !== 3 && value > 0));
      assert.equal(image.setTemplateImage.mock.callCount(), 0);
    }
    for (const event of ['click', 'double-click']) {
      assert.equal(tray.listenerCount(event), Number(!isMac));
      tray.emit(event);
    }
    assert.equal(onOpenDashboard.mock.callCount(), Number(!isMac));
    tray.setContextMenu.mock.calls[0].arguments[0][0].click();
    assert.equal(onOpenDashboard.mock.callCount(), Number(!isMac) + 1);
  });

  /** 跨模式切换后旧窗口不能结算；裸 Esc 只在当前全屏浮层生效一次。 */
  test(`${platform} 浮层显示顺序、Esc 修饰键和迟到事件`, async () => {
    const bounds = { x: 0, y: 0, width: 1200, height: 900 };
    const onEscapePressed = mock.fn();
    const onUnexpectedClose = mock.fn();
    const options = { preloadPath: __filename, overlayHtmlPath: __filename, platformAdapter: adapter,
      onUnexpectedClose, electronApis: { BrowserWindow: TestWindow, screen: {
        getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ bounds, workArea: bounds }),
      } },
    };
    const manager = new OverlayManager({ ...options, onEscapePressed });
    /** 打开指定模式并触发原生显示通知。 */
    function show(mode, target = manager) {
      target.showOverlay({ state: { currentReminderMode: mode } });
      const win = target.getOverlayWindow();
      win.emit('ready-to-show');
      assert.equal(win.options.fullscreenable, isMac ? false : undefined);
      assert.equal(win.options.hiddenInMissionControl, isMac ? true : undefined);
      const showMethod = mode === REMINDER_MODES.FULLSCREEN ? 'show' : 'showInactive';
      assert.deepEqual(
        win.calls,
        isMac ? [[true, { visibleOnFullScreen: true, skipTransformProcessType: true }], showMethod] : [showMethod]
      );
      return win;
    }
    const old = show(REMINDER_MODES.FULLSCREEN);
    const gentle = show(REMINDER_MODES.GENTLE);
    assert.equal(gentle.webContents.listenerCount('before-input-event'), 0);
    const current = show(REMINDER_MODES.FULLSCREEN);
    const event = { preventDefault: mock.fn() };
    const escape = { type: 'keyDown', key: 'Escape' };
    old.webContents.emit('before-input-event', event, escape);
    for (const patch of [{ type: 'keyUp' }, { key: 'Enter' }, ...['control', 'meta', 'alt', 'shift'].map(
      (modifier) => ({ [modifier]: true })
    )]) current.webContents.emit('before-input-event', event, { ...escape, ...patch });
    assert.equal(event.preventDefault.mock.callCount(), 0);
    assert.equal(onEscapePressed.mock.callCount(), 0);
    current.webContents.emit('before-input-event', event, escape);
    current.webContents.emit('before-input-event', event, { ...escape, isAutoRepeat: true });
    await nextTurn();
    assert.equal(event.preventDefault.mock.callCount(), 1);
    assert.equal(onEscapePressed.mock.callCount(), 1);
    assert.equal(onUnexpectedClose.mock.callCount(), 0);
    const fallback = new OverlayManager(options);
    show(REMINDER_MODES.FULLSCREEN, fallback).webContents.emit('before-input-event', event, escape);
    await nextTurn();
    assert.equal(onUnexpectedClose.mock.callCount(), 1);
    const errorLogger = { error: mock.fn() };
    const throwingManager = new OverlayManager({
      ...options,
      logger: errorLogger,
      onEscapePressed: () => { throw new Error('模拟回调失败'); },
    });
    assert.doesNotThrow(() => {
      show(REMINDER_MODES.FULLSCREEN, throwingManager).webContents.emit('before-input-event', event, escape);
    });
    await nextTurn();
    assert.equal(errorLogger.error.mock.callCount(), 1);
  });
}

/** 验证电源事件顺序、恢复后仍锁屏，以及重复启停不会影响其他订阅者。 */
test('活动监测器兼容旧名称，锁屏跨休眠保留，监听随启停成对增减', () => {
  assert.equal(WindowsActivityMonitor, ActivityMonitor);
  const powerMonitor = Object.assign(new EventEmitter(), { getSystemIdleTime: () => 0 });
  const events = ['lock-screen', 'suspend', 'resume', 'unlock-screen'];
  const received = [];
  const external = mock.fn();
  powerMonitor.on('resume', external);
  const monitor = new ActivityMonitor({ powerMonitor, onTick: mock.fn(),
    onLock: () => received.push('lock-screen'), onUnlock: () => received.push('unlock-screen'),
    onSuspend: () => received.push('suspend'), onResume: () => received.push('resume'),
  });
  try {
    for (let cycle = 0; cycle < 2; cycle += 1) {
      received.length = 0;
      monitor.start();
      monitor.start();
      for (const event of events) {
        assert.equal(powerMonitor.listenerCount(event), event === 'resume' ? 2 : 1);
        powerMonitor.emit(event);
        assert.equal(monitor.isSystemLocked, event !== 'unlock-screen');
      }
      assert.deepEqual(received, events);
      monitor.stop();
      monitor.stop();
      assert.deepEqual(powerMonitor.eventNames(), ['resume']);
      assert.deepEqual(powerMonitor.listeners('resume'), [external]);
    }
  } finally { monitor.stop(); }
});

/** 隔离执行真正的主进程入口；不创建 Electron 窗口、真实定时器或用户数据文件。 */
function launchMain(platform, trayAvailable, options = {}) {
  const startup = [];
  const windows = [];
  const handlers = new Map();
  const app = Object.assign(new EventEmitter(), {
    name: '测试应用', dock: { show: mock.fn(), hide: mock.fn() }, commandLine: { appendSwitch: mock.fn() },
    focus: mock.fn(),
    disableHardwareAcceleration: () => startup.push('disable'), requestSingleInstanceLock: () => true,
    whenReady: () => { startup.push('whenReady'); return Promise.resolve(); },
    isReady: () => true, getPath: () => __dirname, quit: mock.fn(),
    getLoginItemSettings: options.getLoginItemSettings ?? (() => ({ wasOpenedAtLogin: true })),
    setLoginItemSettings: mock.fn(),
    exit: (code) => assert.fail(`意外退出：${code}`),
  });
  const Menu = { buildFromTemplate: (template) => template, setApplicationMenu: mock.fn() };
  const entry = require.resolve('../src/main/main');
  const localRequire = createRequire(entry);
  /** 将构造出的面板保留给用例检查。 */
  class Dashboard extends TestWindow {
    /** 模拟窗口登记。 */
    constructor(options) { super(options); windows.push(this); }
    /** 提供缓存清理逻辑使用的窗口列表。 */
    static getAllWindows() { return windows.filter((win) => !win.isDestroyed()); }
  }
  const injected = {
    electron: { app, BrowserWindow: Dashboard, Menu, ipcMain: { handle: handlers.set.bind(handlers) },
      session: { defaultSession: { clearCache: async () => {} } } },
    './platform': { createPlatformAdapter: () => createPlatformAdapter(platform) },
    './store': { AppStore: constructorFor({ load: () => ({ settings: {}, stats: {} }) }) },
    './activity-monitor': { ActivityMonitor: constructorFor({ start: mock.fn() }) },
    './overlay-manager': { OverlayManager: constructorFor({ getOverlayWindow: () => null }) },
    './tray-manager': { TrayManager: constructorFor({ create: () => trayAvailable, updateFromSnapshot: mock.fn() }),
      createPawIcon: mock.fn() },
    'node:fs': { existsSync: () => false, appendFileSync: mock.fn() },
  };
  const isolatedProcess = Object.assign(new EventEmitter(), { env: {}, execPath: 'app.exe', argv: [] });
  const run = compileFunction(readFileSync(entry, 'utf8'), ['require', '__dirname', 'process', 'setTimeout']);
  run((name) => injected[name] ?? localRequire(name), path.resolve('中文 空间#1', 'Main'), isolatedProcess,
    () => ({ unref: mock.fn() }));
  return { app, Menu, startup, windows, handlers };
}

/** 从入口验证硬件策略必须在 ready 前执行，以及登录期间和登录后激活的区别。 */
for (const [platform, trayAvailable] of [['win32', true], ['darwin', true], ['darwin', false]]) {
  test(`${platform} 主进程启动、激活、IPC 与托盘回退（托盘 ${trayAvailable}）`, async () => {
    const { app, Menu, startup, windows, handlers } = launchMain(platform, trayAvailable);
    const isMac = platform === 'darwin';
    assert.deepEqual(startup, isMac ? ['whenReady'] : ['disable', 'whenReady']);
    app.emit('activate');
    assert.equal(windows.length, 0);
    await nextTurn();
    assert.equal(Menu.setApplicationMenu.mock.callCount(), Number(isMac));
    if (isMac) {
      const [menu] = Menu.setApplicationMenu.mock.calls[0].arguments;
      assert.deepEqual(menu.map(({ role }) => role), ['appMenu', 'fileMenu', 'editMenu', 'windowMenu']);
    }
    if (isMac && trayAvailable) {
      assert.equal(windows.length, 0);
      assert.equal(app.dock.hide.mock.callCount(), 1);
      app.emit('activate');
      await nextTurn();
    }
    assert.equal(windows.length, 1);
    assert.equal(app.dock.show.mock.callCount(), Number(isMac));
    assert.deepEqual(app.focus.mock.calls.map((call) => call.arguments), isMac ? [[{ steal: true }]] : []);
    const win = windows[0];
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const snapshot = handlers.get(IPC_CHANNELS.GET_SNAPSHOT);
    assert.equal(snapshot(event).platform, platform);
    const originalUrl = event.senderFrame.url;
    event.senderFrame.url = originalUrl.replace('/dashboard/', '/Dashboard/');
    if (isMac) assert.throws(() => snapshot(event), /无权/);
    else assert.equal(snapshot(event).platform, platform);
    event.senderFrame.url = `${originalUrl}#x`;
    assert.throws(() => snapshot(event), /无权/);
    event.senderFrame.url = originalUrl;
    assert.throws(() => snapshot({ ...event, senderFrame: { url: originalUrl } }), /无权/);
    if (trayAvailable) {
      handlers.get(IPC_CHANNELS.MINIMIZE_TO_TRAY)(event);
      assert.equal(app.dock.hide.mock.callCount(), isMac ? 2 : 0);
      await nextTurn();
    } else {
      win.destroy();
      assert.equal(app.dock.hide.mock.callCount(), 0);
      assert.equal(app.dock.show.mock.callCount(), 2);
    }
  });
}

/** 验证读取 macOS 登录项失败时不会阻断启动，会回退为打开面板。 */
test('darwin 读取登录启动项异常时安全回退并正常启动', async () => {
  const { app, windows } = launchMain('darwin', true, {
    getLoginItemSettings: () => { throw new Error('login item api unavailable'); },
  });
  await nextTurn();
  assert.equal(windows.length, 1);
  assert.equal(app.dock.show.mock.callCount(), 1);
  assert.deepEqual(app.focus.mock.calls.map((call) => call.arguments), [[{ steal: true }]]);
});

/** 验证启动期收到 second-instance 不会在初始化前抢跑，并在初始化后补开且聚焦主面板。 */
test('darwin 启动期收到 second-instance 延后补开主面板，初始化后再触发可聚焦', async () => {
  const { app, windows } = launchMain('darwin', true);
  // 初始化未完成前模拟重复双击，此时不能抢跑创建窗口
  app.emit('second-instance', {}, ['app']);
  assert.equal(windows.length, 0);
  await nextTurn();
  // 虽然 wasOpenedAtLogin=true，但因收到过二次唤醒，初始化结束后应自动补开主面板
  assert.equal(windows.length, 1);
  assert.equal(app.focus.mock.callCount(), 1);
  // 初始化完成后再次收到 second-instance，应复用并聚焦现有面板
  app.emit('second-instance', {}, ['app']);
  await nextTurn();
  assert.equal(windows.length, 1);
  assert.equal(windows[0].focus.mock.callCount(), 1);
  assert.equal(app.focus.mock.callCount(), 2);
});
