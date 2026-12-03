# 内置萌宠视觉素材说明

- **内置写实动态透明视频（`petStyle: "realistic"`，自动随机轮换出场）**：
  - `real-black-cat-walk.webm`：基于 Wikimedia Commons **CC0（公共领域）** 1080p 实拍视频 `Black Cat walking.webm`，经本地 RTX 4060 GPU `briaai/RMBG-1.4` 发丝级抠图与去绿边净化制成。
  - `real-corgi-peek.webm`：基于 Wikimedia Commons **CC BY-SA 4.0** 1080p 实拍视频 `Pembroke Welsh Corgi - Chiba Japan - 2025 Feb 3.webm` 局部高像素裁切后经 `RMBG-1.4` 精抠制成。
  - `real-shiba-walk.webm`：基于 Wikimedia Commons **CC BY 4.0** 2.8K 实拍视频 `Shinshushibainu - kamagawa - 2025 7 31.webm` 局部高像素裁切后经 `RMBG-1.4` 精抠与去草影净化制成。
  - `real-dog-wag.webm`：基于 Wikimedia Commons **CC BY-SA 4.0**（作者 Liannadavis）720p 近景实拍视频 `Dog wagging tail.webm` 经 `RMBG-1.4` 发丝级精抠制成。
- **附带纯绿幕测试样本（`samples/`）**：
  - `示例_近景黑猫走步_纯绿幕.mp4`、`示例_近景摇尾小狗_纯绿幕.mp4`：由上述开源协议合规视频精抠后合成标准 `#00FF00` 绿幕背景，供体验 `tools\转换绿幕视频为透明萌宠.bat` 一键转透明与“两段自定义”导入流程。
- **内置写实多姿态透明静态图（`petStyle: "realistic"`）**：
  - `golden-puppy-awake.webp`、`golden-puppy-wave.webp`、`golden-puppy-rest.webp`、`orange-cat-awake.webp`、`orange-cat-sleep.webp`
  - 整理自 [PNGimg](https://pngimg.com/) 公开免费透明通道图库（供个人及非商业用途使用），经本项目裁切去边并转为高画质透明 WebP（体积缩减 82%）。
- **两段式自定义素材（`petStyle: "custom"`）**：支持用户分别导入本地出场与趴睡动画（`.webm` / `.mp4` / `.gif` / `.png` / `.webp`），并附带 `tools/转换绿幕视频为透明萌宠.bat` 一键转换本地绿幕视频。
- 本项目**不包含**原仓库 `zokuzoku/cat-gatekeeper` 中受版权保留限制的任何视频或品牌图标素材。
