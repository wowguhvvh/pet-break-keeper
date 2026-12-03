/** @file 按需管理休息浮层及其渲染进程。 */
'use strict';

const assert = require('node:assert/strict');
const { BrowserWindow, screen } = require('electron');
const { IPC_CHANNELS, REMINDER_MODES } = require('../shared/ipc-contract');

/** 任一时刻最多维护一个休息浮层。 */
class OverlayManager {
  /** 保存预加载脚本与浮层页面的路径。 */
  constructor({ preloadPath, overlayHtmlPath, logger }) {
    assert(typeof preloadPath === 'string' && preloadPath.length > 0, '缺少预加载脚本路径');
    assert(typeof overlayHtmlPath === 'string' && overlayHtmlPath.length > 0, '缺少浮层页面路径');
    this.preloadPath = preloadPath;
    this.overlayHtmlPath = overlayHtmlPath;
    this.logger = logger;
    this.overlay = null;
  }

  /** 复用同模式窗口，否则销毁旧窗口并在鼠标所在屏创建浮层。 */
  showOverlay(snapshotPayload) {
    const mode = snapshotPayload?.state?.currentReminderMode;
    assert(mode === REMINDER_MODES.GENTLE || mode === REMINDER_MODES.FULLSCREEN, '无效的浮层模式');
    if (this.isOverlayOpen() && this.overlay.mode === mode) {
      this.pushSnapshot(snapshotPayload);
      return;
    }

    this.hideAndDestroyOverlay();
    let overlay;
    try {
      const fullscreen = mode === REMINDER_MODES.FULLSCREEN;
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
      const win = new BrowserWindow({
        ...bounds,
        transparent: true, frame: false, alwaysOnTop: true, skipTaskbar: true,
        resizable: false, minimizable: false, maximizable: false, hasShadow: false,
        backgroundColor: '#00000000', show: false,
        webPreferences: {
          preload: this.preloadPath, contextIsolation: true, nodeIntegration: false,
          sandbox: false, spellcheck: false, backgroundThrottling: false,
        },
      });
      overlay = { win, mode, loaded: false, snapshot: snapshotPayload, clickThrough: false };
      this.overlay = overlay;
      win.once('closed', () => {
        if (this.overlay === overlay) this.overlay = null;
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
      overlay.win.setAlwaysOnTop(true, fullscreen ? 'screen-saver' : 'floating');
      if (fullscreen) overlay.win.show();
      else overlay.win.showInactive();
    } catch (error) {
      this.#handleWindowError(overlay, error);
    }
  }

  /** 记录当前窗口的错误并回收窗口，忽略旧窗口的迟到回调。 */
  #handleWindowError(overlay, error) {
    if (overlay && this.overlay !== overlay) return;
    this.logger?.error?.('创建或显示休息浮层失败', error);
    if (overlay) this.hideAndDestroyOverlay();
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
    if (!this.isOverlayOpen() || this.overlay.mode !== REMINDER_MODES.GENTLE) return;
    const nextIgnore = Boolean(ignore);
    if (this.overlay.clickThrough === nextIgnore) return;
    try {
      this.overlay.win.setIgnoreMouseEvents(nextIgnore, { forward: true });
      this.overlay.clickThrough = nextIgnore;
    } catch (error) {
      this.logger?.warn?.('切换温柔浮层鼠标穿透失败', error);
    }
  }

  /** 先立即隐藏再在当前事件循环后安全销毁窗口，避免 IPC 同步自毁引发竞态卡顿。 */
  hideAndDestroyOverlay() {
    const win = this.getOverlayWindow();
    this.overlay = null;
    if (!win) return;
    try {
      win.hide();
    } catch (_error) {
      // 窗口可能已在关闭流程中，忽略隐藏异常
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
