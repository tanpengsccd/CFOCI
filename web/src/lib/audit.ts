/**
 * 审计日志的显示规则。总览的「最近操作」与设置里的审计日志共用。
 *
 * 以前两页各写一份动作名对照表，新加的动作往往只登记了一边，另一边就显示成
 * account_check_auto 这样的原始键名。动作名统一登记在 i18n/messages/enums.ts。
 */
import { t } from '@/i18n'

/** 动作名按当前语言显示。未登记的动作原样显示，不至于变成空白。 */
export function actionLabel(action: string): string {
  return t.enums.audit[action] ?? (action.startsWith('instance_bulk_') ? t.enums.auditBulk : action)
}

/** 审计操作者来源标签（session / api_token / oauth / tgbot）。 */
export function actorKindLabel(kind?: string): string {
  const key = (kind || '').trim()
  if (!key) return ''
  return t.enums.actorKind[key] ?? key
}

/**
 * 系统自己做的例行动作。审计日志里照常保留，但不进总览的「最近操作」——
 * 每个账号几小时一次的凭据复查会把用户真正做过的事挤出那 8 条。
 */
const ROUTINE = new Set(['account_check_auto'])
export const isRoutineAction = (action: string) => ROUTINE.has(action)

/**
 * 操作对象的显示文本。OCID 只留尾巴：一整串既挤坏布局，也不该原样摆在总览上
 * （旧版本把控制台连接的 OCID 当作对象记了下来，这里一并兜住）。
 */
export function auditTarget(target: string): string {
  if (/^ocid1\./.test(target)) return 'ocid1…' + target.slice(-6)
  return target
}

function formatAuditToken(token: string): string {
  const direct = t.enums.auditDetail[token]
  if (direct) return direct
  const eq = token.indexOf('=')
  if (eq > 0 && eq < token.length - 1) {
    const key = token.slice(0, eq).trim()
    const val = token.slice(eq + 1).trim()
    const keyLabel = t.enums.auditDetailKey[key]
    if (keyLabel) {
      const valLabel = t.enums.auditDetailVal[val] ?? val
      return `${keyLabel}${t.enums.auditKvSep}${valLabel}`
    }
  }
  return token
}

/**
 * 审计详情列的本地化格式化：将后端结构化标识（如 endpoint / inline / rate_limited /
 * role=admin,disabled=true / kind=oauth / rotated_from=xxx scope=full）
 * 映射为清晰易读的中英文文案，避免原始下划线键直接暴露在窄列中。
 */
export function auditDetail(detail: string): string {
  const raw = detail.trim()
  if (!raw) return '—'
  const direct = t.enums.auditDetail[raw]
  if (direct) return direct
  if (raw.includes(',') && !raw.includes(' -> ')) {
    const parts = raw.split(',').map(part => formatAuditToken(part.trim())).filter(Boolean)
    if (parts.length > 0) return parts.join(' · ')
  }
  if (/^[a-zA-Z0-9_]+=\S+(?:\s+[a-zA-Z0-9_]+=\S+)*$/.test(raw)) {
    const parts = raw.split(/\s+/).map(part => formatAuditToken(part.trim())).filter(Boolean)
    if (parts.length > 0) return parts.join(' · ')
  }
  if (raw.includes('=')) {
    return formatAuditToken(raw)
  }
  return raw
}
