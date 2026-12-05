/** @file 绘制本地爪印图标并维护 Windows 托盘和 macOS 菜单栏交互。 */
'use strict';

const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { createPlatformAdapter } = require('./platform');
const { APP_PHASES } = require('../shared/ipc-contract');

const ICON_SIZE = 32;
const CLICK_COOLDOWN_MS = 500;

/** 用椭圆组成爪印，以四点采样生成预乘透明度的 BGRA 位图。 */
function drawPawBitmap(size, monochrome) {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = size / ICON_SIZE;
  const pads = [
    [6.5, 12.5, 3.25, 4.3], [12.8, 8.3, 3.35, 4.8],
    [20, 8.3, 3.35, 4.8], [26, 12.5, 3.25, 4.3], [16.2, 21.8, 9.1, 6.7],
  ];
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      let coverage = 0;
      for (const sampleRow of [0.25, 0.75]) {
        for (const sampleColumn of [0.25, 0.75]) {
          for (const [centerX, centerY, radiusX, radiusY] of pads) {
            const relativeX = ((column + sampleColumn) / scale - centerX) / radiusX;
            const relativeY = ((row + sampleRow) / scale - centerY) / radiusY;
            if (relativeX ** 2 + relativeY ** 2 <= 1) {
              coverage += 0.25;
              break;
            }
          }
        }
      }
      const offset = (row * size + column) * 4;
      if (!monochrome) {
        pixels[offset] = Math.round(69 * coverage);
        pixels[offset + 1] = Math.round(146 * coverage);
        pixels[offset + 2] = Math.round(255 * coverage);
      }
      pixels[offset + 3] = Math.round(255 * coverage);
    }
  }
  return pixels;
}

/** 创建窗口和 Windows 托盘共用的彩色图标。 */
function createPawIcon(nativeImageApi = require('electron').nativeImage) {
  return nativeImageApi.createFromBitmap(drawPawBitmap(ICON_SIZE, false), { width: ICON_SIZE, height: ICON_SIZE });
}

/** 按两个像素密度分别绘制透明黑色模板，由菜单栏决定实际颜色。 */
function createMacTemplatePawIcon(nativeImageApi) {
  const icon = nativeImageApi.createEmpty();
  for (const scaleFactor of [1, 2]) {
    const size = 18 * scaleFactor;
    icon.addRepresentation({ scaleFactor, width: size, height: size, buffer: drawPawBitmap(size, true) });
  }
  icon.setTemplateImage(true);
  return icon;
}

/** 将托盘操作交给主进程，并缓存已显示的菜单和提示。 */
class TrayManager {
  /** 保存并校验托盘操作回调，暂不创建系统托盘。 */
  constructor({ onOpenDashboard, onTriggerBreak, onTogglePause, onResetTimer, onQuit, logger,
    platformAdapter = createPlatformAdapter(), electronApis = require('electron') }) {
    this.platformAdapter = platformAdapter;
    this.electronApis = electronApis;
    this.actions = { onOpenDashboard, onTriggerBreak, onTogglePause, onResetTimer, onQuit };
    for (const [actionName, callback] of Object.entries(this.actions)) {
      assert.equal(typeof callback, 'function', `缺少托盘回调：${actionName}`);
    }
    this.logger = logger;
    this.tray = null;
    this.tooltip = null;
    this.menuPaused = null;
    this.lastOpenAt = -Infinity;
  }

  /** 初始化原生托盘菜单，仅在非原生菜单模式下监听点击。 */
  create() {
    if (this.tray) return this.tray;
    try {
      const { Tray, nativeImage } = this.electronApis;
      const nativeMenuOnly = this.platformAdapter.useNativeTrayContextMenuOnly();
      const icon = nativeMenuOnly ? createMacTemplatePawIcon(nativeImage) : createPawIcon(nativeImage);
      assert(!icon.isEmpty(), '托盘图标生成失败');
      this.tray = new Tray(icon);
      if (!nativeMenuOnly) {
        const openDashboard = this.#openFromClick.bind(this);
        this.tray.on('click', openDashboard);
        this.tray.on('double-click', openDashboard);
      }
      this.#refresh('宠物休息提醒', false);
      return this.tray;
    } catch (error) {
      this.logger?.error?.('创建托盘失败', error);
      this.destroy();
      return null;
    }
  }

