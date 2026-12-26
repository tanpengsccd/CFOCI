---
name: 'CF-Suite Emerald Gen-2'
description: '多账号云运维与高密度监控的共享设计系统，覆盖浅色与深色模式，并与 Google Stitch 全局设计系统 Verdant Core 对齐。'
title: 'CF-Suite Emerald Gen-2 v1.3.0 · Aligned with Google Stitch Global Design System: Verdant Core (assets/4131425679880826882)'
version: 1.3.0
globalDesignSystem:
  name: 'Verdant Core'
  assetId: 'assets/4131425679880826882'
colors:
  primary: '#047857'
  on-primary: '#ffffff'
  primary-hover: '#065f46'
  primary-dark: '#10b981'
  on-primary-dark: '#04241a'
  secondary: '#526071'
  accent: '#eef7f3'
  on-accent: '#065f46'
  accent-dark: '#0f2922'
  on-accent-dark: '#6ee7b7'
  neutral: '#fbfcfd'
  surface: '#ffffff'
  on-surface: '#0b0e14'
  on-surface-variant: '#526071'
  surface-dim: '#eef0f4'
  surface-container: '#eef0f4'
  background: '#fbfcfd'
  background-dark: '#090c12'
  surface-dark: '#121720'
  popover-dark: '#161c27'
  text-primary: '#0b0e14'
  text-primary-dark: '#f4f6f9'
  text-secondary: '#526071'
  text-secondary-dark: '#94a3b8'
  text-muted: '#526071'
  border: '#e2e5eb'
  border-dark: '#222936'
  border-control: '#828fa1'
  border-control-dark: '#5c6c84'
  outline: '#e2e5eb'
  border-subtle: '#eef0f4'
  border-subtle-dark: '#1c2330'
  error: '#cd1526'
  error-hover: '#b00007'
  error-dark: '#ff6362'
  error-hover-dark: '#ff7c77'
  warning: '#92400e'
  warning-soft: '#fef3c7'
  warning-dark: '#fbbf24'
  warning-soft-dark: '#2d210a'
  success: '#047857'
  success-soft: '#ecfdf5'
  success-dark: '#10b981'
  success-soft-dark: '#0e2c23'
  info: '#0369a1'
  info-soft: '#eff6ff'
  info-dark: '#38bdf8'
  info-soft-dark: '#0f2233'
typography:
  display-lg:
    fontFamily: 'Geist'
    fontSize: 48px
    fontWeight: 700
    lineHeight: 1.2
  headline-lg:
    fontFamily: 'Geist'
    fontSize: 32px
    fontWeight: 700
    lineHeight: 1.25
  headline-md:
    fontFamily: 'Geist'
    fontSize: 28px
    fontWeight: 600
    lineHeight: 1.25
  headline-sm:
    fontFamily: 'Geist'
    fontSize: 24px
    fontWeight: 600
    lineHeight: 1.3
  title-lg:
    fontFamily: 'Geist'
    fontSize: 20px
    fontWeight: 600
    lineHeight: 1.3
  body-md:
    fontFamily: 'Geist'
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.5
  body-sm:
    fontFamily: 'Geist'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
  label-sm:
    fontFamily: 'Geist'
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.5
  mono-sm:
    fontFamily: 'JetBrains Mono'
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.5
rounded:
  sm: 6px
  DEFAULT: 8px
  md: 8px
  lg: 12px
  xl: 16px
  full: 9999px
spacing:
  unit: 8px
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
---

# CF-Suite Emerald Gen-2 v1.3.0 · Aligned with Google Stitch Global Design System: Verdant Core (`assets/4131425679880826882`)

## Overview

面向多账号云运维与高密度监控。账号是工作台的首要分组，实例可切换为平铺表。浅色与深色共用上述语义色、间距和字号，并与 Google Stitch 全局共享设计系统 `Verdant Core`（`assets/4131425679880826882`）保持单一语义映射。

## Verdant Core Token Mapping (Light & Dark)

| 语义角色 | Stitch `Verdant Core` 角色 | 浅色 Token（Light） | 深色 Token（Dark） | 对比度与约束 |
| :--- | :--- | :--- | :--- | :--- |
| 画布背景 | `background` / `background-dark` | `--background: #fbfcfd` | `--background: #090c12` | 冷白/曜石蓝灰，禁用纯黑 `#000000` |
| 主卡片表面 | `surface` / `surface-dark` | `--card: #ffffff` | `--card: #121720` | 与画布保持明确阶梯与 `1px` 边框 |
| 浮层/弹出面 | `surface-container-lowest` / `popover-dark` | `--popover: #ffffff` | `--popover: #161c27` | 浅色配双层柔和投影，深色逐级提亮 |
| 主强调与主按钮 | `primary-container` / `primary-dark` | `--primary: #047857` / `--primary-foreground: #ffffff` | `--primary: #10b981` / `--primary-foreground: #04241a` | 浅色 `5.48:1`、深色 `6.51:1`，全屏至多 1 个实心 Primary |
| 轻翡翠选中面 | `accent` / `on-accent` | `--accent-surface: #eef7f3` / `--accent-foreground: #065f46` | `--accent-surface: #0f2922` / `--accent-foreground: #6ee7b7` | 用于激活导航、分段选中与温和高亮 |
| 控件边框 | `border-control` / `border-control-dark` | `--border-control: #828fa1` | `--border-control: #5c6c84` | 四面均 ≥ `3.2:1` 非文本对比度 |
| 状态四态色 | `success` / `warning` / `error` / `info` | `#047857` / `#92400e` / `#cd1526` / `#0369a1` | `#10b981` / `#fbbf24` / `#ff6362` / `#38bdf8` | 成对声明浅/深软底，429 冷却使用琥珀警告而非报错红 |

