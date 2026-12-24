/**
 * 运行时图表语义色板：直接从 documentElement 计算样式读取 CSS Design Tokens，
 * 避免在组件中硬编码 hex / rgba，并在浅/深主题切换时即时同源同步。
 */
export interface ChartPalette {
  series: [string, string, string, string]
  outLine: string
  outArea: string
  inLine: string
  inArea: string
  gridLine: string
  axisLine: string
  textMuted: string
  tooltipBg: string
  tooltipBorder: string
  tooltipText: string
}

const LIGHT_FALLBACK: ChartPalette = {
  series: ['#047857', '#1d4ed8', '#c2410c', '#6d28d9'],
  outLine: '#047857',
  outArea: 'rgba(4, 120, 87, 0.12)',
  inLine: '#1d4ed8',
  inArea: 'rgba(29, 78, 216, 0.10)',
  gridLine: 'rgba(15, 23, 42, 0.08)',
  axisLine: 'rgba(15, 23, 42, 0.16)',
  textMuted: '#475569',
  tooltipBg: '#ffffff',
  tooltipBorder: 'rgba(15, 23, 42, 0.14)',
  tooltipText: '#0f172a'
}

const DARK_FALLBACK: ChartPalette = {
  series: ['#34d399', '#60a5fa', '#fb923c', '#a78bfa'],
  outLine: '#34d399',
  outArea: 'rgba(52, 211, 153, 0.14)',
  inLine: '#60a5fa',
  inArea: 'rgba(96, 165, 250, 0.12)',
  gridLine: 'rgba(255, 255, 255, 0.08)',
  axisLine: 'rgba(255, 255, 255, 0.16)',
  textMuted: '#a1a1aa',
  tooltipBg: '#181c24',
  tooltipBorder: 'rgba(255, 255, 255, 0.16)',
  tooltipText: '#f8fafc'
}

function readVar(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = styles.getPropertyValue(name).trim()
  return value || fallback
}

export function getChartPalette(darkHint?: boolean): ChartPalette {
  const isDark = darkHint ?? (
    typeof document !== 'undefined'
      ? document.documentElement.classList.contains('dark') ||
        document.documentElement.getAttribute('data-theme') === 'dark'
      : false
  )
  const fb = isDark ? DARK_FALLBACK : LIGHT_FALLBACK
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return fb
  }
  const styles = getComputedStyle(document.documentElement)
  const c1 = readVar(styles, '--chart-1', fb.series[0])
  const c2 = readVar(styles, '--chart-2', fb.series[1])
  const c3 = readVar(styles, '--chart-3', fb.series[2])
  const c4 = readVar(styles, '--chart-4', fb.series[3])
  return {
    series: [c1, c2, c3, c4],
    outLine: c1,
    outArea: readVar(styles, '--chart-1-area', fb.outArea),
    inLine: c2,
    inArea: readVar(styles, '--chart-2-area', fb.inArea),
    gridLine: readVar(styles, '--chart-grid', fb.gridLine),
    axisLine: readVar(styles, '--chart-axis', fb.axisLine),
    textMuted: readVar(styles, '--chart-text', fb.textMuted),
    tooltipBg: readVar(styles, '--chart-tooltip-bg', fb.tooltipBg),
    tooltipBorder: readVar(styles, '--chart-tooltip-border', fb.tooltipBorder),
    tooltipText: readVar(styles, '--chart-tooltip-fg', fb.tooltipText)
  }
}
