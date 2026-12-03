/** @file 验证设置默认值、输入边界和自定义媒体识别规则。 */

'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DEFAULT_SETTINGS, SETTING_LIMITS } = require('../src/shared/ipc-contract');
const { detectCustomMediaType, mergeSettings, normalizeSettings } = require('../src/shared/settings-validator');

/** 验证缺失字段和无效配置容器均使用默认设置。 */
test('缺失配置使用完整默认值', () => {
  for (const input of [undefined, null, [], 'invalid', {}]) {
    const settings = normalizeSettings(input);
    assert.deepEqual(settings, DEFAULT_SETTINGS);
    assert.notStrictEqual(settings, DEFAULT_SETTINGS);
  }
});

/** 验证四项分钟设置分别钳制到上下界，并解析表单中的数字字符串。 */
test('分钟设置钳制上下界并解析数字字符串', () => {
  for (const [settingName, { min, max }] of Object.entries(SETTING_LIMITS)) {
    assert.equal(normalizeSettings({ [settingName]: min - 1 })[settingName], min, settingName);
    assert.equal(normalizeSettings({ [settingName]: max + 1 })[settingName], max, settingName);
    assert.equal(normalizeSettings({ [settingName]: String(min + 1) })[settingName], min + 1, settingName);
  }
});

/** 验证非法字段（含已移除的骨骼矢量 vector）均安全回退，合法配置保留。 */
test('不合法的数值、枚举、布尔值和媒体路径回退到默认值', () => {
  assert.deepEqual(normalizeSettings({
    enabled: 'false',
    workMinutes: 'invalid',
    breakMinutes: null,
    idleResetMinutes: NaN,
    snoozeMinutes: Infinity,
    reminderMode: 'other',
    petChoice: 'blackCat',
    animationStyle: 'walk',
    petStyle: 'vector',
    theme: 'other',
    autoLaunch: 1,
    enableInteraction: 'off',
    customMediaPath: 'pet.exe',
    customMediaType: 'image',
  }), DEFAULT_SETTINGS);

  assert.deepEqual(mergeSettings({ theme: 'dark', enabled: false }, { workMinutes: 15 }), {
    ...DEFAULT_SETTINGS,
    theme: 'dark',
    enabled: false,
    workMinutes: 15,
  });
});

/** 验证所有支持的媒体扩展名、大小写转换和非法后缀。 */
test('根据文件后缀识别图片和视频', () => {
  for (const extension of ['gif', 'png', 'webp', 'jpg', 'jpeg', 'svg']) {
    assert.equal(detectCustomMediaType(`pet.${extension}`), 'image');
  }
  for (const filePath of ['pet.webm', '  C:\\素材\\宠物.MP4  ']) {
    assert.equal(detectCustomMediaType(filePath), 'video');
  }
  for (const filePath of ['', '   ', 'pet', 'pet.gif.exe', null]) {
    assert.equal(detectCustomMediaType(filePath), '');
  }
  assert.deepEqual(normalizeSettings({
    petStyle: 'custom',
    customMediaPath: '  pet.WEBM  ',
    customMediaType: 'image',
  }), {
    ...DEFAULT_SETTINGS,
    petStyle: 'custom',
    customMediaPath: 'pet.WEBM',
    customMediaType: 'video',
  });
});

/** 验证缺失、空白与无效素材路径都会恢复默认写实样式。 */
test('自定义模式缺少有效路径时回退到写实宠物', () => {
  for (const customMediaPath of [undefined, '', ' ', 'pet.txt']) {
    assert.deepEqual(normalizeSettings({ petStyle: 'custom', customMediaPath }), DEFAULT_SETTINGS);
  }
});

/** 验证两段式自定义素材（出场 + 第二段趴睡）校验与规范化。 */
test('支持两段式自定义素材与后缀识别校验', () => {
  const normalized = normalizeSettings({
    petStyle: 'custom',
    customMediaPath: 'entry.webm',
    customSleepMediaPath: '  sleep.GIF  ',
    customSleepMediaType: 'video',
  });
  assert.equal(normalized.petStyle, 'custom');
  assert.equal(normalized.customMediaType, 'video');
  assert.equal(normalized.customSleepMediaPath, 'sleep.GIF');
  assert.equal(normalized.customSleepMediaType, 'image');
});
