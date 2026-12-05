/** @file 按需管理休息浮层及其渲染进程，具备意外关闭联动、渲染进程崩溃自愈与防竞态销毁机制。 */
'use strict';

const assert = require('node:assert/strict');
const { createPlatformAdapter } = require('./platform');
const { IPC_CHANNELS, REMINDER_MODES } = require('../shared/ipc-contract');

/** 任一时刻最多维护一个休息浮层。 */
class OverlayManager {
  /** 保存预加载脚本、浮层页面路径及意外关闭/失败通知回调。 */
  constructor({ preloadPath, overlayHtmlPath, onUnexpectedClose, onEscapePressed, logger,
    platformAdapter = createPlatformAdapter(), electronApis = require('electron') }) {
    assert(typeof preloadPath === 'string' && preloadPath.length > 0, '缺少预加载脚本路径');
    assert(typeof overlayHtmlPath === 'string' && overlayHtmlPath.length > 0, '缺少浮层页面路径');
    this.preloadPath = preloadPath;
    this.overlayHtmlPath = overlayHtmlPath;
    this.onUnexpectedClose = typeof onUnexpectedClose === 'function' ? onUnexpectedClose : null;
    this.onEscapePressed = onEscapePressed ?? this.onUnexpectedClose;
    this.platformAdapter = platformAdapter;
    this.electronApis = electronApis;
    this.logger = logger;
    this.overlay = null;
  }

  /** 复用同模式窗口，否则安全销毁旧窗口并在鼠标所在屏创建浮层。 */
  showOverlay(snapshotPayload) {
    const mode = snapshotPayload?.state?.currentReminderMode;
    assert(mode === REMINDER_MODES.GENTLE || mode === REMINDER_MODES.FULLSCREEN, '无效的浮层模式');
    if (this.isOverlayOpen() && this.overlay.mode === mode) {
      this.pushSnapshot(snapshotPayload);
      return;
    }

    this.hideAndDestroyOverlay();
    let overlay = null;
    try {
      const fullscreen = mode === REMINDER_MODES.FULLSCREEN;
      const { BrowserWindow, screen } = this.electronApis;
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const { x, y, width, height } = display.workArea;
      // 温柔模式采用 620x420 透明跑道，方便萌宠从屏幕最右侧走入停靠，空白区域配合鼠标穿透不挡办公
      const gentleWidth = Math.min(620, Math.max(360, width - 24));
      const gentleHeight = Math.min(420, Math.max(320, height - 24));
      const bounds = fullscreen ? display.bounds : {
        x: x + width - gentleWidth - 16,
        y: y + height - gentleHeight - 12,
        width: gentleWidth,
        height: gentleHeight,
      };
      const win = new BrowserWindow(this.platformAdapter.getOverlayWindowOptions({
        ...bounds,
        transparent: true, frame: false, alwaysOnTop: true, skipTaskbar: true,
        resizable: false, minimizable: false, maximizable: false, hasShadow: false,
        backgroundColor: '#00000000', show: false,
        webPreferences: {
          preload: this.preloadPath, contextIsolation: true, nodeIntegration: false,
          sandbox: false, spellcheck: false, backgroundThrottling: false,
        },
      }));
      overlay = {
        win,
        mode,
        loaded: false,
        snapshot: snapshotPayload,
        clickThrough: false,
        intentionalClose: false,
        unresponsiveTimer: null,
      };
      this.overlay = overlay;

      if (fullscreen) {
        /** 先摘除当前浮层再通知结算，避免长按、回调重入或旧窗口重复退出。 */
        win.webContents.on('before-input-event', (event, input) => {
          if (input.type !== 'keyDown' || input.key !== 'Escape' || input.control || input.meta ||
              input.alt || input.shift || this.getOverlayWindow() !== win) return;
          event.preventDefault();
          this.hideAndDestroyOverlay();
          try {
            this.onEscapePressed?.('escape');
          } catch (error) {
            this.logger?.error?.('处理浮层 Esc 退出回调失败', error);
          }
        });
      }

      // 监听浮层关闭：若非 hideAndDestroyOverlay 主动关闭（例如 Alt+F4），通知调度器安全退出休息态
      win.once('closed', () => {
        clearTimeout(overlay.unresponsiveTimer);
        const wasCurrent = this.overlay === overlay;
        if (wasCurrent) {
          this.overlay = null;
        }
        if (wasCurrent && !overlay.intentionalClose) {
          this.#notifyUnexpectedClose('overlay-closed');
        }
      });

      // 渲染进程崩溃自愈：立即撤除置顶透明窗口并结束本次休息，绝不把坏窗口锁在桌面上
      win.webContents.on('render-process-gone', (_event, details) => {
        this.logger?.error?.('休息浮层渲染进程异常退出，已自动回收', details);
        if (this.overlay === overlay && !overlay.intentionalClose) {
          this.hideAndDestroyOverlay();
          this.#notifyUnexpectedClose('render-process-gone');
        }
      });

      // 渲染进程长时间无响应保护（给予 4 秒宽限期后自动撤销置顶窗）
      win.on('unresponsive', () => {
        this.logger?.warn?.('休息浮层出现无响应，等待恢复...');
        clearTimeout(overlay.unresponsiveTimer);
        overlay.unresponsiveTimer = setTimeout(() => {
          if (this.overlay === overlay && !overlay.intentionalClose) {
            this.logger?.error?.('休息浮层持续无响应，自动回收并退出本次休息');
            this.hideAndDestroyOverlay();
            this.#notifyUnexpectedClose('unresponsive');
          }
        }, 4000);
      });
      win.on('responsive', () => {
        clearTimeout(overlay.unresponsiveTimer);
        overlay.unresponsiveTimer = null;
      });

      win.once('ready-to-show', () => this.#showReadyWindow(overlay, fullscreen));
      win.webContents.once('did-finish-load', () => {
        if (this.overlay !== overlay) return;
        overlay.loaded = true;
        this.pushSnapshot(overlay.snapshot);
      });
      win.loadFile(this.overlayHtmlPath).catch((error) => this.#handleWindowError(overlay, error));
    } catch (error) {
      this.#handleWindowError(overlay, error);
    }
  }

  /** 显示当前就绪窗口；温柔模式不抢占输入焦点。 */
  #showReadyWindow(overlay, fullscreen) {
    if (this.overlay !== overlay || !this.isOverlayOpen()) return;
    try {
      this.platformAdapter.applyOverlayDisplayPolicies(overlay.win);
      overlay.win.setAlwaysOnTop(true, fullscreen ? 'screen-saver' : 'floating');
      if (fullscreen) overlay.win.show();
      else overlay.win.showInactive();
    } catch (error) {
      this.#handleWindowError(overlay, error);
    }
  }

  /** 记录当前窗口的错误、回收窗口并通知调度器退出休息，忽略旧窗口的迟到回调。 */
  #handleWindowError(overlay, error) {
    if (overlay && this.overlay !== overlay) return;
    this.logger?.error?.('创建或显示休息浮层失败', error);
    this.hideAndDestroyOverlay();
    this.#notifyUnexpectedClose('window-error');
  }

