[← 返回首页 README](../README.md)

# CFOCI 前端工程（`web/`）

使用 Node.js 22、Vue 3、TypeScript、Vite 和 Tailwind CSS v4。构建产物写入仓库根目录 dist，供 Workers Assets 与 Docker 共用。详见 [Vite 配置](vite.config.ts)。

## 常用开发与验证命令

[前端开发服务](http://localhost:5173)默认将 API 请求代理到[本地 Worker](http://127.0.0.1:8787)。

```bash
cd web

# 安装依赖
npm ci

# 启动本地开发服务
npm run dev

# TypeScript 类型检查
npm run typecheck

# 前端单元测试
npm test

# 构建生产产物（输出至 ../dist/）
npm run build

# Playwright 端到端冒烟测试（先按根目录 AGENTS.md 启动隔离服务）
E2E_BASE_URL=http://127.0.0.1:18112 npm run test:e2e
```

## 核心目录结构

- `src/styles/`：语义颜色 Token（三态深浅主题与 Dark Reader 官方双态锁）及基础 `@layer base` 样式。
- `src/lib/`：单源三级导航与 `⌘K` 路由注册表（`navigation.ts`）、DTO 适配器（`adapt.ts`）、脱敏工具（`mask.ts`）、列宽持久化与 Wave 2–6 核心业务纯函数。
- `src/api/`：与 [Worker 路由](../worker/src/routes/) 严格对齐的 HTTP 客户端、SSE 事件流与 DTO 类型定义。
- `src/store/`：全局响应状态、二级验密队列（`secondaryAuth.ts`）与底部撤回/提示统一协调栈（`bottomStack.ts`）。
- `src/components/cfsmx/`：全站复用的 `LockedControlGuard`、`CollapsibleSection`、`OverlayDrawer`、`SegmentedControl`、`DependencyChips`、`FieldHelpTip`、`DangerConfirmModal` 等核心控件。
- `src/views/` 与 `src/views/drawers/`：各业务主视图与单层右侧详情抽屉。
- `e2e/`：Playwright 真机多视口与浅深主题回归冒烟套件。

## 工程红线

- **零外部 CDN 与零 Base64 字体**：可变字体通过 `@fontsource-variable/geist` 与 `@fontsource-variable/jetbrains-mono` 自托管打包为本地 `.woff2`，CI 自动拦截任何外链字体/CDN 与 `data:font/woff`。
- **同步静态产物**：修改 `web/src/` 后须运行 `npm run build` 更新 `../dist/`；完整工程规范见 [AGENTS.md](../AGENTS.md) 与 [架构与安全白皮书](../docs/ARCHITECTURE.md)。