## Colors

- 浅色画布用冷白色，顶部中央叠加轻微翠绿径向光。卡片白底，主按钮深翠绿配白字。
- 深色画布用深蓝灰，卡片和浮层逐级提亮。主按钮薄荷绿配深墨字。避免纯黑背景与紫色霓虹。
- 正文与提示对比度至少 4.5∶1，控件边界至少 3∶1。状态同时提供文字或图标。

## Typography

界面用 Geist，中文依次回退 PingFang SC、Hiragino Sans GB、Microsoft YaHei。业务文字及字段下常驻提示至少 12px。IP、OCID、端口、CIDR、容量、令牌及时间用 JetBrains Mono，数值启用 tabular-nums。

## Layout

- 使用单轴可折叠左侧层级导航和吸顶磨砂页头。筛选与导航状态写入 URL，顶栏提供全局隐私遮罩。
- 多项分组、指标概览、账号卡和表单分区均支持 CSS Grid 从 0fr 到 1fr 平滑折叠，尊重减少动态效果偏好。标题栏保留 Tabler 折叠图标与单行摘要。
- 表头吸顶，磨砂底足够不透明，底部分隔线清晰，标题不折行。每个数据列提供可拖动的垂直分隔柄，双击复位，持久化列宽。
- 实例名称与区域、状态、规格、磁盘与 VPU、IP、月出站及端口对齐同一组固定网格列。数值右对齐，操作列靠右固定且不折行。窄屏改为摘要卡。
- 长表的上下分页栏分别固定在滚动视口两端，与表体留 8px，使用磨砂底与柔和阴影。

## `1024–1439px` 笔记本顶栏零碰撞多段收敛规范

为彻底消除侧栏展开（`224px`）时跨越 `1023→1024px` 产生的布局悬崖以及多账号/加载中胶囊引发的兄弟碰撞与右侧裁切，顶栏必须遵循以下阶梯收敛标准：

- **容器与防穿刺红线**：`.top` 全视口裁剪溢流；`.top__crumbs`、`.top__filter-wrap` 与 `.top__control` 必须同时声明 `min-width: 0; overflow: hidden;`；末级面包屑与搜索标签统一单行省略，绝不允许溢出穿刺相邻按钮或覆盖放大镜图标。
- **内置计数角标零外溢**：后台作业按钮（`.top__jobs`）采用自包含胶囊结构，计数徽标（`.top__jobs-badge`）作为行内子元素置于按钮边框内部，严禁使用负偏移绝对定位外溢穿刺。
- **账号色点封顶**：`.top__dots` 严格最多渲染 `3` 个身份色点，超出部分统一折叠为等宽 `+N` 溢出胶囊，防止 10+ 账号撑爆顶栏。
- **搜索胶囊弹性收敛**：`.top__search` 使用 `min-width: 0; flex: 0 1 220px;` 且放大镜图标 `flex: 0 0 auto` 永不挤压；中屏 `1024–1279px` 收缩至 `140–176px` 并隐藏 `⌘K` 后缀，保证放大镜与核心占位符清晰可见。
- **六段响应式阶梯断点**：
  1. `>= 1400px`：完整面包屑 + `后台作业` 文字与内置角标 + `220px` 搜索（含 `⌘K`）+ 账号/区域胶囊 + 隐私/主题/语言/头像。
  2. `1200–1399px`：收敛 `gap` 与内边距，隐藏 `.top__jobs-label`，搜索弹性收至 `160–180px`（`<= 1279px` 隐藏 `⌘K` 与根级 `CFOCI /`）。
  3. `1024–1199px`：语言按钮收纳至用户菜单，隐藏分隔线与次要文字标签（`<= 1119px` 进一步隐藏中段面包屑），搜索保持 `140–160px` 清晰可读，确保侧栏展开 + `加载中` 开启时所有控件 `0px` 重叠、`0px` 右裁、最小间距 `>= 6px`。
  4. `768–1023px`：侧栏转抽屉并呈现 `44×44px` 菜单与触控目标，隐藏 `⌘K` 与中上级面包屑（`<= 899px` 隐藏色点群保留清晰筛选文案）。
  5. `640–767px`：搜索收敛为 `44×44px` 图标按钮，保持 `>= 6px` 控件间距与右侧零裁切。
  6. `< 640px`：合并账号与区域筛选至单一漏斗弹层，将后台作业/隐私/主题/语言收纳进用户菜单，加载指示器收敛为 `16px` 脉动圆点，保留 `44×44px` 移动端触控热区。

