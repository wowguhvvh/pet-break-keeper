/**
 * @file src/renderer/overlay/overlay.js
 * @description 桌面透明宠物提醒浮层交互与三阶段演出编排脚本。
 * 职责：
 * 1. 编排三阶段动态剧本：屏幕边缘走入（entering）→ 停步做动作打招呼（acting）→ 趴下陪伴休息（sleeping）；
 * 2. 支持 4 种不同出场动画风格（walk/peek/bounce/cozy）与 5 种写实/骨骼萌宠；
 * 3. 在温柔陪伴模式下启用智能鼠标穿透：空白跑道区域不阻挡桌面点击，悬停卡片或宠物本体时自动恢复交互。
 */

(function initOverlay() {
  'use strict';

  /** 浮层实时状态 */
  const overlayState = {
    settings: null,
    state: null,
    customMediaUrl: '',
    customSleepMediaUrl: '',
    stage: 'entering',
    activeAnimation: 'walk',
    actingTimerId: null,
    sleepTimerId: null,
    pettedTimerId: null,
    lastStrokeAt: 0,
    isClickThrough: false,
  };

  /** 缓存页面关键节点 */
  const dom = {
    body: document.body,
    hudCard: document.querySelector('.hud-card'),
    petTitleTag: document.getElementById('petTitleTag'),
    previewTag: document.getElementById('previewTag'),
    breakTimerText: document.getElementById('breakTimerText'),
    breakProgressFill: document.getElementById('breakProgressFill'),
    breakMessageText: document.getElementById('breakMessageText'),
    snoozeBtn: document.getElementById('snoozeBtn'),
    skipBtn: document.getElementById('skipBtn'),
    petStage: document.getElementById('petStage'),
    petMount: document.getElementById('petMount'),
    escHint: document.getElementById('escHint'),
  };

  /**
   * 格式化倒计时为 MM:SS。
   *
   * @param {number} totalSeconds - 剩余秒数
   * @returns {string} MM:SS 文本
   */
  function formatCountdown(totalSeconds) {
    const safeSeconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const minutes = Math.floor(safeSeconds / 60);
    const seconds = safeSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  /**
   * 控制温柔模式透明跑道的鼠标穿透开关（防抖去重，避免高频 IPC）。
   *
   * @param {boolean} ignore - true 表示空白区穿透，false 表示拦截点击与摸头
   */
  function updateClickThrough(ignore) {
    const isGentle = overlayState.state?.currentReminderMode !== 'fullscreen';
    const nextValue = isGentle ? Boolean(ignore) : false;
    if (overlayState.isClickThrough === nextValue) {
      return;
    }
    overlayState.isClickThrough = nextValue;
    window.petKeeperApi?.setOverlayClickThrough?.(nextValue).catch(() => {});
  }

  /**
   * 清理所有演出阶段定时器。
   */
  function clearChoreographyTimers() {
    window.clearTimeout(overlayState.actingTimerId);
    window.clearTimeout(overlayState.sleepTimerId);
    overlayState.actingTimerId = null;
    overlayState.sleepTimerId = null;
  }

  /**
   * 将当前宠物与演出阶段同步渲染至舞台。
   */
  function syncPetVisual() {
    if (!overlayState.settings || !overlayState.state || !window.PetRenderer) {
      return;
    }

    window.PetRenderer.renderPetInto(dom.petMount, {
      pet: overlayState.state.currentPet || 'cat',
      style: overlayState.settings.petStyle,
      stage: overlayState.stage,
      customMediaUrl: overlayState.customMediaUrl || '',
      customMediaType: overlayState.settings.customMediaType || '',
      customSleepMediaUrl: overlayState.customSleepMediaUrl || '',
      customSleepMediaType: overlayState.settings.customSleepMediaType || '',
      onEntryVideoEnded: () => {
        // 自定义两段式视频在出场视频自然播完后立刻无缝切入第二段趴睡循环
        enterSleepingStage();
      },
    });
  }

  /**
   * 切入“趴下陪伴休息”阶段。
   */
  function enterSleepingStage() {
    clearChoreographyTimers();
    if (overlayState.stage === 'sleeping') {
      return;
    }
    overlayState.stage = 'sleeping';
    syncPetVisual();
  }

  /**
   * 编排并启动一次完整的三阶段屏幕出场演出：
   * 1. entering：按选定动画风格（walk/peek/bounce/cozy）从屏幕边缘走进来；
   * 2. acting：到位后停稳做打招呼动作（招手/歪头/欢快摇摆）；
   * 3. sleeping：缓缓趴下或安静循环陪伴倒计时。
   *
   * @param {string} animationStyle - 动画风格 ID
   */
  function startChoreography(animationStyle) {
    clearChoreographyTimers();

    const validAnim = ['walk', 'peek', 'bounce', 'cozy'].includes(animationStyle)
      ? animationStyle
      : 'walk';
    overlayState.activeAnimation = validAnim;

    // 重置宠物舞台出场动画 class，确保切换试看时重新播放完整走入过程
    dom.petStage.classList.remove('anim-walk', 'anim-peek', 'anim-bounce', 'anim-cozy');
    void dom.petStage.offsetWidth;
    dom.petStage.classList.add(`anim-${validAnim}`);

    const enterDurationMap = {
      walk: 2650,
      peek: 2750,
      bounce: 2450,
      cozy: 1450,
    };
    const actDurationMap = {
      walk: 1600,
      peek: 1500,
      bounce: 1600,
      cozy: 700,
    };

    const enterMs = enterDurationMap[validAnim];
    const actMs = actDurationMap[validAnim];

    overlayState.stage = 'entering';
    syncPetVisual();

    overlayState.actingTimerId = window.setTimeout(() => {
      // 入场位移结束后移除一次性入场动画 class，保证元素稳态停在正中央且 opacity 恒为 1
      dom.petStage.classList.remove('anim-walk', 'anim-peek', 'anim-bounce', 'anim-cozy');
      overlayState.stage = 'acting';
      syncPetVisual();

      overlayState.sleepTimerId = window.setTimeout(() => {
        enterSleepingStage();
      }, actMs);
    }, enterMs);
  }

  /**
   * 响应鼠标点击或轻抚，触发 Q 弹反馈、爱心粒子与治愈台词。
   *
   * @param {MouseEvent} event - 鼠标事件
   */
  function triggerPetInteraction(event) {
    if (!overlayState.settings?.enableInteraction) {
      return;
    }

    const now = Date.now();
    if (now - overlayState.lastStrokeAt < 380) {
      return;
    }
    overlayState.lastStrokeAt = now;

    dom.petStage.classList.remove('is-petted');
    void dom.petStage.offsetWidth;
    dom.petStage.classList.add('is-petted');

    const rect = dom.petStage.getBoundingClientRect();
    const offsetX = event ? Math.max(24, Math.min(rect.width - 24, event.clientX - rect.left)) : undefined;
    const offsetY = event ? Math.max(20, Math.min(rect.height - 40, event.clientY - rect.top)) : undefined;

    if (window.PetRenderer) {
      window.PetRenderer.spawnHeartParticle(dom.petStage, offsetX, offsetY);
      const petId = overlayState.state?.currentPet || 'cat';
      dom.breakMessageText.textContent = window.PetRenderer.pickInteractionLine(petId);
    }

    window.clearTimeout(overlayState.pettedTimerId);
    overlayState.pettedTimerId = window.setTimeout(() => {
      dom.petStage.classList.remove('is-petted');
    }, 650);
  }

  /**
   * 将主进程下发的最新快照完整同步至浮层界面。
   *
   * @param {object} snapshot - 快照对象
   */
  function applySnapshot(snapshot) {
    if (!snapshot || !snapshot.settings || !snapshot.state) {
      return;
    }

    const previousPet = overlayState.state?.currentPet;
    const previousMode = overlayState.state?.currentReminderMode;
    const previousAnim = overlayState.state?.currentAnimationStyle;

    overlayState.settings = snapshot.settings;
    overlayState.state = snapshot.state;
    overlayState.customMediaUrl = snapshot.customMediaUrl || '';
    overlayState.customSleepMediaUrl = snapshot.customSleepMediaUrl || '';

    const mode = snapshot.state.currentReminderMode === 'fullscreen' ? 'fullscreen' : 'gentle';
    const petId = snapshot.state.currentPet || 'cat';
    const animStyle = snapshot.state.currentAnimationStyle || 'walk';
    const isDark = snapshot.settings.theme === 'dark';

    dom.body.classList.toggle('mode-gentle', mode === 'gentle');
    dom.body.classList.toggle('mode-fullscreen', mode === 'fullscreen');
    dom.body.classList.toggle('theme-dark', isDark);

    const profile = window.PetRenderer?.getPetProfile(petId);
    const petName =
      snapshot.settings.petStyle === 'custom' && snapshot.customMediaUrl
        ? '专属萌宠'
        : profile?.name || '小萌宠';
    const petIcon =
      snapshot.settings.petStyle === 'custom' && snapshot.customMediaUrl
        ? '🐾'
        : profile?.icon || '🐾';
    dom.petTitleTag.textContent = `${petIcon} ${petName}`;

    dom.previewTag.classList.toggle('hidden', !snapshot.state.isPreviewBreak);
    dom.escHint.classList.toggle('hidden', mode !== 'fullscreen');
    if (mode === 'fullscreen') {
      dom.escHint.textContent =
        snapshot.platform === 'darwin'
          ? '按 Esc 或 Cmd+Shift+X 紧急退出'
          : '按 Esc 或 Ctrl+Shift+X 紧急退出';
    }

    const remaining = snapshot.state.breakRemainingSeconds || 0;
    const total = Math.max(1, snapshot.state.breakTotalSeconds || 1);
    const progressPercent = Math.min(100, Math.max(0, ((total - remaining) / total) * 100));

    dom.breakTimerText.textContent = formatCountdown(remaining);
    dom.breakProgressFill.style.width = `${progressPercent.toFixed(1)}%`;
    dom.snoozeBtn.textContent = `再忙 ${snapshot.settings.snoozeMinutes} 分钟`;

    // 首次展示或切换动物/模式/动画风格时，启动完整三阶段出场演出
    if (previousPet !== petId || previousMode !== mode || previousAnim !== animStyle) {
      dom.breakMessageText.textContent =
        profile?.defaultHint || '暂离屏幕歇几分钟，让眼睛放松一下';
      if (mode === 'gentle') {
        // 温柔模式初始开启空白区穿透，确保不抢占桌面空白点击
        updateClickThrough(true);
      } else {
        updateClickThrough(false);
      }
      startChoreography(animStyle);
    } else {
      syncPetVisual();
    }
  }

  /**
   * 绑定温柔跑道精准鼠标穿透检测：仅鼠标停留在卡片或宠物本体时接管点击。
   * 使用 60ms 节流避免高回报率鼠标触发高频 layout 强制重排导致界面卡顿。
   */
  function bindGentleClickThrough() {
    let lastHitTestAt = 0;
    window.addEventListener('mousemove', (event) => {
      if (overlayState.state?.currentReminderMode !== 'gentle') {
        updateClickThrough(false);
        return;
      }

      const now = performance.now();
      if (now - lastHitTestAt < 60) {
        return;
      }
      lastHitTestAt = now;

      const target = document.elementFromPoint(event.clientX, event.clientY);
      const isOverInteractive = Boolean(
        target && (dom.hudCard?.contains(target) || dom.petStage?.contains(target))
      );
      updateClickThrough(!isOverInteractive);
    });

    window.addEventListener('mouseleave', () => {
      if (overlayState.state?.currentReminderMode === 'gentle') {
        updateClickThrough(true);
      }
    });
  }

  /**
   * 绑定所有交互按钮、摸头事件与快捷键（带关闭防重入与错误静默保护）。
   */
  function bindEvents() {
    bindGentleClickThrough();
    let isClosing = false;

    const requestDismiss = (fn) => {
      if (isClosing || typeof fn !== 'function') return;
      isClosing = true;
      window.PetRenderer?.releaseMountedMedia?.(dom.petMount);
      Promise.resolve(fn()).catch(() => {
        isClosing = false;
      });
    };

    dom.snoozeBtn.addEventListener('click', () => {
      requestDismiss(() => window.petKeeperApi?.snoozeBreak());
    });

    dom.skipBtn.addEventListener('click', () => {
      requestDismiss(() => window.petKeeperApi?.skipBreak());
    });

    dom.petStage.addEventListener('click', (event) => triggerPetInteraction(event));
    dom.petStage.addEventListener('mousemove', (event) => {
      if (event.buttons === 1 || Math.abs(event.movementX) + Math.abs(event.movementY) > 18) {
        triggerPetInteraction(event);
      }
    });

    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        requestDismiss(() => window.petKeeperApi?.skipBreak());
      }
    });
  }

  /**
   * 浮层初始化入口。
   */
  async function bootstrap() {
    bindEvents();

    if (!window.petKeeperApi) {
      return;
    }

    try {
      const initialSnapshot = await window.petKeeperApi.getSnapshot();
      applySnapshot(initialSnapshot);

      const unsubscribe = window.petKeeperApi.onStateUpdated((nextSnapshot) => {
        applySnapshot(nextSnapshot);
      });

      window.addEventListener('beforeunload', () => {
        clearChoreographyTimers();
        window.clearTimeout(overlayState.pettedTimerId);
        window.PetRenderer?.releaseMountedMedia?.(dom.petMount);
        if (typeof unsubscribe === 'function') {
          unsubscribe();
        }
      });
    } catch (error) {
      console.error('[Overlay] 初始化失败:', error);
    }
  }

  bootstrap();
})();