  /** 安全通知上层调度器回收状态，捕获回调异常避免级联报错。 */
  #notifyUnexpectedClose(reason) {
    if (!this.onUnexpectedClose) return;
    try {
      this.onUnexpectedClose(reason);
    } catch (error) {
      this.logger?.error?.('处理浮层意外关闭回调失败', error);
    }
  }

  /** 推送已就绪的快照；加载期间仅保留最新一份。 */
  pushSnapshot(snapshotPayload) {
    assert(snapshotPayload?.state && typeof snapshotPayload.state === 'object', '缺少浮层状态');
    if (!this.isOverlayOpen()) return;
    const { win, loaded } = this.overlay;
    this.overlay.snapshot = snapshotPayload;
    if (!loaded || win.webContents.isDestroyed()) return;
    try {
      win.webContents.send(IPC_CHANNELS.STATE_UPDATED, snapshotPayload);
    } catch (error) {
      this.logger?.warn?.('推送浮层状态失败', error);
    }
  }

  /** 仅在温柔跑道模式下切换空白区域鼠标穿透状态，减少重复原生调用。 */
  setClickThrough(ignore) {
    if (!this.isOverlayOpen() || this.overlay.mode !== REMINDER_MODES.GENTLE) return false;
    const nextIgnore = Boolean(ignore);
    if (this.overlay.clickThrough === nextIgnore) return true;
    try {
      this.overlay.win.setIgnoreMouseEvents(nextIgnore, { forward: true });
      this.overlay.clickThrough = nextIgnore;
      return true;
    } catch (error) {
      this.logger?.warn?.('切换温柔浮层鼠标穿透失败', error);
      return false;
    }
  }

  /** 标记主动关闭、立即隐藏撤除置顶，并在下个事件循环安全销毁窗口，避免 IPC 同步自毁竞态。 */
  hideAndDestroyOverlay() {
    const current = this.overlay;
    this.overlay = null;
    if (!current) return;
    current.intentionalClose = true;
    clearTimeout(current.unresponsiveTimer);
    const { win } = current;
    if (!win || win.isDestroyed()) return;
    try {
      win.setAlwaysOnTop(false);
      win.hide();
    } catch (_error) {
      // 窗口可能已进入销毁态，忽略隐藏异常
    }
    setImmediate(() => {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    });
  }

  /** 判断是否还有未销毁的浮层窗口，包括正在加载的窗口。 */
  isOverlayOpen() {
    return this.getOverlayWindow() !== null;
  }

  /** 获取当前有效的浮层窗口，没有时返回 null。 */
  getOverlayWindow() {
    const win = this.overlay?.win;
    return win && !win.isDestroyed() ? win : null;
  }
}

module.exports = { OverlayManager };