  /** 根据调度快照更新提示；以分钟显示倒计时以减少刷新。 */
  updateFromSnapshot(snapshot) {
    const state = snapshot?.state ?? snapshot;
    assert(Object.values(APP_PHASES).includes(state?.phase), '无效的托盘运行阶段');
    if (!this.tray) return;
    let status;
    switch (state.phase) {
      case APP_PHASES.PAUSED: status = '已暂停'; break;
      case APP_PHASES.IDLE: status = '暂时离开'; break;
      case APP_PHASES.BREAKING: status = `休息中${this.#formatMinutes(state.breakRemainingSeconds)}`; break;
      case APP_PHASES.SNOOZED: status = `提醒已推迟${this.#formatMinutes(state.snoozeRemainingSeconds)}`; break;
      default: status = `距下次休息${this.#formatMinutes(state.remainingWorkSeconds)}`;
    }
    try {
      this.#refresh(`宠物休息提醒 · ${status}`, state.phase === APP_PHASES.PAUSED);
    } catch (error) {
      this.logger?.warn?.('更新托盘失败', error);
    }
  }

  /** 销毁托盘与本实例添加的监听，并清除刷新缓存。 */
  destroy() {
    if (!this.tray) return;
    this.tray.removeAllListeners();
    this.tray.destroy();
    this.tray = null;
    this.tooltip = null;
    this.menuPaused = null;
    this.lastOpenAt = -Infinity;
  }

  /** 仅在提示文本或暂停状态变化时调用原生托盘 API。 */
  #refresh(tooltip, paused) {
    if (this.tooltip !== tooltip) {
      this.tray.setToolTip(tooltip);
      this.tooltip = tooltip;
    }
    if (this.menuPaused === paused) return;
    const menu = this.electronApis.Menu.buildFromTemplate([
      { label: '打开控制面板', click: this.#invoke.bind(this, 'onOpenDashboard') },
      { label: '立即休息', click: this.#invoke.bind(this, 'onTriggerBreak') },
      { label: paused ? '恢复监测' : '暂停监测', click: this.#invoke.bind(this, 'onTogglePause') },
      { label: '重置计时', click: this.#invoke.bind(this, 'onResetTimer') },
      { type: 'separator' },
      { label: '退出', click: this.#invoke.bind(this, 'onQuit') },
    ]);
    this.tray.setContextMenu(menu);
    this.menuPaused = paused;
  }

  /** 过滤同一次双击附带的重复打开操作。 */
  #openFromClick() {
    const now = performance.now();
    if (now - this.lastOpenAt < CLICK_COOLDOWN_MS) return;
    this.lastOpenAt = now;
    this.#invoke('onOpenDashboard');
  }

  /** 将有效的剩余秒数转换成向上取整的分钟提示。 */
  #formatMinutes(seconds) {
    return Number.isFinite(seconds) && seconds >= 0 ? ` ${Math.ceil(seconds / 60)} 分钟` : '';
  }

  /** 执行托盘操作，记录回调中的同步或异步错误。 */
  #invoke(actionName) {
    try {
      const result = this.actions[actionName]();
      if (result?.then) Promise.resolve(result).catch((error) => this.logger?.error?.(`托盘操作失败：${actionName}`, error));
    } catch (error) {
      this.logger?.error?.(`托盘操作失败：${actionName}`, error);
    }
  }
}

module.exports = { TrayManager, createPawIcon, createMacTemplatePawIcon };
