/**
 * @file src/renderer/dashboard/dashboard.js
 * @description 极简主控制面板交互脚本。
 * 默认随机轮换 6 只高清写实萌宠，支持切换自定义两段式透明素材导入、
 * 实时预览摸头切换与低内存状态监测。
 */

(function initDashboard() {
  'use strict';

  /** 圆环周长（2 * PI * 52） */
  const RING_CIRCUMFERENCE = 2 * Math.PI * 52;

  /** 可轮换预览的 6 只内置写实萌宠顺序 */
  const PREVIEW_PET_CYCLE = ['wagDog', 'blackCat', 'corgi', 'shiba', 'dog', 'cat'];

  /** 本地界面状态缓存 */
  const uiState = {
    settings: null,
    state: null,
    platform: 'win32',
    customMediaUrl: '',
    customSleepMediaUrl: '',
    previewCycleIndex: Math.floor(Math.random() * PREVIEW_PET_CYCLE.length),
    saveTimerId: null,
    moodResetTimerId: null,
  };

  /** 集中缓存高频访问的 DOM 元素 */
  const dom = {
    htmlRoot: document.documentElement,
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    themeIcon: document.getElementById('themeIcon'),
    trayHideBtn: document.getElementById('trayHideBtn'),

    progressRingFill: document.getElementById('progressRingFill'),
    phaseBadge: document.getElementById('phaseBadge'),
    countdownText: document.getElementById('countdownText'),
    countdownHint: document.getElementById('countdownHint'),
    todayActiveText: document.getElementById('todayActiveText'),
    todayBreaksText: document.getElementById('todayBreaksText'),

    previewBreakBtn: document.getElementById('previewBreakBtn'),
    pauseResumeBtn: document.getElementById('pauseResumeBtn'),
    resetTimerBtn: document.getElementById('resetTimerBtn'),

    petStyleButtons: Array.from(document.querySelectorAll('[data-pet-style]')),

    customMediaPanel: document.getElementById('customMediaPanel'),
    customMediaTip: document.getElementById('customMediaTip'),
    selectMediaBtn: document.getElementById('selectMediaBtn'),
    clearMediaBtn: document.getElementById('clearMediaBtn'),
    customMediaName: document.getElementById('customMediaName'),
    selectSleepMediaBtn: document.getElementById('selectSleepMediaBtn'),
    clearSleepMediaBtn: document.getElementById('clearSleepMediaBtn'),
    customSleepMediaName: document.getElementById('customSleepMediaName'),

    petPreviewStage: document.getElementById('petPreviewStage'),
    petPreviewMount: document.getElementById('petPreviewMount'),
    petPreviewMood: document.getElementById('petPreviewMood'),

    tryGentleBtn: document.getElementById('tryGentleBtn'),
    tryFullscreenBtn: document.getElementById('tryFullscreenBtn'),
    modeCards: Array.from(document.querySelectorAll('[data-reminder-mode]')),

    workMinutesInput: document.getElementById('workMinutesInput'),
    breakMinutesInput: document.getElementById('breakMinutesInput'),
    idleResetMinutesInput: document.getElementById('idleResetMinutesInput'),
    snoozeMinutesInput: document.getElementById('snoozeMinutesInput'),

    enabledToggle: document.getElementById('enabledToggle'),
    interactionToggle: document.getElementById('interactionToggle'),
    autoLaunchToggle: document.getElementById('autoLaunchToggle'),
    autoLaunchLabel: document.getElementById('autoLaunchLabel'),

    saveStatusText: document.getElementById('saveStatusText'),
    resourceStatsBtn: document.getElementById('resourceStatsBtn'),
  };

  /**
   * 将秒数格式化为 MM:SS。
   *
   * @param {number} totalSeconds - 秒数
   * @returns {string} 格式化后的时间字符串
   */
  function formatSeconds(totalSeconds) {
    const safeSeconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const minutes = Math.floor(safeSeconds / 60);
    const seconds = safeSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  /**
   * 从路径提取简短文件名用于展示。
   *
   * @param {string} filePath - 文件路径
   * @param {string} fallback - 为空时的占位文案
   * @returns {string} 文件名
   */
  function extractFileName(filePath, fallback) {
    if (!filePath || typeof filePath !== 'string') {
      return fallback;
    }
    const parts = filePath.split(/[\\/]/);
    return parts[parts.length - 1] || fallback;
  }

  /**
   * 显示底部保存反馈提示。
   *
   * @param {string} message - 提示文本
   * @param {boolean} [highlight=true] - 是否绿色高亮
   */
  function showSaveFeedback(message, highlight = true) {
    dom.saveStatusText.textContent = message;
    dom.saveStatusText.classList.toggle('is-highlight', highlight);
    window.clearTimeout(uiState.saveTimerId);
    uiState.saveTimerId = window.setTimeout(() => {
      dom.saveStatusText.textContent = '配置实时生效 · 关闭窗口收起到托盘';
      dom.saveStatusText.classList.remove('is-highlight');
    }, 2000);
  }

  /**
   * 获取右侧预览舞台当前展示的写实宠物 ID。
   *
   * @returns {string} 具体宠物 ID
   */
  function resolvePreviewPet() {
    return PREVIEW_PET_CYCLE[uiState.previewCycleIndex % PREVIEW_PET_CYCLE.length];
  }

  /**
   * 刷新顶部圆环倒计时与今日统计。
   *
   * @param {object} state - 状态机快照
   */
  function renderRuntimeState(state) {
    if (!state) {
      return;
    }

    const phaseMetaMap = {
      working: { badge: '监测中', hint: '距下次休息', cls: '' },
      idle: { badge: '已离开', hint: '空闲暂停计时', cls: 'is-idle' },
      paused: { badge: '已暂停', hint: '勿扰模式中', cls: 'is-paused' },
      breaking: { badge: '休息中', hint: '放松双眼', cls: 'is-breaking' },
      snoozed: { badge: '已推迟', hint: '稍后再次提醒', cls: '' },
    };

    const meta = phaseMetaMap[state.phase] || phaseMetaMap.working;
    dom.phaseBadge.textContent = meta.badge;
    dom.phaseBadge.className = `phase-badge ${meta.cls}`.trim();
    dom.countdownHint.textContent = meta.hint;

    let displaySeconds = state.remainingWorkSeconds;
    let progressRatio = 0;

    if (state.phase === 'breaking') {
      displaySeconds = state.breakRemainingSeconds;
      const total = Math.max(1, state.breakTotalSeconds || 1);
      progressRatio = 1 - Math.min(1, Math.max(0, displaySeconds / total));
    } else if (state.phase === 'snoozed') {
      displaySeconds = state.snoozeRemainingSeconds;
      progressRatio = 0.88;
    } else {
      const target = Math.max(1, state.targetWorkSeconds || 1);
      progressRatio = Math.min(1, Math.max(0, (state.activeSeconds || 0) / target));
    }

    dom.countdownText.textContent = formatSeconds(displaySeconds);
    const dashOffset = RING_CIRCUMFERENCE * (1 - progressRatio);
    dom.progressRingFill.style.strokeDashoffset = String(dashOffset);
    dom.progressRingFill.classList.toggle('is-breaking', state.phase === 'breaking');
    dom.progressRingFill.classList.toggle(
      'is-paused',
      state.phase === 'paused' || state.phase === 'idle'
    );

    dom.todayActiveText.textContent = `${state.todayActiveMinutes || 0} 分钟`;
    dom.todayBreaksText.textContent = `${state.todayCompletedBreaks || 0} 次`;
    dom.pauseResumeBtn.textContent = state.phase === 'paused' ? '恢复监测' : '暂停监测';
  }

  /**
   * 仅当数字输入框未聚焦时同步其数值，避免打断输入。
   *
   * @param {HTMLInputElement} inputEl - 输入框
   * @param {number} value - 最新数值
   */
  function syncInputIfNotFocused(inputEl, value) {
    if (document.activeElement !== inputEl) {
      inputEl.value = String(value);
    }
  }

  /**
   * 将最新配置同步渲染至所有控件与实时预览舞台。
   *
   * @param {object} settings - 规范化配置
   * @param {string} customMediaUrl - 第一段自定义素材 URL
   * @param {string} customSleepMediaUrl - 第二段自定义素材 URL
   */
  function renderSettings(settings, customMediaUrl, customSleepMediaUrl) {
    if (!settings) {
      return;
    }

    const theme = settings.theme === 'dark' ? 'dark' : 'light';
    dom.htmlRoot.dataset.theme = theme;
    dom.themeIcon.textContent = theme === 'dark' ? '☀️' : '🌙';

    dom.petStyleButtons.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.petStyle === settings.petStyle);
    });

    const isCustomStyle = settings.petStyle === 'custom';
    dom.customMediaPanel.classList.toggle('hidden', !isCustomStyle);
    dom.customMediaName.textContent = extractFileName(settings.customMediaPath, '未选择');
    dom.clearMediaBtn.classList.toggle('hidden', !settings.customMediaPath);
    dom.customSleepMediaName.textContent = extractFileName(
      settings.customSleepMediaPath,
      '默认循环出场素材'
    );
    dom.clearSleepMediaBtn.classList.toggle('hidden', !settings.customSleepMediaPath);

    dom.modeCards.forEach((card) => {
      card.classList.toggle('is-active', card.dataset.reminderMode === settings.reminderMode);
    });

    syncInputIfNotFocused(dom.workMinutesInput, settings.workMinutes);
    syncInputIfNotFocused(dom.breakMinutesInput, settings.breakMinutes);
    syncInputIfNotFocused(dom.idleResetMinutesInput, settings.idleResetMinutes);
    syncInputIfNotFocused(dom.snoozeMinutesInput, settings.snoozeMinutes);

    dom.enabledToggle.checked = Boolean(settings.enabled);
    dom.interactionToggle.checked = Boolean(settings.enableInteraction);
    dom.autoLaunchToggle.checked = Boolean(settings.autoLaunch);

    const previewPetId = resolvePreviewPet(settings);
    if (window.PetRenderer) {
      window.PetRenderer.renderPetInto(dom.petPreviewMount, {
        pet: previewPetId,
        style: settings.petStyle,
        stage: 'entering',
        customMediaUrl: customMediaUrl || '',
        customMediaType: settings.customMediaType || '',
        customSleepMediaUrl: customSleepMediaUrl || '',
        customSleepMediaType: settings.customSleepMediaType || '',
      });
    }
  }

  /**
   * 根据当前操作系统（macOS / Windows）同步面板文案与快捷键/工具提示。
   *
   * @param {string} platform - 操作系统平台标识
   */
  function syncPlatformLabels(platform) {
    const isMac = platform === 'darwin';
    uiState.platform = platform || 'win32';
    dom.trayHideBtn.textContent = isMac ? '收起菜单栏' : '收起托盘';
    dom.trayHideBtn.title = isMac
      ? '收起到顶部菜单栏（关闭窗口极低内存常驻）'
      : '收起到系统托盘（极低内存常驻）';
    if (dom.autoLaunchLabel) {
      dom.autoLaunchLabel.textContent = isMac
        ? '随 macOS 开机静默自启'
        : '随 Windows 开机静默自启';
    }
    if (dom.customMediaTip) {
      dom.customMediaTip.textContent = isMac
        ? '小贴士：在终端运行 ./tools/greenscreen_to_webm.sh 即可把绿幕视频转为透明 WebM。'
        : '小贴士：可把 samples\\ 纯绿幕示例视频拖到 tools\\转换绿幕视频为透明萌宠.bat 一键生成透明 WebM。';
    }
  }

  /**
   * 统一接收主进程快照并刷新界面。
   *
   * @param {object} snapshot - 完整快照
   */
  function applySnapshot(snapshot) {
    if (!snapshot || !snapshot.settings) {
      return;
    }
    if (snapshot.platform) {
      syncPlatformLabels(snapshot.platform);
    }
    uiState.settings = snapshot.settings;
    uiState.state = snapshot.state;
    uiState.customMediaUrl = snapshot.customMediaUrl || '';
    uiState.customSleepMediaUrl = snapshot.customSleepMediaUrl || '';
    renderRuntimeState(snapshot.state);
    renderSettings(
      snapshot.settings,
      snapshot.customMediaUrl,
      snapshot.customSleepMediaUrl
    );
  }

  /**
   * 提交增量配置给主进程。
   *
   * @param {Record<string, unknown>} patch - 修改字段
   * @param {string} [feedback='已保存设置'] - 反馈文案
   */
  async function commitSettingsPatch(patch, feedback = '已保存设置') {
    if (!window.petKeeperApi) {
      return;
    }
    try {
      const nextSnapshot = await window.petKeeperApi.updateSettings(patch);
      applySnapshot(nextSnapshot);
      showSaveFeedback(feedback, true);
    } catch (error) {
      console.error('[Dashboard] 更新配置失败:', error);
      showSaveFeedback('保存失败，请重试', false);
    }
  }

  /**
   * 构造试看请求参数（动物与出场轨迹由后端自动随机抽取）。
   *
   * @param {'gentle'|'fullscreen'|undefined} overrideMode - 可选覆盖的提醒模式
   * @returns {object} triggerBreakNow 参数对象
   */
  function buildPreviewBreakOptions(overrideMode) {
    return {
      mode: overrideMode || uiState.settings?.reminderMode,
      isPreview: true,
    };
  }

  /**
   * 刷新并展示进程工作集内存占用。
   */
  async function refreshResourceStats() {
    if (!window.petKeeperApi || typeof window.petKeeperApi.getResourceStats !== 'function') {
      return;
    }
    try {
      const stats = await window.petKeeperApi.getResourceStats();
      if (stats && typeof stats.totalMemoryMb === 'number') {
        dom.resourceStatsBtn.textContent = `当前内存约 ${stats.totalMemoryMb} MB`;
      }
    } catch (_error) {
      dom.resourceStatsBtn.textContent = '轻量运行中';
    }
  }

  /**
   * 统一执行异步 IPC 操作，杜绝未捕获 Promise 拒绝并给出清晰状态提示。
   *
   * @param {() => Promise<unknown>} action - IPC 调用函数
   * @param {string} [errorMessage='操作失败，请重试'] - 失败提示文案
   */
  async function safeInvoke(action, errorMessage = '操作失败，请重试') {
    try {
      return await action();
    } catch (error) {
      console.error('[Dashboard] 操作失败:', error);
      showSaveFeedback(errorMessage, false);
      return null;
    }
  }

  /**
   * 绑定全部界面事件。
   */
  function bindEvents() {
    dom.themeToggleBtn.addEventListener('click', () => {
      const nextTheme = dom.htmlRoot.dataset.theme === 'dark' ? 'light' : 'dark';
      commitSettingsPatch(
        { theme: nextTheme },
        nextTheme === 'dark' ? '已切换深夜护眼主题' : '已切换暖白治愈主题'
      );
    });

    dom.trayHideBtn.addEventListener('click', () => {
      window.petKeeperApi?.minimizeToTray().catch(() => {});
    });

    dom.previewBreakBtn.addEventListener('click', async () => {
      if (!window.petKeeperApi) return;
      const snapshot = await safeInvoke(
        () => window.petKeeperApi.triggerBreakNow(buildPreviewBreakOptions(undefined)),
        '无法打开试看浮层'
      );
      if (snapshot) applySnapshot(snapshot);
    });

    dom.tryGentleBtn.addEventListener('click', async () => {
      if (!window.petKeeperApi) return;
      const snapshot = await safeInvoke(
        () => window.petKeeperApi.triggerBreakNow(buildPreviewBreakOptions('gentle')),
        '无法打开温柔跑道试看'
      );
      if (snapshot) applySnapshot(snapshot);
    });

    dom.tryFullscreenBtn.addEventListener('click', async () => {
      if (!window.petKeeperApi) return;
      const snapshot = await safeInvoke(
        () => window.petKeeperApi.triggerBreakNow(buildPreviewBreakOptions('fullscreen')),
        '无法打开全屏试看'
      );
      if (snapshot) applySnapshot(snapshot);
    });

    dom.pauseResumeBtn.addEventListener('click', async () => {
      if (!window.petKeeperApi || !uiState.state) return;
      const isPaused = uiState.state.phase === 'paused';
      const nextSnapshot = await safeInvoke(
        () => (isPaused ? window.petKeeperApi.resumeMonitor() : window.petKeeperApi.pauseMonitor()),
        '切换监测状态失败'
      );
      if (nextSnapshot) {
        applySnapshot(nextSnapshot);
        showSaveFeedback(isPaused ? '已恢复电脑活动监测' : '已进入勿扰暂停状态');
      }
    });

    dom.resetTimerBtn.addEventListener('click', async () => {
      if (!window.petKeeperApi) return;
      const nextSnapshot = await safeInvoke(
        () => window.petKeeperApi.resetTimer(),
        '重置计时失败'
      );
      if (nextSnapshot) {
        applySnapshot(nextSnapshot);
        showSaveFeedback('本轮活动计时已归零');
      }
    });

    dom.petStyleButtons.forEach((btn) => {
      btn.addEventListener('click', async () => {
        const targetStyle = btn.dataset.petStyle;
        if (targetStyle === 'custom' && !uiState.settings?.customMediaPath) {
          const nextSnapshot = await safeInvoke(
            () => window.petKeeperApi?.selectCustomMedia(),
            '导入素材失败，请确认文件可读'
          );
          if (nextSnapshot) {
            applySnapshot(nextSnapshot);
            showSaveFeedback('已导入出场动作素材');
          }
          return;
        }
        commitSettingsPatch({ petStyle: targetStyle }, '已切换外观引擎');
      });
    });

    dom.selectMediaBtn.addEventListener('click', async () => {
      if (!window.petKeeperApi) return;
      const nextSnapshot = await safeInvoke(
        () => window.petKeeperApi.selectCustomMedia(),
        '导入素材失败，请确认文件格式有效'
      );
      if (nextSnapshot) {
        applySnapshot(nextSnapshot);
        showSaveFeedback('已更新出场动作素材');
      }
    });

    dom.clearMediaBtn.addEventListener('click', async () => {
      if (!window.petKeeperApi) return;
      const nextSnapshot = await safeInvoke(
        () => window.petKeeperApi.clearCustomMedia(),
        '恢复内置萌宠失败'
      );
      if (nextSnapshot) {
        applySnapshot(nextSnapshot);
        showSaveFeedback('已恢复内置写实动态');
      }
    });

    dom.selectSleepMediaBtn.addEventListener('click', async () => {
      if (!window.petKeeperApi?.selectCustomSleepMedia) return;
      const nextSnapshot = await safeInvoke(
        () => window.petKeeperApi.selectCustomSleepMedia(),
        '导入第二段素材失败，请确认文件可读'
      );
      if (nextSnapshot) {
        applySnapshot(nextSnapshot);
        showSaveFeedback('已导入第二段趴睡陪伴素材');
      }
    });

    dom.clearSleepMediaBtn.addEventListener('click', async () => {
      if (!window.petKeeperApi?.clearCustomSleepMedia) return;
      const nextSnapshot = await safeInvoke(
        () => window.petKeeperApi.clearCustomSleepMedia(),
        '清除第二段素材失败'
      );
      if (nextSnapshot) {
        applySnapshot(nextSnapshot);
        showSaveFeedback('已清除第二段陪伴素材');
      }
    });

    // 点击预览舞台：摸头冒爱心，在写实随机模式下顺手轮换展示下一只萌宠
    dom.petPreviewStage.addEventListener('click', () => {
      const isCustom = uiState.settings?.petStyle === 'custom' && Boolean(uiState.customMediaUrl);
      if (!isCustom) {
        uiState.previewCycleIndex = (uiState.previewCycleIndex + 1) % PREVIEW_PET_CYCLE.length;
        if (uiState.settings) {
          renderSettings(
            uiState.settings,
            uiState.customMediaUrl,
            uiState.customSleepMediaUrl
          );
        }
      }

      const activePet = resolvePreviewPet();
      if (window.PetRenderer) {
        dom.petPreviewStage.classList.remove('is-petted');
        void dom.petPreviewStage.offsetWidth;
        dom.petPreviewStage.classList.add('is-petted');
        window.PetRenderer.spawnHeartParticle(dom.petPreviewStage);
        const profile = window.PetRenderer.getPetProfile(activePet);
        dom.petPreviewMood.textContent = isCustom ? '专属萌宠 🧡' : `${profile.name} 🐾`;
      }

      window.clearTimeout(uiState.moodResetTimerId);
      uiState.moodResetTimerId = window.setTimeout(() => {
        dom.petPreviewStage.classList.remove('is-petted');
        dom.petPreviewMood.textContent = '摸摸我 🐾';
      }, 1400);
    });

    dom.modeCards.forEach((card) => {
      card.addEventListener('click', () => {
        const mode = card.dataset.reminderMode;
        commitSettingsPatch(
          { reminderMode: mode },
          mode === 'fullscreen' ? '已切换为全屏大宠物模式' : '已切换为温柔跑道模式'
        );
      });
    });

    const numericBindings = [
      { el: dom.workMinutesInput, key: 'workMinutes' },
      { el: dom.breakMinutesInput, key: 'breakMinutes' },
      { el: dom.idleResetMinutesInput, key: 'idleResetMinutes' },
      { el: dom.snoozeMinutesInput, key: 'snoozeMinutes' },
    ];

    numericBindings.forEach(({ el, key }) => {
      el.addEventListener('change', () => {
        const parsed = Number.parseInt(el.value, 10);
        if (!Number.isNaN(parsed)) {
          commitSettingsPatch({ [key]: parsed });
        }
      });
    });

    dom.enabledToggle.addEventListener('change', () => {
      commitSettingsPatch(
        { enabled: dom.enabledToggle.checked },
        dom.enabledToggle.checked ? '已开启自动监测' : '已关闭自动监测'
      );
    });

    dom.interactionToggle.addEventListener('change', () => {
      commitSettingsPatch({ enableInteraction: dom.interactionToggle.checked });
    });

    dom.autoLaunchToggle.addEventListener('change', () => {
      const osName = uiState.platform === 'darwin' ? 'macOS' : 'Windows';
      commitSettingsPatch(
        { autoLaunch: dom.autoLaunchToggle.checked },
        dom.autoLaunchToggle.checked ? `已开启随 ${osName} 静默自启` : '已取消开机自启'
      );
    });

    dom.resourceStatsBtn.addEventListener('click', refreshResourceStats);

    // 节能策略：面板窗口失焦或隐藏时自动暂停右侧迷你预览视频，避免后台空转解码耗 CPU
    const syncPreviewVideoPlayback = () => {
      const videoEl = dom.petPreviewMount.querySelector('video');
      if (!videoEl) return;
      if (document.hidden || !document.hasFocus()) {
        videoEl.pause();
      } else {
        videoEl.play().catch(() => {});
      }
    };
    window.addEventListener('blur', syncPreviewVideoPlayback);
    window.addEventListener('focus', syncPreviewVideoPlayback);
    document.addEventListener('visibilitychange', syncPreviewVideoPlayback);
  }

  /**
   * 面板初始化入口。
   */
  async function bootstrap() {
    bindEvents();

    if (!window.petKeeperApi) {
      return;
    }

    try {
      const initialSnapshot = await window.petKeeperApi.getSnapshot();
      applySnapshot(initialSnapshot);
      await refreshResourceStats();

      const unsubscribe = window.petKeeperApi.onStateUpdated((nextSnapshot) => {
        applySnapshot(nextSnapshot);
      });

      window.addEventListener('beforeunload', () => {
        if (typeof unsubscribe === 'function') {
          unsubscribe();
        }
      });
    } catch (error) {
      console.error('[Dashboard] 初始化加载失败:', error);
    }
  }

  bootstrap();
})();
