# GlareGuard

> **专门防没有夜间模式的老式暴白网站** — A lightweight, fail-safe Chrome extension (MV3) that softens blinding `#FFFFFF` legacy pages while leaving modern dark, tinted, and media-heavy sites completely untouched.

![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-blue) ![Zero Telemetry](https://img.shields.io/badge/Telemetry-None-brightgreen) ![License: MIT](https://img.shields.io/badge/License-MIT-yellow)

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
- **遇到白色自动降亮（Auto-dim white patches）**
  - 哪怕页面本身已是深色模式，也常常冒出刺眼的白底配图、白底二维码卡片或渐变白框。开启后（默认开启，默认降亮 `22%` 即 `brightness(0.78)`）：
    - 在深色 / 安全页面上，自动识别并柔和降亮**白底容器/白渐变卡片**（跳过带 `position: fixed` 子元素的大容器防止层级错乱）以及**白底配图 / 二维码图片**（基于 `32×32` 像素采样判断低饱和高亮比例与白边，跳过透明白字 Logo、深色截图与彩色风景照）；
    - 在 `Soft Dark` 转换页面上，仅对反色还原后的白底图片叠加 `brightness(f) invert(1) hue-rotate(180deg)`（严格将 `brightness` 置于 `invert` 前，数学上保证白色降亮而黑色仍保持 `#000000` 不发灰）；
    - 嵌套去重，不会对白框里的二维码图片二次降亮；使用 `IntersectionObserver` 懒检测，滚动零卡顿。
- **零闪白 & 超低开销**
  - `document_start` 阶段先用本地缓存（`pages` + 无冲突 `hosts` 先验，含 `CACHE_VERSION` 自动失效机制）进行预绘制，再用 `getComputedStyle`（不受 CSS `filter` 影响）复测，**绝不临时禁用样式表**，彻底消除 FOUC 闪烁。
  - 采样时遇到 `background-image: url(...)` 立即跳过而非穿透到隐藏的 `body { background: #fff }`，防止深色图库/摄影站在 `auto-dim` 接管前被误判为暴白老站。
  - 隐私说明：**零遥测、零外部服务器上报**（仅申请 `storage` 权限）。若页面内存在跨域白底图片且 `<canvas>` 被 CORS 标记污染，后台 `Service Worker` 会以 `credentials: 'omit'`、`cache: 'force-cache'`、`referrerPolicy: 'no-referrer'`、`redirect: 'error'` 且屏蔽内网/本地地址（SSRF 防护）的方式读取同一张已加载图片的亮度像素（单页最多 40 张，仅在开启 `Auto-dim white patches` 时触发）。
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
