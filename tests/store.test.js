/** @file 验证 AppStore 首次缺失、JSON 损坏备份、原子写入与只读保护逻辑。 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DEFAULT_SETTINGS } = require('../src/shared/ipc-contract');
const { AppStore } = require('../src/main/store');

/** 创建独立临时测试目录。 */
function makeTempFile(name = 'data.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-store-test-'));
  return { dir, filePath: path.join(dir, name) };
}

test('首次缺失文件返回完整默认配置且允许正常写入', () => {
  const { filePath } = makeTempFile();
  const store = new AppStore({ dataFilePath: filePath });
  const loaded = store.load();
  assert.deepEqual(loaded.settings, DEFAULT_SETTINGS);
  assert.equal(loaded.stats, null);
  assert.equal(store.statsWriteBlocked, false);
  assert.equal(store.saveSettings({ ...DEFAULT_SETTINGS, workMinutes: 25 }), true);
  assert.equal(store.load().settings.workMinutes, 25);
});

test('截断损坏的 JSON 会保留 .corrupt 备份并恢复安全默认值', () => {
  const { filePath } = makeTempFile();
  fs.writeFileSync(filePath, '{"settings":{"workMinutes":30', 'utf8');
  const store = new AppStore({ dataFilePath: filePath, logger: { warn() {}, error() {} } });
  const loaded = store.load();
  assert.deepEqual(loaded.settings, DEFAULT_SETTINGS);
  assert.equal(fs.existsSync(`${filePath}.corrupt`), true);
  assert.equal(fs.readFileSync(`${filePath}.corrupt`, 'utf8'), '{"settings":{"workMinutes":30');
});

test('当启动标记只读保护时，自动统计落盘不会用默认值覆盖原磁盘文件', () => {
  const { filePath } = makeTempFile();
  const originalContent = JSON.stringify({
    settings: { ...DEFAULT_SETTINGS, workMinutes: 99 },
    stats: { statsDate: '2026-12-03', todayActiveSeconds: 500, todayCompletedBreaks: 2 },
  });
  fs.writeFileSync(filePath, originalContent, 'utf8');

  const store = new AppStore({ dataFilePath: filePath });
  store.statsWriteBlocked = true;
  assert.equal(store.flushStatsNow({ statsDate: '2026-12-03', todayActiveSeconds: 1, todayCompletedBreaks: 0 }), false);
  assert.equal(fs.readFileSync(filePath, 'utf8'), originalContent);
});
