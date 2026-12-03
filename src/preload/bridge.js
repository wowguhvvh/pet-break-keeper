/** @file 为主面板和休息浮层提供受限的 IPC 接口。 */

'use strict';

const assert = require('node:assert/strict');
const { contextBridge, ipcRenderer } = require('electron');
const { IPC_CHANNELS } = require('../shared/ipc-contract');

/** 订阅状态快照，仅向页面传递数据，并返回对应的取消订阅函数。 */
function onStateUpdated(callback) {
  assert.equal(typeof callback, 'function', '状态监听器必须是函数');

  /** 转交快照，避免将 Electron 事件对象暴露给页面。 */
  function forwardSnapshot(_event, snapshot) {
    callback(snapshot);
  }

  ipcRenderer.on(IPC_CHANNELS.STATE_UPDATED, forwardSnapshot);

  /** 仅移除本次订阅绑定的监听器。 */
  return function unsubscribe() {
    ipcRenderer.removeListener(IPC_CHANNELS.STATE_UPDATED, forwardSnapshot);
  };
}

contextBridge.exposeInMainWorld('petKeeperApi', {
  /** 获取当前应用快照。 */
  getSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.GET_SNAPSHOT),
  /** 发送配置增量。 */
  updateSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_SETTINGS, patch),
  /** 暂停活动监测。 */
  pauseMonitor: () => ipcRenderer.invoke(IPC_CHANNELS.PAUSE_MONITOR),
  /** 恢复活动监测。 */
  resumeMonitor: () => ipcRenderer.invoke(IPC_CHANNELS.RESUME_MONITOR),
  /** 重置本轮工作计时。 */
  resetTimer: () => ipcRenderer.invoke(IPC_CHANNELS.RESET_TIMER),
  /** 按指定模式和宠物触发休息或试看。 */
  triggerBreakNow: (options) => ipcRenderer.invoke(IPC_CHANNELS.TRIGGER_BREAK_NOW, options),
  /** 推迟本次休息提醒。 */
  snoozeBreak: () => ipcRenderer.invoke(IPC_CHANNELS.SNOOZE_BREAK),
  /** 结束当前休息。 */
  skipBreak: () => ipcRenderer.invoke(IPC_CHANNELS.SKIP_BREAK),
  /** 打开本地第一段（出场动作）素材选择器。 */
  selectCustomMedia: () => ipcRenderer.invoke(IPC_CHANNELS.SELECT_CUSTOM_MEDIA),
  /** 清空第一段自定义素材。 */
  clearCustomMedia: () => ipcRenderer.invoke(IPC_CHANNELS.CLEAR_CUSTOM_MEDIA),
  /** 打开本地第二段（趴睡陪伴）素材选择器。 */
  selectCustomSleepMedia: () => ipcRenderer.invoke(IPC_CHANNELS.SELECT_CUSTOM_SLEEP_MEDIA),
  /** 清空第二段自定义素材。 */
  clearCustomSleepMedia: () => ipcRenderer.invoke(IPC_CHANNELS.CLEAR_CUSTOM_SLEEP_MEDIA),
  /** 温柔模式下控制浮层空白区域是否鼠标穿透。 */
  setOverlayClickThrough: (ignore) =>
    ipcRenderer.invoke(IPC_CHANNELS.SET_OVERLAY_CLICK_THROUGH, Boolean(ignore)),
  /** 销毁主面板并继续在托盘运行。 */
  minimizeToTray: () => ipcRenderer.invoke(IPC_CHANNELS.MINIMIZE_TO_TRAY),
  /** 查询当前应用资源占用。 */
  getResourceStats: () => ipcRenderer.invoke(IPC_CHANNELS.GET_RESOURCE_STATS),
  onStateUpdated,
});
