---
name: 'CF-Suite Emerald Gen-2'
description: '多账号云运维与高密度监控的共享设计系统，覆盖浅色与深色模式。'
title: 'CF-Suite Emerald Gen-2'
version: 1.2.0
colors:
  primary: '#047857'
  on-primary: '#ffffff'
  primary-hover: '#065f46'
  primary-dark: '#10b981'
  on-primary-dark: '#04241a'
  secondary: '#526071'
  accent: '#eef7f3'
  on-accent: '#065f46'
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
  text-muted: '#526071'
  border: '#e2e5eb'
  border-dark: '#222936'
  border-control: '#8b97a8'
  border-control-dark: '#536278'
  outline: '#e2e5eb'
  border-subtle: '#eef0f4'
  error: '#cd1526'
  error-hover: '#b00007'
  error-dark: '#ff6362'
  error-hover-dark: '#ff7c77'
  warning: '#92400e'
  warning-dark: '#fbbf24'
  success: '#047857'
  info: '#027dbc'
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
  sm: 4px
  DEFAULT: 8px
  md: 8px
  lg: 10px
  xl: 12px
  full: 9999px
spacing:
  unit: 8px
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
---

# CF-Suite Emerald Gen-2

## Overview

面向多账号云运维与高密度监控。账号是工作台的首要分组，实例可切换为平铺表。浅色与深色共用上述语义色、间距和字号。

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

## Components

- 每屏最多一个实心主按钮。SegmentedControl 选中项用抬升卡片底。能放入一行的 2–6 个短选项用 Radio 或分段控件。
- 复用居中 ModalDialog 与统一浮层栈，禁用侧抽屉。依赖未就绪时用 LockedControlGuard 说明解锁路径并阻断键盘操作。图标仅用 Tabler SVG。
- 实例防火墙弹窗顶部突出「放行全部 IP（0.0.0.0/0）、全部协议、全部端口」。展示高危标识和共享影响，结构化二次确认后按全局延迟允许撤回（默认 10 秒），提交校验 ETag。
- 抢机允许同配置并行与历史复用。目标台数为 1–20，持续显示已建与目标数。同名按首台原名、后续 -2、-3 递增，支持「再抢一台同配置」。
