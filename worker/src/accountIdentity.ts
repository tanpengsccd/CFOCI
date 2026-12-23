import { REGION_SHORT_CODES } from './oci/endpoints'

const regions: Record<string, [string, string, string]> = {
  'ap-tokyo-1': ['TYO', '东京', 'Tokyo'],
  'ap-osaka-1': ['OSA', '大阪', 'Osaka'],
  'ap-singapore-1': ['SIN', '新加坡', 'Singapore'],
  'ap-seoul-1': ['ICN', '首尔', 'Seoul'],
  'ap-chuncheon-1': ['YNY', '春川', 'Chuncheon'],
  'ap-sydney-1': ['SYD', '悉尼', 'Sydney'],
  'ap-melbourne-1': ['MEL', '墨尔本', 'Melbourne'],
  'ap-mumbai-1': ['BOM', '孟买', 'Mumbai'],
  'ap-hyderabad-1': ['HYD', '海得拉巴', 'Hyderabad'],
  'us-phoenix-1': ['PHX', '凤凰城', 'Phoenix'],
  'us-ashburn-1': ['IAD', '阿什本', 'Ashburn'],
  'us-sanjose-1': ['SJC', '圣何塞', 'San Jose'],
  'us-chicago-1': ['ORD', '芝加哥', 'Chicago'],
  'ca-toronto-1': ['YYZ', '多伦多', 'Toronto'],
  'ca-montreal-1': ['YUL', '蒙特利尔', 'Montreal'],
  'eu-frankfurt-1': ['FRA', '法兰克福', 'Frankfurt'],
  'eu-amsterdam-1': ['AMS', '阿姆斯特丹', 'Amsterdam'],
  'eu-zurich-1': ['ZRH', '苏黎世', 'Zurich'],
  'eu-marseille-1': ['MRS', '马赛', 'Marseille'],
  'eu-paris-1': ['CDG', '巴黎', 'Paris'],
  'eu-milan-1': ['LIN', '米兰', 'Milan'],
  'eu-madrid-1': ['MAD', '马德里', 'Madrid'],
  'eu-stockholm-1': ['ARN', '斯德哥尔摩', 'Stockholm'],
  'uk-london-1': ['LHR', '伦敦', 'London'],
  'uk-cardiff-1': ['CWL', '加的夫', 'Cardiff'],
  'sa-santiago-1': ['SCL', '圣地亚哥', 'Santiago'],
  'sa-saopaulo-1': ['GRU', '圣保罗', 'São Paulo'],
  'sa-vinhedo-1': ['VCP', '维涅杜', 'Vinhedo'],
  'sa-bogota-1': ['BOG', '波哥大', 'Bogotá'],
  'me-dubai-1': ['DXB', '迪拜', 'Dubai'],
  'me-jeddah-1': ['JED', '吉达', 'Jeddah'],
  'il-jerusalem-1': ['MTZ', '耶路撒冷', 'Jerusalem'],
  'af-johannesburg-1': ['JNB', '约翰内斯堡', 'Johannesburg'],
  'mx-queretaro-1': ['QRO', '克雷塔罗', 'Querétaro'],
  'mx-monterrey-1': ['MTY', '蒙特雷', 'Monterrey'],
}

function profile(name: string) {
  return name.trim().toUpperCase() === 'DEFAULT' ? '' : name.trim()
}

export function suggestAlias(name: string, region: string, lang: string) {
  return profile(name) || regions[region.trim().toLowerCase()]?.[lang === 'en' ? 2 : 1] || region.trim()
}

export function suggestAccountCode(name: string, region = '', existingCodes: Iterable<string> = []): string {
  const raw = region.trim().toLowerCase()
  const key = Object.hasOwn(REGION_SHORT_CODES, raw) ? REGION_SHORT_CODES[raw]! : raw
  const parts = key.split('-')
  const city = (parts[1] || parts[0] || '').replace(/[^a-z]/g, '').slice(0, 3).toUpperCase()
  const fallback = profile(name).replace(/[^a-z0-9]/gi, '').slice(0, 4).toUpperCase()
  const base = regions[key]?.[0] || (city.length >= 2 ? city : fallback.length >= 2 ? fallback : 'OCI')
  const taken = new Set(Array.from(existingCodes, code => code.trim().toUpperCase()))
  if (!taken.has(base)) return base
  for (let i = 2; i <= 9999; i++) {
    const code = base.slice(0, 4 - String(i).length) + i
    if (!taken.has(code)) return code
  }
  for (let i = 0; i < 36 ** 4; i++) {
    const code = i.toString(36).toUpperCase().padStart(4, '0')
    if (!taken.has(code)) return code
  }
  throw new Error('Account code space exhausted')
}
