/**
 * @file src/shared/settings-validator.js
 * @description 应用配置归一化与安全校验模块。
 * 确保所有外部输入或磁盘配置（含多动物、多风格出场动画及两段式自定义素材）均严格落在安全边界内。
 */

'use strict';

const assert = require('node:assert');
const path = require('node:path');
const {
  REMINDER_MODES,
  PET_STYLES,
  UI_THEMES,
  SUPPORTED_CUSTOM_IMAGE_EXTENSIONS,
  SUPPORTED_CUSTOM_VIDEO_EXTENSIONS,
  SETTING_LIMITS,
  DEFAULT_SETTINGS,
} = require('./ipc-contract');

const VALID_REMINDER_MODES = new Set(Object.values(REMINDER_MODES));
const VALID_PET_STYLES = new Set(Object.values(PET_STYLES));
const VALID_THEMES = new Set(Object.values(UI_THEMES));

/**
 * 将输入值解析为整数并限制在 [minValue, maxValue] 闭区间内。
 *
 * @param {unknown} rawValue - 原始输入值
 * @param {number} minValue - 允许最小值
 * @param {number} maxValue - 允许最大值
 * @param {number} fallbackValue - 解析失败时的默认回退值
 * @returns {number} 合法范围内的整数
 */
function clampInteger(rawValue, minValue, maxValue, fallbackValue) {
  assert(
    Number.isInteger(minValue) && Number.isInteger(maxValue) && minValue <= maxValue,
    'clampInteger 需要有效的整数上下界'
  );

  const parsedNumber = Number.parseInt(String(rawValue), 10);
  if (Number.isNaN(parsedNumber)) {
    return fallbackValue;
  }

  return Math.min(Math.max(parsedNumber, minValue), maxValue);
}

/**
 * 校验枚举字段是否合法，不合法则回退到默认值。
 *
 * @param {unknown} rawValue - 原始字符串
 * @param {Set<string>} validSet - 允许值集合
 * @param {string} fallbackValue - 默认值
 * @returns {string} 合法枚举值
 */
function normalizeEnum(rawValue, validSet, fallbackValue) {
  if (typeof rawValue === 'string' && validSet.has(rawValue)) {
    return rawValue;
  }
  return fallbackValue;
}

/**
 * 根据本地文件路径后缀判断自定义素材类型（image / video / ''）。
 *
 * @param {unknown} filePath - 本地文件路径
 * @returns {'image'|'video'|''} 素材类型；不支持的后缀返回空字符串
 */
function detectCustomMediaType(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return '';
  }

  const extension = path.extname(filePath.trim()).toLowerCase();
  if (SUPPORTED_CUSTOM_IMAGE_EXTENSIONS.includes(extension)) {
    return 'image';
  }
  if (SUPPORTED_CUSTOM_VIDEO_EXTENSIONS.includes(extension)) {
    return 'video';
  }
  return '';
}

/**
 * 对任意配置对象执行规范化、默认值补齐与边界钳制。
 *
 * @param {Record<string, unknown>|null|undefined} rawSettings - 待校验的配置对象
 * @returns {typeof DEFAULT_SETTINGS} 规范化后的安全配置对象
 */
function normalizeSettings(rawSettings) {
  const safeInput =
    rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)
      ? rawSettings
      : {};

  const customMediaPath =
    typeof safeInput.customMediaPath === 'string' ? safeInput.customMediaPath.trim() : '';
  const detectedMediaType = detectCustomMediaType(customMediaPath);
  const safeMediaPath = detectedMediaType ? customMediaPath : '';

  const customSleepMediaPath =
    typeof safeInput.customSleepMediaPath === 'string'
      ? safeInput.customSleepMediaPath.trim()
      : '';
  const detectedSleepMediaType = detectCustomMediaType(customSleepMediaPath);
  const safeSleepMediaPath = detectedSleepMediaType ? customSleepMediaPath : '';

  let petStyle = normalizeEnum(
    safeInput.petStyle,
    VALID_PET_STYLES,
    DEFAULT_SETTINGS.petStyle
  );

  // 边界保护：如果用户处于自定义素材模式但没有有效出场素材路径，自动回退到写实萌宠
  if (petStyle === PET_STYLES.CUSTOM && !safeMediaPath) {
    petStyle = DEFAULT_SETTINGS.petStyle;
  }

  return {
    enabled:
      typeof safeInput.enabled === 'boolean'
        ? safeInput.enabled
        : DEFAULT_SETTINGS.enabled,
    workMinutes: clampInteger(
      safeInput.workMinutes,
      SETTING_LIMITS.workMinutes.min,
      SETTING_LIMITS.workMinutes.max,
      DEFAULT_SETTINGS.workMinutes
    ),
    breakMinutes: clampInteger(
      safeInput.breakMinutes,
      SETTING_LIMITS.breakMinutes.min,
      SETTING_LIMITS.breakMinutes.max,
      DEFAULT_SETTINGS.breakMinutes
    ),
    idleResetMinutes: clampInteger(
      safeInput.idleResetMinutes,
      SETTING_LIMITS.idleResetMinutes.min,
      SETTING_LIMITS.idleResetMinutes.max,
      DEFAULT_SETTINGS.idleResetMinutes
    ),
    snoozeMinutes: clampInteger(
      safeInput.snoozeMinutes,
      SETTING_LIMITS.snoozeMinutes.min,
      SETTING_LIMITS.snoozeMinutes.max,
      DEFAULT_SETTINGS.snoozeMinutes
    ),
    reminderMode: normalizeEnum(
      safeInput.reminderMode,
      VALID_REMINDER_MODES,
      DEFAULT_SETTINGS.reminderMode
    ),
    petStyle,
    customMediaPath: safeMediaPath,
    customMediaType: detectedMediaType,
    customSleepMediaPath: safeSleepMediaPath,
    customSleepMediaType: detectedSleepMediaType,
    theme: normalizeEnum(safeInput.theme, VALID_THEMES, DEFAULT_SETTINGS.theme),
    autoLaunch:
      typeof safeInput.autoLaunch === 'boolean'
        ? safeInput.autoLaunch
        : DEFAULT_SETTINGS.autoLaunch,
    enableInteraction:
      typeof safeInput.enableInteraction === 'boolean'
        ? safeInput.enableInteraction
        : DEFAULT_SETTINGS.enableInteraction,
  };
}

/**
 * 合并现有配置与增量更新配置，并输出规范化结果。
 *
 * @param {Record<string, unknown>} currentSettings - 当前配置
 * @param {Record<string, unknown>} patchSettings - 需要更新的字段
 * @returns {typeof DEFAULT_SETTINGS} 合并并校验后的新配置
 */
function mergeSettings(currentSettings, patchSettings) {
  const baseNormalized = normalizeSettings(currentSettings);
  const safePatch =
    patchSettings && typeof patchSettings === 'object' && !Array.isArray(patchSettings)
      ? patchSettings
      : {};

  return normalizeSettings({
    ...baseNormalized,
    ...safePatch,
  });
}

module.exports = {
  clampInteger,
  detectCustomMediaType,
  normalizeSettings,
  mergeSettings,
};
