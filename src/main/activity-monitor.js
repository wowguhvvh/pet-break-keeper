/** @file 通过 Electron 低频采集系统空闲时间与电源事件。 */
'use strict';

const assert = require('node:assert/strict');

/** 管理单个空闲采样定时器及其电源事件监听。 */
class ActivityMonitor {
  /** 校验采样依赖并保存回调，不立即注册监听。 */
  constructor({ powerMonitor, intervalMs = 1000, onTick, onLock, onUnlock, onSuspend, onResume, logger }) {
    assert.equal(typeof powerMonitor?.getSystemIdleTime, 'function');
    assert.equal(typeof powerMonitor.on, 'function');
    assert.equal(typeof powerMonitor.removeListener, 'function');
    assert(Number.isInteger(intervalMs) && intervalMs > 0 && intervalMs <= 2147483647, '无效的采样间隔');
    assert.equal(typeof onTick, 'function');
    for (const callback of [onLock, onUnlock, onSuspend, onResume]) {
      assert(callback == null || typeof callback === 'function', '无效的电源事件回调');
    }

    this.powerMonitor = powerMonitor;
    this.intervalMs = intervalMs;
    this.onTick = onTick;
    this.logger = logger;
    this.timer = null;
    this.isSystemLocked = false;
    this.idleReadFailed = false;
    this.listeners = {
      'lock-screen': this.#handlePowerEvent.bind(this, 'lock-screen', onLock),
      'unlock-screen': this.#handlePowerEvent.bind(this, 'unlock-screen', onUnlock),
      suspend: this.#handlePowerEvent.bind(this, 'suspend', onSuspend),
      resume: this.#handlePowerEvent.bind(this, 'resume', onResume),
    };
  }

  /** 注册电源监听并启动周期采样；重复调用不会增加资源。 */
  start() {
    if (this.timer !== null) return;
    for (const [eventName, listener] of Object.entries(this.listeners)) {
      this.powerMonitor.on(eventName, listener);
    }
    this.timer = setInterval(() => this.#tick(), this.intervalMs);
  }

  /** 清理本实例的定时器和监听，不影响其他订阅者。 */
  stop() {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
    for (const [eventName, listener] of Object.entries(this.listeners)) {
      this.powerMonitor.removeListener(eventName, listener);
    }
    this.isSystemLocked = false;
    this.idleReadFailed = false;
  }

  /** 更新锁屏标记后转发电源事件。 */
  #handlePowerEvent(eventName, callback) {
    if (eventName === 'lock-screen') this.isSystemLocked = true;
    if (eventName === 'unlock-screen') this.isSystemLocked = false;
    try {
      callback?.();
    } catch (error) {
      this.logger?.error?.(`处理电源事件失败：${eventName}`, error);
    }
  }

  /** 读取空闲秒数；连续读取失败只记录一次并回退到零。 */
  #tick() {
    let idleSeconds = 0;
    try {
      const sampledSeconds = this.powerMonitor.getSystemIdleTime();
      assert(Number.isFinite(sampledSeconds) && sampledSeconds >= 0, '无效的空闲秒数');
      idleSeconds = sampledSeconds;
      this.idleReadFailed = false;
    } catch (error) {
      if (!this.idleReadFailed) this.logger?.warn?.('读取系统空闲时间失败', error);
      this.idleReadFailed = true;
    }
    try {
      this.onTick({ idleSeconds, isSystemLocked: this.isSystemLocked });
    } catch (error) {
      this.logger?.error?.('处理活动采样失败', error);
    }
  }
}

module.exports = { ActivityMonitor, WindowsActivityMonitor: ActivityMonitor };
