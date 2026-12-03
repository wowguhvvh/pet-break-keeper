/** @file 使用模拟时钟验证工作计时、休息调度和跨天统计。 */

'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { APP_PHASES } = require('../src/shared/ipc-contract');
const { BreakSchedulerStateMachine } = require('../src/main/scheduler-state-machine');

/** 创建独立的状态机和模拟本地时钟，并记录休息事件。 */
function createScheduler({ startAt = new Date(2026, 11, 3, 12), settings } = {}) {
  let now = startAt.getTime();
  const startedBreaks = [];
  const endedBreaks = [];
  const scheduler = new BreakSchedulerStateMachine({
    settings: { workMinutes: 1, breakMinutes: 2, idleResetMinutes: 1, snoozeMinutes: 1, ...settings },
    /** 返回当前模拟时刻。 */
    nowProvider: () => now,
    /** 固定随机值以便复现宠物选择。 */
    randomProvider: () => 0.25,
    /** 保存开始休息时的快照。 */
    onBreakStart: (snapshot) => startedBreaks.push(snapshot),
    /** 保存结束休息时的原因及快照。 */
    onBreakEnd: (event) => endedBreaks.push(event),
  });

  /** 模拟没有轮询采样的时间段。 */
  function advance(seconds) {
    now += seconds * 1_000;
  }

  /** 每秒推动时钟并输入一次活动或空闲采样。 */
  function tick(seconds, sample) {
    for (let elapsedSeconds = 0; elapsedSeconds < seconds; elapsedSeconds += 1) {
      advance(1);
      scheduler.tick(sample);
    }
    return scheduler.getSnapshot();
  }

  return { scheduler, advance, tick, startedBreaks, endedBreaks };
}

/** 验证达阈值才弹出正式休息，并只在休息完成后计数。 */
test('持续活跃达到工作阈值后开始正式休息', () => {
  const { tick, startedBreaks, endedBreaks } = createScheduler();
  const working = tick(59);
  assert.equal(working.phase, APP_PHASES.WORKING);
  assert.equal(working.remainingWorkSeconds, 1);
  assert.equal(startedBreaks.length, 0);

  const breaking = tick(1);
  assert.equal(breaking.phase, APP_PHASES.BREAKING);
  assert.equal(breaking.breakRemainingSeconds, 120);
  assert.equal(breaking.todayActiveMinutes, 1);
  assert.equal(breaking.todayCompletedBreaks, 0);
  assert.deepEqual(startedBreaks, [breaking]);

  const completed = tick(120);
  assert.equal(completed.phase, APP_PHASES.WORKING);
  assert.equal(completed.todayCompletedBreaks, 1);
  assert.deepEqual(endedBreaks, [{ reason: 'completed', snapshot: completed }]);
});

/** 验证短时空闲暂停累计，恢复活动后续接原进度。 */
test('短时空闲暂停工作计时', () => {
  const { scheduler, tick } = createScheduler();
  tick(20);
  const idle = tick(5, { idleSeconds: 60 });
  assert.equal(idle.phase, APP_PHASES.IDLE);
  assert.equal(idle.activeSeconds, 20);
  assert.equal(scheduler.getPersistableStats().todayActiveSeconds, 20);
  assert.equal(tick(1).phase, APP_PHASES.WORKING);
  assert.equal(tick(1).activeSeconds, 21);
});

/** 验证空闲到达休息时长后，只有本轮工作进度归零。 */
test('空闲达到休息时长后清零本轮进度', () => {
  const { scheduler, tick } = createScheduler();
  tick(25);
  assert.equal(tick(1, { idleSeconds: 119 }).activeSeconds, 25);
  const rested = tick(1, { idleSeconds: 121 });
  assert.equal(rested.phase, APP_PHASES.IDLE);
  assert.equal(rested.activeSeconds, 0);
  assert.equal(rested.todayCompletedBreaks, 0);
  assert.equal(scheduler.getPersistableStats().todayActiveSeconds, 25);
});

/** 验证锁屏事件独立于采样值，长时间锁屏也能自然清零。 */
test('锁屏暂停累计，解锁按真实锁屏时长结算', () => {
  const { scheduler, advance, tick } = createScheduler();
  tick(20);
  assert.equal(scheduler.handleSystemLock().phase, APP_PHASES.IDLE);
  assert.equal(tick(10, { idleSeconds: 0 }).activeSeconds, 20);
  assert.equal(scheduler.handleSystemUnlock().phase, APP_PHASES.WORKING);
  assert.equal(tick(1).activeSeconds, 21);

  scheduler.handleSystemLock();
  advance(120);
  const unlocked = scheduler.handleSystemUnlock();
  assert.equal(unlocked.phase, APP_PHASES.WORKING);
  assert.equal(unlocked.activeSeconds, 0);
  assert.equal(scheduler.getPersistableStats().todayActiveSeconds, 21);
});

