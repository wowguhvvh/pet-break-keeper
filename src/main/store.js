/** @file 原子保存用户配置，并防抖合并日统计写入。 */
'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeSettings } = require('../shared/settings-validator');

const STATS_SAVE_DELAY_MS = 30_000;

/** 在主进程保存配置和统计，退出时可同步刷新。 */
class AppStore {
  /** 保存数据文件路径，并准备内存默认值。 */
  constructor({ dataFilePath, logger }) {
    assert(typeof dataFilePath === 'string' && dataFilePath.length > 0, '缺少数据文件路径');
    this.dataFilePath = path.resolve(dataFilePath);
    this.logger = logger;
    this.data = { settings: normalizeSettings({}), stats: null };
    this.pendingStats = undefined;
    this.statsTimer = null;
  }

  /** 读取磁盘配置和统计；文件缺失或无效时使用默认值。 */
  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.dataFilePath, 'utf8'));
      assert(parsed && typeof parsed === 'object' && !Array.isArray(parsed), '无效的数据文件');
      this.data = {
        settings: normalizeSettings(parsed.settings),
        stats: parsed.stats && typeof parsed.stats === 'object' && !Array.isArray(parsed.stats)
          ? parsed.stats : null,
      };
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger?.warn?.('读取应用数据失败，使用默认值', error);
      this.data = { settings: normalizeSettings({}), stats: null };
    }
    return structuredClone(this.data);
  }

  /** 更新内存配置并立即落盘；不提前提交待保存的统计。 */
  saveSettings(settings) {
    assert(settings && typeof settings === 'object' && !Array.isArray(settings), '无效的应用配置');
    this.data.settings = normalizeSettings(settings);
    return this.#writeData(this.data);
  }

  /** 合并统计更新，最后一次更新后等待 30 秒再写盘。 */
  scheduleStatsSave(stats) {
    this.#setPendingStats(stats);
    if (this.statsTimer !== null) {
      this.statsTimer.refresh();
      return;
    }
    this.statsTimer = setTimeout(() => this.flushStatsNow(), STATS_SAVE_DELAY_MS);
    this.statsTimer.unref();
  }

  /** 取消防抖并立即写入指定统计，未传参时写入待保存的统计。 */
  flushStatsNow(stats) {
    if (stats !== undefined) this.#setPendingStats(stats);
    clearTimeout(this.statsTimer);
    this.statsTimer = null;
    if (this.pendingStats === undefined) return true;

    const nextData = { ...this.data, stats: this.pendingStats };
    if (!this.#writeData(nextData)) return false;
    this.data = nextData;
    this.pendingStats = undefined;
    return true;
  }

  /** 固定统计快照，避免调用方后续改写待保存的数据。 */
  #setPendingStats(stats) {
    assert(stats === null || (stats && typeof stats === 'object' && !Array.isArray(stats)), '无效的日统计');
    this.pendingStats = structuredClone(stats);
  }

  /** 在同目录写临时文件后原子替换目标，失败时保留原文件。 */
  #writeData(data) {
    const tempPath = `${this.dataFilePath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.dataFilePath), { recursive: true });
      fs.writeFileSync(tempPath, JSON.stringify(data), 'utf8');
      fs.renameSync(tempPath, this.dataFilePath);
      return true;
    } catch (error) {
      this.logger?.error?.('保存应用数据失败', error);
      try {
        fs.unlinkSync(tempPath);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') this.logger?.warn?.('清理应用数据临时文件失败', cleanupError);
      }
      return false;
    }
  }
}

module.exports = { AppStore };
