/**
 * @file src/shared/ipc-contract.js
 * @description 前后端共享的通信契约（IPC 通道名、状态枚举、动物角色、出场动画风格与默认配置）。
 * 本文件是后端主进程与前端界面共同遵守的唯一接口约定。
 */

'use strict';

/**
 * 调度状态机的五种运行阶段
 * - working: 正在累计电脑活跃时间
 * - idle: 用户暂时离开电脑（键鼠空闲或锁屏），暂停计时
 * - paused: 用户手动暂停了休息监测（勿扰）
 * - breaking: 正在展示萌宠休息提醒与倒计时
 * - snoozed: 用户点击了“再忙一会”，等待推迟倒计时结束再弹出
 */
const APP_PHASES = Object.freeze({
  WORKING: 'working',
  IDLE: 'idle',
  PAUSED: 'paused',
  BREAKING: 'breaking',
  SNOOZED: 'snoozed',
});

/**
 * 提醒弹窗展示模式
 * - gentle: 温柔陪伴模式（屏幕右下透明跑道，空白区域鼠标穿透，不锁死操作）
 * - fullscreen: 全屏专注模式（全屏柔和遮罩 + 巨型宠物从屏幕边走到中央陪伴休息）
 */
const REMINDER_MODES = Object.freeze({
  GENTLE: 'gentle',
  FULLSCREEN: 'fullscreen',
});

/**
 * 内置写实萌宠角色清单（每次提醒随机轮换出场）
 * - cat: 大橘猫（棚拍多姿态）
 * - dog: 幼年小金毛（棚拍多姿态）
 * - blackCat: 走路小黑猫（1080p 发丝级实拍透明动态）
 * - corgi: 探头小柯基（1080p 局部实拍透明动态）
 * - shiba: 散步小柴犬（2.8K 局部实拍透明动态）
 * - wagDog: 摇尾小狗（近景实拍透明动态）
 */
const PET_CHOICES = Object.freeze({
  CAT: 'cat',
  DOG: 'dog',
  BLACK_CAT: 'blackCat',
  CORGI: 'corgi',
  SHIBA: 'shiba',
  WAG_DOG: 'wagDog',
});

/** 具体可随机展示的写实宠物列表 */
const CONCRETE_PETS = Object.freeze([
  PET_CHOICES.CAT,
  PET_CHOICES.DOG,
  PET_CHOICES.BLACK_CAT,
  PET_CHOICES.CORGI,
  PET_CHOICES.SHIBA,
  PET_CHOICES.WAG_DOG,
]);

/**
 * 内部随机出场轨迹清单（不暴露繁琐手动配置，由状态机自动随机搭配）
 */
const CONCRETE_ANIMATION_STYLES = Object.freeze([
  'walk',
  'peek',
  'bounce',
  'cozy',
]);

/**
 * 宠物外观引擎（极简双选）
 * - realistic: 内置高清写实萌宠（每次提醒随机轮换出场）
 * - custom: 用户自定义两段式本地素材（出场动画 + 可选趴睡循环动画）
 */
const PET_STYLES = Object.freeze({
  REALISTIC: 'realistic',
  CUSTOM: 'custom',
});

/**
 * 控制面板配色主题
 */
const UI_THEMES = Object.freeze({
  LIGHT: 'light',
  DARK: 'dark',
});

/**
 * 支持用户导入的自定义本地媒体后缀
 */
const SUPPORTED_CUSTOM_IMAGE_EXTENSIONS = Object.freeze([
  '.gif',
  '.png',
  '.webp',
  '.jpg',
  '.jpeg',
  '.svg',
]);

const SUPPORTED_CUSTOM_VIDEO_EXTENSIONS = Object.freeze([
  '.webm',
  '.mp4',
]);

/**
 * 配置项的合法边界范围（用于表单校验与后端钳制）
 */
const SETTING_LIMITS = Object.freeze({
  workMinutes: Object.freeze({ min: 1, max: 240 }),
  breakMinutes: Object.freeze({ min: 1, max: 60 }),
  idleResetMinutes: Object.freeze({ min: 1, max: 30 }),
  snoozeMinutes: Object.freeze({ min: 1, max: 30 }),
});

/**
 * 应用默认配置（面向日常办公/学习的舒适初始值）
 */
const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  workMinutes: 45,
  breakMinutes: 5,
  idleResetMinutes: 3,
  snoozeMinutes: 5,
  reminderMode: REMINDER_MODES.GENTLE,
  petStyle: PET_STYLES.REALISTIC,
  customMediaPath: '',
  customMediaType: '',
  customSleepMediaPath: '',
  customSleepMediaType: '',
  theme: UI_THEMES.LIGHT,
  autoLaunch: false,
  enableInteraction: true,
});

/**
 * 主进程与渲染进程之间的 IPC 通道常量
 */
const IPC_CHANNELS = Object.freeze({
  GET_SNAPSHOT: 'app:get-snapshot',
  UPDATE_SETTINGS: 'app:update-settings',
  PAUSE_MONITOR: 'app:pause-monitor',
  RESUME_MONITOR: 'app:resume-monitor',
  RESET_TIMER: 'app:reset-timer',
  TRIGGER_BREAK_NOW: 'app:trigger-break-now',
  SNOOZE_BREAK: 'app:snooze-break',
  SKIP_BREAK: 'app:skip-break',
  SELECT_CUSTOM_MEDIA: 'app:select-custom-media',
  CLEAR_CUSTOM_MEDIA: 'app:clear-custom-media',
  SELECT_CUSTOM_SLEEP_MEDIA: 'app:select-custom-sleep-media',
  CLEAR_CUSTOM_SLEEP_MEDIA: 'app:clear-custom-sleep-media',
  SET_OVERLAY_CLICK_THROUGH: 'overlay:set-click-through',
  MINIMIZE_TO_TRAY: 'app:minimize-to-tray',
  GET_RESOURCE_STATS: 'app:get-resource-stats',
  STATE_UPDATED: 'app:state-updated',
});

module.exports = {
  APP_PHASES,
  REMINDER_MODES,
  PET_CHOICES,
  CONCRETE_PETS,
  CONCRETE_ANIMATION_STYLES,
  PET_STYLES,
  UI_THEMES,
  SUPPORTED_CUSTOM_IMAGE_EXTENSIONS,
  SUPPORTED_CUSTOM_VIDEO_EXTENSIONS,
  SETTING_LIMITS,
  DEFAULT_SETTINGS,
  IPC_CHANNELS,
};