/** 验证挂起期间冻结采样，并在恢复时只结算一次经过的休息时间。 */
test('休眠和唤醒不会重复结算或产生工作计时漂移', () => {
  const { scheduler, advance, tick } = createScheduler();
  tick(20);
  scheduler.handleSystemSuspend();
  assert.equal(tick(5).activeSeconds, 20);
  advance(30);
  assert.equal(scheduler.handleSystemResume().activeSeconds, 20);
  assert.equal(tick(1).activeSeconds, 21);

  scheduler.triggerBreakNow();
  scheduler.handleSystemSuspend();
  advance(30);
  assert.equal(scheduler.handleSystemResume().breakRemainingSeconds, 90);
  assert.equal(tick(1).breakRemainingSeconds, 89);
  assert.equal(scheduler.getPersistableStats().todayActiveSeconds, 21);
});

/** 验证推迟期间关闭休息，倒计时结束后再次提醒。 */
test('推迟倒计时结束后重新提醒', () => {
  const { scheduler, tick, startedBreaks, endedBreaks } = createScheduler();
  scheduler.triggerBreakNow();
  const snoozed = scheduler.snoozeBreak();
  assert.equal(snoozed.phase, APP_PHASES.SNOOZED);
  assert.equal(snoozed.snoozeRemainingSeconds, 60);
  assert.deepEqual(endedBreaks, [{ reason: 'snoozed', snapshot: snoozed }]);
  assert.equal(tick(59).snoozeRemainingSeconds, 1);
  const nextBreak = tick(1);
  assert.equal(nextBreak.phase, APP_PHASES.BREAKING);
  assert.equal(nextBreak.breakRemainingSeconds, 120);
  assert.equal(startedBreaks.length, 2);
});

/** 验证跳过正式休息后开启新一轮工作，且完成次数保持原值。 */
test('跳过正式休息后重置本轮计时', () => {
  const { scheduler, tick, endedBreaks } = createScheduler();
  tick(60);
  const skipped = scheduler.skipBreak();
  assert.equal(skipped.phase, APP_PHASES.WORKING);
  assert.equal(skipped.activeSeconds, 0);
  assert.equal(skipped.remainingWorkSeconds, 60);
  assert.equal(skipped.breakRemainingSeconds, 0);
  assert.equal(skipped.todayCompletedBreaks, 0);
  assert.deepEqual(endedBreaks, [{ reason: 'skipped', snapshot: skipped }]);
  assert.equal(tick(1).activeSeconds, 1);
});

/** 验证试看自然结束和手动退出都能恢复原工作进度。 */
test('试看保留工作进度且不计入正式休息次数', () => {
  const { scheduler, tick } = createScheduler();
  tick(25);
  const preview = scheduler.triggerBreakNow({ isPreview: true, previewSeconds: 3, mode: 'fullscreen', pet: 'dog' });
  assert.equal(preview.phase, APP_PHASES.BREAKING);
  assert.equal(preview.isPreviewBreak, true);
  assert.equal(preview.currentReminderMode, 'fullscreen');
  assert.equal(preview.currentPet, 'dog');
  assert.equal(preview.breakRemainingSeconds, 3);
  const completed = tick(3);
  assert.equal(completed.phase, APP_PHASES.WORKING);
  assert.equal(completed.isPreviewBreak, false);
  assert.equal(completed.activeSeconds, 25);
  assert.equal(completed.todayCompletedBreaks, 0);

  scheduler.triggerBreakNow({ isPreview: true });
  const skipped = scheduler.skipBreak();
  assert.equal(skipped.activeSeconds, 25);
  assert.equal(skipped.todayCompletedBreaks, 0);
  assert.equal(tick(1).activeSeconds, 26);
});

/** 验证本地午夜清空今日活跃时间和正式休息次数。 */
test('跨过本地午夜后今日统计归零', () => {
  const { scheduler, advance, tick } = createScheduler({ startAt: new Date(2026, 11, 3, 23, 55) });
  tick(180);
  scheduler.pause();
  assert.deepEqual(scheduler.getPersistableStats(), {
    statsDate: '2026-12-03',
    todayActiveSeconds: 60,
    todayCompletedBreaks: 1,
  });

  advance(120);
  assert.equal(tick(1).todayActiveMinutes, 0);
  assert.deepEqual(scheduler.getPersistableStats(), {
    statsDate: '2026-12-04',
    todayActiveSeconds: 0,
    todayCompletedBreaks: 0,
  });
});

/** 验证 6 只写实动物与出场轨迹默认自动随机抽取，且支持试看指定覆盖。 */
test('默认自动随机轮换写实动物与出场轨迹，并支持试看覆盖', () => {
  const { scheduler } = createScheduler();
  // randomProvider 固定返回 0.25 -> 6 动物索引 1(dog)，4 出场轨迹索引 1(peek)
  const autoBreak = scheduler.triggerBreakNow();
  assert.equal(autoBreak.currentPet, 'dog');
  assert.equal(autoBreak.currentAnimationStyle, 'peek');
  scheduler.skipBreak();

  const manualPreview = scheduler.triggerBreakNow({
    isPreview: true,
    pet: 'wagDog',
    mode: 'fullscreen',
  });
  assert.equal(manualPreview.currentPet, 'wagDog');
  assert.equal(manualPreview.currentReminderMode, 'fullscreen');
});
