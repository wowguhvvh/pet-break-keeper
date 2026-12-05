/** @file 集中管理主进程的 Windows 与 macOS 平台差异。 */
'use strict';

/** 为指定平台创建策略，不读取 Electron 状态，便于独立验证。 */
function createPlatformAdapter(platform = process.platform) {
  const isMac = platform === 'darwin';
  const isWindows = platform === 'win32';
  return {
    platform,
    /** 仅在 Windows 使用软件渲染。 */
    shouldDisableHardwareAcceleration() { return isWindows; },
    /** Windows 自启使用便携程序路径，macOS 使用应用登录项。 */
    getLoginItemOptions(autoLaunch, { env, execPath }) {
      const openAtLogin = Boolean(autoLaunch);
      return isMac ? { openAtLogin, openAsHidden: true }
        : { openAtLogin, path: env.PORTABLE_EXECUTABLE_FILE || execPath, args: ['--silent'] };
    },
    /** 区分显式静默、登录时启动与用户主动打开。 */
    shouldStartSilent({ argv, loginItemSettings }) {
      return argv.includes('--silent') || (isMac && Boolean(
        loginItemSettings?.wasOpenedAsHidden || loginItemSettings?.wasOpenedAtLogin
      ));
    },
    /** 比较完整编码后的页面地址，不解码路径或丢弃片段。 */
    matchesPageUrl(actualUrl, expectedUrl) {
      return isWindows ? actualUrl.toLowerCase() === expectedUrl.toLowerCase() : actualUrl === expectedUrl;
    },
    /** macOS 浮层覆盖屏幕，但不进入系统原生全屏空间，也不暴露在调度中心。 */
    getOverlayWindowOptions(baseOptions) {
      return isMac ? { ...baseOptions, fullscreenable: false, hiddenInMissionControl: true } : baseOptions;
    },
    /** 在浮层首次显示前启用跨桌面与全屏空间可见性，并跳过进程类型切换以防 Dock 闪烁。 */
    applyOverlayDisplayPolicies(win) {
      if (isMac) {
        win.setVisibleOnAllWorkspaces?.(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true,
        });
      }
    },
    /** 仅在 macOS 将应用切至前台并获取焦点，防止菜单栏唤起的面板藏在其他窗口后。 */
    focusApp(app) {
      if (isMac) app?.focus?.({ steal: true });
    },
    /** 有面板或无托盘入口时保留程序坞入口。 */
    syncDockVisibility(app, { hasDashboard, trayAvailable }) {
      if (!isMac || !app.dock) return;
      if (hasDashboard || !trayAvailable) return app.dock.show();
      app.dock.hide();
    },
    /** 使用系统角色提供标准应用、文件、编辑与窗口快捷键。 */
    buildApplicationMenuTemplate(appName) {
      return isMac ? [
        { role: 'appMenu', label: appName }, { role: 'fileMenu' },
        { role: 'editMenu' }, { role: 'windowMenu' },
      ] : null;
    },
    /** macOS 菜单栏只交给原生托盘菜单处理点击。 */
    useNativeTrayContextMenuOnly() { return isMac; },
  };
}

module.exports = { createPlatformAdapter };
