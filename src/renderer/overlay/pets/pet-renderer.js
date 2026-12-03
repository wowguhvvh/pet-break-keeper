/**
 * @file src/renderer/overlay/pets/pet-renderer.js
 * @description 极简写实萌宠渲染引擎（主面板预览与桌面提醒浮层共用）。
 * 支持两种模式：
 * 1. realistic（写实随机萌宠）：内置 6 只高清实拍透明 WebM / 棚拍多姿态猫狗，每次提醒自动随机轮换出场；
 * 2. custom（两段自定义素材）：支持导入本地出场动画与可选第二段趴睡循环动画（WebM / MP4 / GIF / PNG）。
 */

(function attachPetRenderer(globalScope) {
  'use strict';

  /**
   * 全部 6 只内置写实萌宠档案
   * - species: 物种归类（cat / dog），用于匹配摸头互动暖心短句
   * - entry / act / sleep: 进场、到位打招呼、陪伴休息阶段素材
   */
  const PET_PROFILES = Object.freeze({
    cat: Object.freeze({
      name: '大橘猫',
      icon: '🐱',
      species: 'cat',
      defaultHint: '大橘猫巡查完毕：暂离屏幕歇几分钟吧',
      entry: { type: 'image', src: '../assets/pets/orange-cat-awake.webp' },
      act: { type: 'image', src: '../assets/pets/orange-cat-awake.webp' },
      sleep: { type: 'image', src: '../assets/pets/orange-cat-sleep.webp' },
    }),
    dog: Object.freeze({
      name: '幼年小金毛',
      icon: '🐶',
      species: 'dog',
      defaultHint: '小金毛摇着尾巴：看看远处 20 秒喝口水吧',
      entry: { type: 'image', src: '../assets/pets/golden-puppy-awake.webp' },
      act: { type: 'image', src: '../assets/pets/golden-puppy-wave.webp' },
      sleep: { type: 'image', src: '../assets/pets/golden-puppy-rest.webp' },
    }),
    blackCat: Object.freeze({
      name: '走路小黑猫',
      icon: '🐈‍⬛',
      species: 'cat',
      defaultHint: '小黑猫迈着猫步来了：眼睛该休息一下啦',
      entry: {
        type: 'video',
        src: '../assets/pets/real-black-cat-walk.webm',
        fallbackSrc: '../assets/pets/orange-cat-awake.webp',
      },
      act: {
        type: 'video',
        src: '../assets/pets/real-black-cat-walk.webm',
        fallbackSrc: '../assets/pets/orange-cat-awake.webp',
      },
      sleep: {
        type: 'video',
        src: '../assets/pets/real-black-cat-walk.webm',
        fallbackSrc: '../assets/pets/orange-cat-sleep.webp',
      },
    }),
    corgi: Object.freeze({
      name: '探头小柯基',
      icon: '🦊',
      species: 'dog',
      defaultHint: '小柯基探头盯你啦：起身伸个懒腰活动肩颈',
      entry: {
        type: 'video',
        src: '../assets/pets/real-corgi-peek.webm',
        fallbackSrc: '../assets/pets/golden-puppy-wave.webp',
      },
      act: {
        type: 'video',
        src: '../assets/pets/real-corgi-peek.webm',
        fallbackSrc: '../assets/pets/golden-puppy-wave.webp',
      },
      sleep: {
        type: 'video',
        src: '../assets/pets/real-corgi-peek.webm',
        fallbackSrc: '../assets/pets/golden-puppy-rest.webp',
      },
    }),
    shiba: Object.freeze({
      name: '散步小柴犬',
      icon: '🐕',
      species: 'dog',
      defaultHint: '小柴犬叼着球来陪你：闭眼深呼吸几分钟吧',
      entry: {
        type: 'video',
        src: '../assets/pets/real-shiba-walk.webm',
        fallbackSrc: '../assets/pets/golden-puppy-awake.webp',
      },
      act: {
        type: 'video',
        src: '../assets/pets/real-shiba-walk.webm',
        fallbackSrc: '../assets/pets/golden-puppy-wave.webp',
      },
      sleep: {
        type: 'video',
        src: '../assets/pets/real-shiba-walk.webm',
        fallbackSrc: '../assets/pets/golden-puppy-rest.webp',
      },
    }),
    wagDog: Object.freeze({
      name: '摇尾小狗',
      icon: '🐾',
      species: 'dog',
      defaultHint: '小狗狗正冲你摇尾巴：快站起来活动放松几分钟吧',
      entry: {
        type: 'video',
        src: '../assets/pets/real-dog-wag.webm',
        fallbackSrc: '../assets/pets/golden-puppy-wave.webp',
      },
      act: {
        type: 'video',
        src: '../assets/pets/real-dog-wag.webm',
        fallbackSrc: '../assets/pets/golden-puppy-wave.webp',
      },
      sleep: {
        type: 'video',
        src: '../assets/pets/real-dog-wag.webm',
        fallbackSrc: '../assets/pets/golden-puppy-rest.webp',
      },
    }),
  });

  /** 抚摸互动暖心短句 */
  const PET_INTERACTION_LINES = Object.freeze({
    cat: [
      '呼噜呼噜～ 眼睛放松一下吧',
      '喵呜～ 摸完我就去喝口温水哦',
      '猫咪监工很满意，继续休息～',
      '伸个大懒腰，肩膀也放松一下',
    ],
    dog: [
      '汪呜～ 摇着尾巴陪你歇一会',
      '小狗狗超开心！起来活动一下脖子吧',
      '好乖好乖，喝口水再继续努力～',
      '耳朵晃呀晃，快向窗外远眺 20 秒',
    ],
  });

  /**
   * 获取指定宠物的档案信息（未知 ID 安全回退大橘猫）。
   *
   * @param {string} petId - 宠物 ID
   * @returns {object} 宠物档案
   */
  function getPetProfile(petId) {
    return PET_PROFILES[petId] || PET_PROFILES.cat;
  }

  /**
   * 创建单个媒体元素（video 或 img），内置播放容错与降级保护。
   *
   * @param {object} mediaSpec - 媒体描述 `{ type, src, fallbackSrc }`
   * @param {object} config - 附加参数 `{ className, loop, alt, onError, onEnded }`
   * @returns {HTMLElement} 生成的 DOM 元素
   */
  function createMediaElement(mediaSpec, config) {
    if (mediaSpec.type === 'video') {
      const videoEl = document.createElement('video');
      videoEl.className = config.className;
      videoEl.src = mediaSpec.src;
      videoEl.autoplay = true;
      videoEl.loop = Boolean(config.loop);
      videoEl.muted = true;
      videoEl.playsInline = true;
      videoEl.preload = 'auto';
      videoEl.setAttribute('aria-label', config.alt || '动态写实萌宠');

      if (typeof config.onEnded === 'function') {
        videoEl.addEventListener('ended', config.onEnded, { once: true });
      }
      videoEl.addEventListener('error', () => {
        if (typeof config.onError === 'function') {
          config.onError();
        }
      });

      window.requestAnimationFrame(() => {
        videoEl.play().catch(() => {});
      });
      return videoEl;
    }

    const imgEl = document.createElement('img');
    imgEl.className = config.className;
    imgEl.src = mediaSpec.src;
    imgEl.alt = config.alt || '写实萌宠';
    imgEl.draggable = false;
    imgEl.addEventListener('error', () => {
      if (typeof config.onError === 'function') {
        config.onError();
      }
    });
    return imgEl;
  }

  /** 记录本次会话中已解码失败的自定义坏媒体 URL，避免每秒快照反复挂载导致闪屏。 */
  const failedCustomMediaUrls = new Set();

  /**
   * 在清空 DOM 容器前，先显式释放旧 <video> 元素的解码器槽位与缓冲内存。
   *
   * @param {HTMLElement} mountElement - 即将重建的宿主容器
   */
  function releaseMountedMedia(mountElement) {
    if (!mountElement) {
      return;
    }
    const existingVideos = mountElement.querySelectorAll('video');
    existingVideos.forEach((videoEl) => {
      try {
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.load();
      } catch (_error) {
        // 忽略已卸载媒体元素的清理异常
      }
    });
    mountElement.innerHTML = '';
  }

  /**
   * 渲染指定宠物到目标 DOM 容器，支持三阶段（entering / acting / sleeping）自然过渡。
   *
   * @param {HTMLElement} mountElement - 挂载容器
   * @param {object} options - 渲染配置
   * @param {string} options.pet - 宠物 ID（cat/dog/blackCat/corgi/shiba/wagDog）
   * @param {'realistic'|'custom'} options.style - 外观引擎
   * @param {'entering'|'acting'|'sleeping'} [options.stage='entering'] - 当前演出阶段
   * @param {string} [options.customMediaUrl=''] - 自定义第一段（出场）素材 URL
   * @param {'image'|'video'|''} [options.customMediaType=''] - 自定义第一段素材类型
   * @param {string} [options.customSleepMediaUrl=''] - 自定义第二段（趴睡陪伴）素材 URL
   * @param {'image'|'video'|''} [options.customSleepMediaType=''] - 自定义第二段素材类型
   * @param {() => void} [options.onEntryVideoEnded] - 第一段自定义视频播完时的回调
   * @returns {string} 当前渲染指纹键
   */
  function renderPetInto(mountElement, options) {
    if (!mountElement) {
      return '';
    }

    const profile = getPetProfile(options.pet);
    const style = options.style === 'custom' ? 'custom' : 'realistic';
    const stage = options.stage || 'entering';
    const customMediaUrl = options.customMediaUrl || '';
    const customMediaType = options.customMediaType || '';
    const customSleepMediaUrl = options.customSleepMediaUrl || '';
    const customSleepMediaType = options.customSleepMediaType || '';

    // 同步容器阶段 class，驱动轻量 GPU 呼吸与步态律动
    mountElement.classList.toggle('stage-entering', stage === 'entering');
    mountElement.classList.toggle('stage-acting', stage === 'acting');
    mountElement.classList.toggle('stage-sleeping', stage === 'sleeping');

    // 模式 1：用户自定义两段式素材（支持出场 -> 趴睡无缝切换；损坏文件自动记忆降级避免闪烁）
    if (style === 'custom' && customMediaUrl && !failedCustomMediaUrls.has(customMediaUrl)) {
      const hasSecondClip = Boolean(
        customSleepMediaUrl &&
        customSleepMediaType &&
        !failedCustomMediaUrls.has(customSleepMediaUrl)
      );
      const useSleepClip = stage === 'sleeping' && hasSecondClip;
      const activeSpec = useSleepClip
        ? { type: customSleepMediaType, src: customSleepMediaUrl }
        : { type: customMediaType || 'image', src: customMediaUrl };

      const customKey = `custom|${activeSpec.type}|${activeSpec.src}|${hasSecondClip ? stage : 'single'}`;
      if (mountElement.dataset.renderKey === customKey) {
        return customKey;
      }
      mountElement.dataset.renderKey = customKey;
      releaseMountedMedia(mountElement);

      const className =
        activeSpec.type === 'video'
          ? 'pet-media-el pet-custom-video'
          : 'pet-media-el pet-custom-image';

      const shouldLoop = !(hasSecondClip && !useSleepClip && activeSpec.type === 'video');
      const el = createMediaElement(activeSpec, {
        className,
        loop: shouldLoop,
        alt: '自定义休息萌宠',
        onEnded: !shouldLoop ? options.onEntryVideoEnded : undefined,
        onError: () => {
          // 记住该损坏文件 URL，本次会话持续使用内置写实萌宠，重新导入新素材后再尝试
          failedCustomMediaUrls.add(activeSpec.src);
          mountElement.dataset.renderKey = '';
          renderPetInto(mountElement, { pet: options.pet, style: 'realistic', stage });
        },
      });
      mountElement.appendChild(el);
      return customKey;
    }

    // 模式 2：内置高清写实萌宠（实拍发丝级透明 WebM 或 棚拍多姿态透明 PNG）
    const activeMedia =
      stage === 'sleeping'
        ? profile.sleep || profile.entry
        : stage === 'acting'
          ? profile.act || profile.entry
          : profile.entry;

    const realisticKey = `realistic|${options.pet}|${activeMedia.type}|${activeMedia.src}`;
    if (mountElement.dataset.renderKey === realisticKey) {
      return realisticKey;
    }
    mountElement.dataset.renderKey = realisticKey;
    releaseMountedMedia(mountElement);

    const className =
      activeMedia.type === 'video'
        ? 'pet-media-el pet-real-video'
        : 'pet-media-el pet-realistic-img';

    const el = createMediaElement(activeMedia, {
      className,
      loop: true,
      alt: profile.name,
      onError: () => {
        if (!activeMedia.fallbackSrc) {
          return;
        }
        mountElement.dataset.renderKey = `fallback|${activeMedia.fallbackSrc}`;
        const fallbackImg = createMediaElement(
          { type: 'image', src: activeMedia.fallbackSrc },
          {
            className: 'pet-media-el pet-realistic-img',
            alt: profile.name,
          }
        );
        releaseMountedMedia(mountElement);
        mountElement.appendChild(fallbackImg);
      },
    });

    mountElement.appendChild(el);
    return realisticKey;
  }

  /**
   * 在被抚摸的容器上生成一枚轻量化漂浮小爱心粒子，动画结束后自动回收 DOM 节点。
   *
   * @param {HTMLElement} containerElement - 粒子宿主容器
   * @param {number} [offsetX] - 相对容器 X 坐标
   * @param {number} [offsetY] - 相对容器 Y 坐标
   */
  function spawnHeartParticle(containerElement, offsetX, offsetY) {
    if (!containerElement) {
      return;
    }

    const heart = document.createElement('span');
    heart.className = 'pet-heart-particle';
    heart.textContent = Math.random() > 0.35 ? '🧡' : '✨';

    heart.style.left =
      typeof offsetX === 'number'
        ? `${offsetX}px`
        : `${32 + Math.round(Math.random() * 36)}%`;
    heart.style.top =
      typeof offsetY === 'number'
        ? `${offsetY}px`
        : `${22 + Math.round(Math.random() * 28)}%`;
    containerElement.appendChild(heart);

    window.setTimeout(() => {
      heart.remove();
    }, 950);
  }

  /**
   * 根据宠物种类返回一句暖心抚摸台词。
   *
   * @param {string} petId - 宠物 ID
   * @returns {string} 暖心短句
   */
  function pickInteractionLine(petId) {
    const profile = getPetProfile(petId);
    const lines = PET_INTERACTION_LINES[profile.species] || PET_INTERACTION_LINES.cat;
    return lines[Math.floor(Math.random() * lines.length)];
  }

  globalScope.PetRenderer = Object.freeze({
    PET_PROFILES,
    getPetProfile,
    releaseMountedMedia,
    renderPetInto,
    spawnHeartParticle,
    pickInteractionLine,
  });
})(window);
