/** @file 纯逻辑休息调度器；所有时间输入来自调用方，不持有系统定时器。 */
'use strict';

const assert = require('node:assert/strict');
const {
  APP_PHASES,
  PET_CHOICES,
  CONCRETE_PETS,
  CONCRETE_ANIMATION_STYLES,
  REMINDER_MODES,
} = require('../shared/ipc-contract');
const { normalizeSettings, mergeSettings } = require('../shared/settings-validator');

/** 根据随机源在候选列表中均匀选择一个元素。 */
function pickRandomItem(items, randomProvider) {
  const ratio = Number(randomProvider());
  const safeRatio = Number.isFinite(ratio) ? Math.min(Math.max(ratio, 0), 0.999999) : 0;
  return items[Math.floor(safeRatio * items.length)];
}

/** 使用本地日历而不是 UTC 日期划分每日统计。 */
function localDateKey(timestamp) {
  const date = new Date(timestamp);
  assert(Number.isFinite(date.getTime()), '时钟必须返回有效日期或毫秒时间戳');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** 将无效的磁盘统计或系统空闲读数降级为零。 */
function nonnegativeSeconds(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** 管理工作、空闲、暂停、休息与推迟五个阶段，向外发布独立快照。 */
class BreakSchedulerStateMachine {
  /** 注入配置、当日统计、时钟、随机源及可选的同步通知回调。 */
  constructor({ settings, initialStats, nowProvider = Date.now, randomProvider = Math.random,
    onStateChange, onBreakStart, onBreakEnd } = {}) {
    this.settings = normalizeSettings(settings);
    this.nowProvider = nowProvider;
    this.randomProvider = randomProvider;
    this.onStateChange = onStateChange;
    this.onBreakStart = onBreakStart;
    this.onBreakEnd = onBreakEnd;
    this.phase = this.settings.enabled ? APP_PHASES.WORKING : APP_PHASES.PAUSED;
    this.activeSeconds = 0;
    this.idleSessionSeconds = 0;
    this.breakRemainingSeconds = 0;
    this.breakTotalSeconds = 0;
    this.snoozeRemainingSeconds = 0;
    this.isPreviewBreak = false;
    this.prePreviewState = null;
    this.currentPet = PET_CHOICES.CAT;
    this.currentAnimationStyle = CONCRETE_ANIMATION_STYLES[0];
    this.currentReminderMode = this.settings.reminderMode;
    this.lockedAt = null;
    this.suspendedAt = null;
    this.lastTickAt = this.#readClock();
    if (initialStats?.statsDate === this.statsDate) {
      this.todayActiveSeconds = nonnegativeSeconds(initialStats.todayActiveSeconds);
      this.todayCompletedBreaks = nonnegativeSeconds(initialStats.todayCompletedBreaks);
    }
  }

  /** 对每个输入事件只读取一次时钟，先切换统计日期再修改计数。 */
  #readClock() {
    const timestamp = Number(this.nowProvider());
    const dateKey = localDateKey(timestamp);
    if (this.statsDate !== dateKey) {
      this.statsDate = dateKey;
      this.todayActiveSeconds = 0;
      this.todayCompletedBreaks = 0;
    }
    this.lastUpdatedAt = timestamp;
    return timestamp;
  }

  /** 在状态提交后发送生命周期事件，再发送统一的状态变化通知。 */
  #publish(reason) {
    const snapshot = this.getSnapshot();
    if (reason === 'started') this.onBreakStart?.(snapshot);
    else if (reason) this.onBreakEnd?.({ reason, snapshot });
    this.onStateChange?.(snapshot);
    return snapshot;
  }

  /** 锁定本次休息的倒计时、模式、具体宠物与出场动画风格，后续配置修改不覆盖它们。 */
  #beginBreak({ mode, pet, animationStyle, previewSeconds, isPreview } = {}) {
    const isPreviewMode = isPreview === true;
    // 试看模式保留用户当前工作进度与阶段，试看结束后无损还原
    if (isPreviewMode && this.phase !== APP_PHASES.BREAKING) {
      this.prePreviewState = {
        phase: this.phase,
        activeSeconds: this.activeSeconds,
        snoozeRemainingSeconds: this.snoozeRemainingSeconds,
      };
    } else if (!isPreviewMode) {
      this.prePreviewState = null;
    }

    // 默认从 6 只写实萌宠中随机挑选；若使用系统随机源则尽量避免连续两次抽到同一只
    if (CONCRETE_PETS.includes(pet)) {
      this.currentPet = pet;
    } else {
      let pickedPet = pickRandomItem(CONCRETE_PETS, this.randomProvider);
      if (this.randomProvider === Math.random && pickedPet === this.currentPet && CONCRETE_PETS.length > 1) {
        const nextIndex = (CONCRETE_PETS.indexOf(pickedPet) + 1) % CONCRETE_PETS.length;
        pickedPet = CONCRETE_PETS[nextIndex];
      }
      this.currentPet = pickedPet;
    }

    // 出场动画轨迹由后台自动随机搭配，界面不暴露繁琐选项
    this.currentAnimationStyle = CONCRETE_ANIMATION_STYLES.includes(animationStyle)
      ? animationStyle
      : pickRandomItem(CONCRETE_ANIMATION_STYLES, this.randomProvider);

    this.currentReminderMode = Object.values(REMINDER_MODES).includes(mode) ? mode : this.settings.reminderMode;
    this.breakTotalSeconds = Number.isSafeInteger(previewSeconds) && previewSeconds > 0
      ? previewSeconds : this.settings.breakMinutes * 60;
    this.breakRemainingSeconds = this.breakTotalSeconds;
    if (!isPreviewMode) {
      this.activeSeconds = 0;
    }
    this.idleSessionSeconds = 0;
    this.snoozeRemainingSeconds = 0;
    this.isPreviewBreak = isPreviewMode;
    this.phase = APP_PHASES.BREAKING;
    this.lastTickAt = this.lastUpdatedAt;
    return this.#publish('started');
  }

  /** 离开当前阶段，清理失效倒计时；只有真正完成的非预览休息才计数。 */
  #leavePhase(nextPhase, reason) {
    const wasBreaking = this.phase === APP_PHASES.BREAKING;
    const wasPreview = this.isPreviewBreak;
    const savedPreviewState = this.prePreviewState;

    if (wasBreaking && reason === 'completed' && !wasPreview) this.todayCompletedBreaks += 1;

    // 试看结束/跳过时，自动还原试看前的工作进度与状态（除非用户主动点推迟或重置）
    if (wasBreaking && wasPreview && savedPreviewState && (reason === 'completed' || reason === 'skipped')) {
      this.phase = this.settings.enabled ? savedPreviewState.phase : APP_PHASES.PAUSED;
      this.activeSeconds = Math.min(savedPreviewState.activeSeconds, this.settings.workMinutes * 60);
      this.snoozeRemainingSeconds =
        this.phase === APP_PHASES.SNOOZED ? savedPreviewState.snoozeRemainingSeconds : 0;
      this.breakRemainingSeconds = 0;
      this.breakTotalSeconds = 0;
      this.idleSessionSeconds = 0;
      this.isPreviewBreak = false;
      this.prePreviewState = null;
      return this.#publish(reason);
    }

    this.phase = nextPhase;
    this.breakRemainingSeconds = 0;
    this.breakTotalSeconds = 0;
    this.idleSessionSeconds = 0;
    this.snoozeRemainingSeconds = nextPhase === APP_PHASES.SNOOZED ? this.settings.snoozeMinutes * 60 : 0;
    if (nextPhase !== APP_PHASES.SNOOZED) {
      this.isPreviewBreak = false;
      this.prePreviewState = null;
    }
    return this.#publish(wasBreaking ? reason : undefined);
  }

  /** 将足够长的离开视作自然休息，不把恢复时刻误算为工作的一秒。 */
  #naturalRest() {
    this.activeSeconds = 0;
    const nextPhase = this.phase === APP_PHASES.IDLE ? APP_PHASES.IDLE : APP_PHASES.WORKING;
    if (nextPhase === APP_PHASES.IDLE) return this.#publish();
    return this.#leavePhase(nextPhase, 'completed');
  }

  /** 每次调用代表一个采样秒，不用墙钟差值补算活跃时间。 */
  tick({ idleSeconds = 0, isSystemLocked = false } = {}) {
    const now = this.#readClock();
    const deltaMs = now - this.lastTickAt;
    this.lastTickAt = now;
    if (
      this.suspendedAt !== null ||
      this.phase === APP_PHASES.PAUSED ||
      (!this.settings.enabled && !(this.phase === APP_PHASES.BREAKING && this.isPreviewBreak))
    ) {
      return this.#publish();
    }
    const restSeconds = this.settings.breakMinutes * 60;
    if (deltaMs >= restSeconds * 1000) return this.#naturalRest();

    const reportedIdle = nonnegativeSeconds(idleSeconds);
    const locked = isSystemLocked || this.lockedAt !== null;
    const idle = locked || reportedIdle >= this.settings.idleResetMinutes * 60;
    switch (this.phase) {
      case APP_PHASES.WORKING:
      case APP_PHASES.IDLE:
        if (idle) {
          this.phase = APP_PHASES.IDLE;
          this.idleSessionSeconds = Math.max(this.idleSessionSeconds + 1, reportedIdle);
          if (this.idleSessionSeconds >= restSeconds) this.activeSeconds = 0;
        } else if (this.phase === APP_PHASES.IDLE) {
          this.phase = APP_PHASES.WORKING;
          this.idleSessionSeconds = 0;
        } else {
          this.activeSeconds += 1;
          this.todayActiveSeconds += 1;
          if (this.activeSeconds >= this.settings.workMinutes * 60) return this.#beginBreak();
        }
        break;
      case APP_PHASES.SNOOZED:
        this.idleSessionSeconds = locked ? Math.max(this.idleSessionSeconds + 1, reportedIdle) : reportedIdle;
        if (this.idleSessionSeconds >= restSeconds) return this.#naturalRest();
        if (--this.snoozeRemainingSeconds === 0) return this.#beginBreak({ isPreview: this.isPreviewBreak });
        break;
      case APP_PHASES.BREAKING:
        if (--this.breakRemainingSeconds === 0) return this.#leavePhase(APP_PHASES.WORKING, 'completed');
        break;
      default:
        assert.fail(`未知调度阶段：${this.phase}`);
    }
    return this.#publish();
  }

  /** 合并并归一化配置，立即钳制工作进度，不改写进行中的休息。 */
  updateSettings(patchSettings) {
    this.#readClock();
    this.settings = mergeSettings(this.settings, patchSettings);
    this.activeSeconds = Math.min(this.activeSeconds, this.settings.workMinutes * 60);
    if (!this.settings.enabled) return this.#leavePhase(APP_PHASES.PAUSED, 'paused');
    if (this.phase === APP_PHASES.PAUSED && patchSettings?.enabled === true) {
      this.phase = APP_PHASES.WORKING;
      this.lastTickAt = this.lastUpdatedAt;
    }
    if (this.phase === APP_PHASES.WORKING && this.activeSeconds >= this.settings.workMinutes * 60) {
      return this.#beginBreak();
    }
    return this.#publish();
  }

  /** 手动暂停，保留已有工作进度，但关闭正在展示的浮层。 */
  pause() {
    this.#readClock();
    return this.#leavePhase(APP_PHASES.PAUSED, 'paused');
  }

  /** 仅在监测已启用时解除手动暂停。 */
  resume() {
    this.#readClock();
    if (this.settings.enabled && this.phase === APP_PHASES.PAUSED) {
      this.phase = APP_PHASES.WORKING;
      this.lastTickAt = this.lastUpdatedAt;
    }
    return this.#publish();
  }

  /** 清空本轮进度和待提醒状态，不改动当天统计。 */
  resetTimer() {
    this.#readClock();
    this.activeSeconds = 0;
    const paused = !this.settings.enabled || this.phase === APP_PHASES.PAUSED;
    return this.#leavePhase(paused ? APP_PHASES.PAUSED : APP_PHASES.WORKING, 'reset');
  }

  /** 立即按指定参数开始一次休息；试看模式即使总开关关闭也可体验效果。 */
  triggerBreakNow(options = {}) {
    this.#readClock();
    if (!this.settings.enabled && options?.isPreview !== true) {
      return this.#publish();
    }
    return this.#beginBreak(options);
  }

  /** 结束当前提醒并开始推迟倒计时，其他阶段不受影响。 */
  snoozeBreak() {
    if (this.phase !== APP_PHASES.BREAKING) return this.getSnapshot();
    this.#readClock();
    return this.#leavePhase(APP_PHASES.SNOOZED, 'snoozed');
  }

  /** 跳过当前休息，不计完成次数。 */
  skipBreak() {
    if (this.phase !== APP_PHASES.BREAKING) return this.getSnapshot();
    this.#readClock();
    return this.#leavePhase(APP_PHASES.WORKING, 'skipped');
  }

  /** 立即暂停活跃累计，并记住锁屏起点以覆盖缺失的轮询。 */
  handleSystemLock() {
    const now = this.#readClock();
    this.lockedAt ??= now;
    if (this.phase === APP_PHASES.WORKING) this.phase = APP_PHASES.IDLE;
    return this.#publish();
  }

  /** 根据锁屏时长判断自然休息，再释放锁屏状态。 */
  handleSystemUnlock() {
    const now = this.#readClock();
    if (this.lockedAt === null) return this.getSnapshot();
    const lockMs = now - this.lockedAt;
    this.lockedAt = null;
    if (this.phase === APP_PHASES.IDLE || this.phase === APP_PHASES.SNOOZED) {
      if (lockMs >= this.settings.breakMinutes * 60000) {
        this.activeSeconds = 0;
        return this.#leavePhase(APP_PHASES.WORKING);
      }
      if (this.phase === APP_PHASES.IDLE) this.phase = APP_PHASES.WORKING;
      this.idleSessionSeconds = 0;
    }
    return this.#publish();
  }

  /** 记录首次挂起的时间，挂起期间忽略采样。 */
  handleSystemSuspend() {
    const now = this.#readClock();
    this.suspendedAt ??= now;
    return this.#publish();
  }

  /** 挂起时间不计工作量，但计入已开始的休息；重置采样基准以免重复结算。 */
  handleSystemResume() {
    const now = this.#readClock();
    const elapsedMs = Math.max(0, now - (this.suspendedAt ?? this.lastTickAt));
    this.suspendedAt = null;
    this.lastTickAt = now;
    if (this.phase === APP_PHASES.PAUSED) return this.#publish();
    if (elapsedMs >= this.settings.breakMinutes * 60000) return this.#naturalRest();
    if (this.phase === APP_PHASES.BREAKING) {
      this.breakRemainingSeconds = Math.max(0, this.breakRemainingSeconds - Math.floor(elapsedMs / 1000));
      if (this.breakRemainingSeconds === 0) return this.#leavePhase(APP_PHASES.WORKING, 'completed');
    }
    return this.#publish();
  }

  /** 构造契约规定的渲染快照，不暴露内部时钟、配置及可变引用。 */
  getSnapshot() {
    const targetWorkSeconds = this.settings.workMinutes * 60;
    assert(this.activeSeconds >= 0 && this.activeSeconds <= targetWorkSeconds, '工作进度越界');
    return {
      phase: this.phase, activeSeconds: this.activeSeconds, targetWorkSeconds,
      remainingWorkSeconds: targetWorkSeconds - this.activeSeconds,
      breakRemainingSeconds: this.breakRemainingSeconds, breakTotalSeconds: this.breakTotalSeconds,
      snoozeRemainingSeconds: this.snoozeRemainingSeconds, idleSeconds: this.idleSessionSeconds,
      currentPet: this.currentPet, currentAnimationStyle: this.currentAnimationStyle,
      currentReminderMode: this.currentReminderMode,
      isPreviewBreak: this.isPreviewBreak, todayActiveMinutes: Math.floor(this.todayActiveSeconds / 60),
      todayCompletedBreaks: this.todayCompletedBreaks, lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  /** 仅返回存储层需要低频持久化的日统计。 */
  getPersistableStats() {
    return { statsDate: this.statsDate, todayActiveSeconds: this.todayActiveSeconds,
      todayCompletedBreaks: this.todayCompletedBreaks };
  }
}

module.exports = { BreakSchedulerStateMachine };