## 容量雷达 `01 → 02` 依赖脊柱与账号×订阅区平铺矩阵规范

对齐设计稿 `.stitch/designs/v3-06-capacity-radar.png`（画面 ID `326c1149c20c4477aca15ade359261b5`）：

- **精简单行说明与推送状态条**：页头下仅保留单行克制提示条 + 可展开 CSS Grid `0fr → 1fr`「更多说明」，右侧常驻通知渠道状态引导芯片（未开启推送时温和提示直达订阅页）。
- **垂直依赖脊柱（`01 → 02`）**：上游「`01` 立即探测 · 账号 × 订阅区域平铺矩阵」与下游「`02` 持续监控 · 下游订阅列表」以左侧编号徽标与纵向连接脊柱表达因果流向，双大区均支持平滑折叠且折叠头常驻实时计数摘要（账号/订阅区数、有容量数、429 冷却数、监控项数）。
- **取消下拉盲选 · 2 列平铺矩阵**：一屏直接平铺全部已启用账号 × 已订阅区域卡片（桌面 2 列网格、窄屏 1 列）；每张卡片带左侧账号身份色条、`<AccountChip>` 短代号 + 别名、`Home` 主区域标签、等宽区域代码、L1 缓存新鲜度与单飞防重「立即探测」按钮。
- **AD 行内闭环与 429 降级**：卡片内联列出全部 `AD-1 / AD-2 / AD-3` 状态胶囊（`有容量` / `无余量` / `未探测` / 醒目琥珀色 `429 冷却 Xs · 沿用缓存`），支持行内一键「+ 加入监控」「已监控」与「去抢机」（自动带入账号、区域、AD 与规格）。触发 `429` 时保留既有缓存数据并以绝对时间戳倒计时，严禁误标账号异常。
- **限速保护与预算守卫**：页内唯一实心 Primary 按钮为「串行探测全部」（附 `并发 ≤ 2 · 防 429` 提示、实时进度条与随时「停止」中断，逐区间隔 `>= 1.2s` 严守 OCI 限速与 Workers Free 50 子请求预算）。

## 大容器平滑折叠与表单 `36px` 统一基线规范

- **统一平滑折叠原语**：所有被依赖大容器与多子项区块统一使用 CSS Grid `grid-template-rows: 0fr → 1fr`（`cubic-bezier(0.23, 1, 0.32, 1)`，展开 `240ms` / 收起 `180ms`），收起态附加 `inert` 阻断焦点穿透，容器外框采用 `overflow: clip; background-clip: padding-box;` 防止四角漏色，并完整适配 `prefers-reduced-motion: reduce` 与 `html[data-motion='reduced']`。
- **同行表单 `36px` 齐平基线**：单行工具栏与规格参数区全部控件（分段切换、数字输入、筛选搜索、主操作按钮）严格对齐同一水平底线，所有字段保留等高顶部标签行（`20px`）与统一 `36px` 控件高度（`0px` 阶梯错位）；严禁分段控件施加 `self-start` 破坏父级 `align-items: flex-end`，严禁在 `w-fit` 包装器内叠加百分比固有宽导致按钮在宽屏掉行。
- **不兼容参数隐藏清脏值**：切换至固定规格（如 `E2.1.Micro (AMD)`）时直接隐藏 OCPU / 内存输入并展示固定规格胶囊，提交时不传递无效 `ShapeConfig` 字段。
- **Scoped CSS 安全红线**：Vue `<style scoped>` 块内严禁编写 `:global(...) .child` 后代选择器；任何暗色主题或减弱动效覆盖须独立写入非 scoped `<style>` 并携带明确组件语义类前缀。

## Components

- 每屏最多一个实心主按钮。SegmentedControl 选中项用抬升卡片底。能放入一行的 2–6 个短选项用 Radio 或分段控件。
- 复用居中 ModalDialog 与统一浮层栈，禁用侧抽屉。依赖未就绪时用 LockedControlGuard 说明解锁路径并阻断键盘操作。图标仅用 Tabler SVG（零裸 Unicode 符号图标）。
- 实例防火墙弹窗顶部突出「放行全部 IP（0.0.0.0/0）、全部协议、全部端口」。展示高危标识和共享影响，结构化二次确认后按全局延迟允许撤回（默认 10 秒），提交校验 ETag。
- 抢机允许同配置并行与历史复用。目标台数为 1–20，持续显示已建与目标数。同名按首台原名、后续 -2、-3 递增，支持「再抢一台同配置」。
