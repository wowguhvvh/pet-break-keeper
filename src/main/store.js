/** @file 原子保存用户配置，具备文件独占重试、损坏备份保护与防抖合并日统计写入能力。 */
'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeSettings } = require('../shared/settings-validator');

const STATS_SAVE_DELAY_MS = 30_000;
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const MAX_FS_RETRIES = 3;

/** 极短同步等待（仅用于应对 Windows 杀软/索引器毫秒级短暂文件锁）。 */
function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

/** 在主进程保存配置和统计，退出时可同步刷新；防止读取锁定误覆盖原数据。 */
class AppStore {
  /** 保存数据文件路径，并准备内存默认值。 */
  constructor({ dataFilePath, logger }) {
    assert(typeof dataFilePath === 'string' && dataFilePath.length > 0, '缺少数据文件路径');
    this.dataFilePath = path.resolve(dataFilePath);
    this.logger = logger;
    this.data = { settings: normalizeSettings({}), stats: null };
    this.pendingStats = undefined;
    this.statsTimer = null;
    // 若启动读取遇到外部持续独占，禁止自动统计写盘覆盖用户原有配置文件
    this.statsWriteBlocked = false;
  }

  /** 读取磁盘配置和统计；区分首次缺失、临时独占与文件损坏。 */
  load() {
    this.statsWriteBlocked = false;
    for (let attempt = 0; attempt <= MAX_FS_RETRIES; attempt += 1) {
      try {
        const rawText = fs.readFileSync(this.dataFilePath, 'utf8');
        const parsed = JSON.parse(rawText);
        assert(parsed && typeof parsed === 'object' && !Array.isArray(parsed), '无效的数据文件');
        this.data = {
          settings: normalizeSettings(parsed.settings),
          stats: parsed.stats && typeof parsed.stats === 'object' && !Array.isArray(parsed.stats)
            ? parsed.stats : null,
        };
        return structuredClone(this.data);
      } catch (error) {
        if (error.code === 'ENOENT') {
          this.data = { settings: normalizeSettings({}), stats: null };
          return structuredClone(this.data);
        }
        if (RETRYABLE_FS_CODES.has(error.code) && attempt < MAX_FS_RETRIES) {
          sleepSync(40 * (attempt + 1));
          continue;
        }
        if (RETRYABLE_FS_CODES.has(error.code)) {
          this.logger?.warn?.('数据文件被外部进程持续占用，本次启用只读回退以防覆盖原配置', error);
          this.statsWriteBlocked = true;
          this.data = { settings: normalizeSettings({}), stats: null };
          return structuredClone(this.data);
        }
        // JSON 损坏：先保留受损副本供排查，再恢复安全默认值
        this.#backupCorruptFile();
        this.logger?.warn?.('读取应用数据损坏，已保留备份并恢复默认值', error);
        this.data = { settings: normalizeSettings({}), stats: null };
        return structuredClone(this.data);
      }
    }
    return structuredClone(this.data);
  }

  /** 更新内存配置并立即落盘（用户主动保存设置解除只读统计限制）。 */
  saveSettings(settings) {
    assert(settings && typeof settings === 'object' && !Array.isArray(settings), '无效的应用配置');
    const nextData = { ...this.data, settings: normalizeSettings(settings) };
    if (!this.#writeData(nextData)) return false;
    this.data = nextData;
    this.statsWriteBlocked = false;
    return true;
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
    if (this.statsWriteBlocked) return false;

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

  /** 尝试备份损坏的配置文件，失败不阻断应用启动。 */
  #backupCorruptFile() {
    try {
      const backupPath = `${this.dataFilePath}.corrupt`;
      fs.copyFileSync(this.dataFilePath, backupPath);
    } catch (_error) {
      // 备份失败静默忽略，保障正常启动
    }
  }

  /** 在同目录写临时文件后原子替换目标，支持 Windows 短暂文件锁重试。 */
  #writeData(data) {
    const tempPath = `${this.dataFilePath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.dataFilePath), { recursive: true });
      fs.writeFileSync(tempPath, JSON.stringify(data), 'utf8');
      for (let attempt = 0; attempt <= MAX_FS_RETRIES; attempt += 1) {
        try {
          fs.renameSync(tempPath, this.dataFilePath);
          return true;
        } catch (renameErr) {
          if (RETRYABLE_FS_CODES.has(renameErr.code) && attempt < MAX_FS_RETRIES) {
            sleepSync(40 * (attempt + 1));
            continue;
          }
          throw renameErr;
        }
      }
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
