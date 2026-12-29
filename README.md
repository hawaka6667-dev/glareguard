# GlareGuard

> **专门防没有夜间模式的老式暴白网站** — A lightweight, fail-safe Chrome extension (MV3) that softens blinding `#FFFFFF` legacy pages while leaving modern dark, tinted, and media-heavy sites completely untouched.

![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-blue) ![Zero Network](https://img.shields.io/badge/Telemetry-Zero%20Network%20Calls-brightgreen) ![License: MIT](https://img.shields.io/badge/License-MIT-yellow)

## 为什么做这个？ (Why GlareGuard?)

很多通用深色模式扩展（例如 DisplayDial Dark、激进的反色插件）有两个通病：

1. **误伤正常网站**：只要页面背景不够暗，就强行反色或覆写，导致原本舒适的灰底、莫兰迪色、媒体/画布应用、甚至自带深色模式的现代网站出现发灰、色偏或闪烁。
2. **过度复杂与黑盒开销**：把定时曲线、OS 主题跟随、站点覆盖和“隐藏的夜间强制开启”搅在一起，点一个预设甚至会静默覆盖当前站点设置；还有些扩展会频繁跑 `elementsFromPoint` + 远程抓图猜图标，在轻量 CPU 上明显掉帧。

**GlareGuard** 反其道而行之：**默认保守、零误伤优先**。它只瞄准一件事——**没有夜间模式、大面积刺眼纯白（低饱和高亮度）底色 + 深色文字的老式网站设计**。

## 核心设计 (How It Works)

- **Fail-safe 暴白检测器** (`src/shared/core.js`)
  - 只有同时满足以下条件，才判定为 `glare`（暴白老站）并介入处理：
    - 页面未声明 `darkreader-lock`、`color-scheme: dark` 或深色主题属性（`data-theme="dark"`、`class="dark"` 等）；
    - 正文不是浅色文字，且不是视频 / Canvas 主导的媒体应用（`mediaCoverage < 55%`）；
    - 15 点视口采样中，Alpha 合成后的真实背景 **WCAG 相对亮度中位数 ≥ 阈值**（默认 `0.78`），**≥ 55%** 的采样点处于高亮度区，且高亮度区域为**低饱和度中性白/近白**（`lowSatFraction ≥ 45%`）。
  - 任何**不确定 / 检测不到 / 灰底 / 彩色底 / 已有深色主题**的页面一律判定为 `safe`，**原样放行**。
- **两种护眼处理样式**
  - `Soft Dark`（默认）：基于 Material Dark 思路的柔和反色（`#FFFFFF` → 柔和深灰而非死黑），配合 `color-scheme: dark` 同步滚动条与表单控件，精确反向还原图片 / 视频 / Canvas / SVG `<image>` / `iframe` / 已是深色背景的 `<pre><code>` 代码块。
  - `Warm Dim`：不反色，只做温暖降亮处理，适合对排版或图表色彩高度敏感的老旧文档站。
- **零闪白 & 超低开销**
  - `document_start` 阶段先用本地缓存（`pages` + 无冲突 `hosts` 先验）进行预绘制，再用 `getComputedStyle`（不受 CSS `filter` 影响）复测，**绝不临时禁用样式表**，彻底消除 FOUC 闪烁。
  - 不使用 `subtree: true` 的全局 `MutationObserver`，只监听 `<html>` 主题属性变化。
  - **零遥测、零远程请求、零额外权限**（仅 `storage`）。
- **直观可控的弹窗**
  - 顶部直接展示当前站点、命中状态及判定原因（如 `Blinding white glare · legacy-glare` / `Native dark theme · declared-dark`）与实时采样指标（背景亮度、文字亮度、高亮占比、低饱和占比、媒体覆盖率）。
  - 一键切换当前站点：`Auto` / `Off` / `Dark` / `Dim`。
  - 策略清晰无暗箱：`Always`（始终防暴白）/ `OS Dark`（仅系统深色时防暴白）/ `Schedule`（自定义时段）。

## 安装方式 (Install Unpacked in Chrome)

1. 克隆或下载本仓库到本地目录：
   ```bash
   git clone https://github.com/hawaka6667-dev/glareguard.git
   ```
2. 打开 Chrome 地址栏，访问 `chrome://extensions/`。
3. 开启右上角的 **开发者模式 (Developer mode)**。
4. 点击 **加载已解压的扩展程序 (Load unpacked)**，选择仓库根目录（包含 `manifest.json` 的目录）。

## 快捷键 (Shortcuts)

| 快捷键 | 功能 |
| :--- | :--- |
| `Alt + Shift + D` | 全局开 / 关 GlareGuard |
| `Alt + Shift + S` | 循环切换当前站点：`Auto` → `Off` → `Dark` |
| `Alt + Shift + M` | 切换样式：`Soft Dark` ↔ `Warm Dim` |

你可以在 `chrome://extensions/shortcuts` 中自定义快捷键。

## 目录结构

```text
glareguard/
├── manifest.json           # Chrome MV3 清单（仅申请 storage 权限）
├── icons/                  # 16 / 32 / 48 / 128 扩展图标
├── src/
│   ├── background.js       # 轻量化 Service Worker（角标与快捷键）
│   ├── content.js          # 15 点采样、零闪白预绘制、属性监听
│   ├── shared/
│   │   └── core.js         # 纯函数：色彩合成、WCAG 亮度、防误伤分类器、CSS 生成
│   └── popup/
│       ├── index.html      # 简洁深色弹窗 UI
│       └── popup.js        # 交互与实时诊断指标展示
└── test/
    └── core.test.js        # Node.js 内置 assert 单元测试
```

## 运行测试

```bash
node test/core.test.js
```

## License

MIT — see [LICENSE](LICENSE).
