/**
 * OCI 服务定义与区域端点解析（100% 对齐 internal/ociclient/region.go）。
 */

export interface OciService {
  readonly host: string;
  readonly version: string;
  /** 是否需要 .oci. 中缀，例如 limits.{region}.oci.oraclecloud.com */
  readonly ociInfix?: boolean;
}

export const OCI_SERVICES = {
  identity: { host: 'identity', version: '20160918' } as OciService,
  core: { host: 'iaas', version: '20160918' } as OciService,
  limits: { host: 'limits', version: '20190729', ociInfix: true } as OciService,
  monitoring: { host: 'telemetry', version: '20180401' } as OciService,
  organizations: { host: 'organizations', version: '20230401', ociInfix: true } as OciService,
  usage: { host: 'usageapi', version: '20200107', ociInfix: true } as OciService,
  audit: { host: 'audit', version: '20190901' } as OciService,
  /** 实测确认官方域名：network-load-balancer-api.{region}.oci.oraclecloud.com */
  nlb: { host: 'network-load-balancer-api', version: '20200501', ociInfix: true } as OciService,
} as const;

export const REGION_SHORT_CODES: Readonly<Record<string, string>> = {
  iad: 'us-ashburn-1',
  phx: 'us-phoenix-1',
  sjc: 'us-sanjose-1',
  ord: 'us-chicago-1',
  yyz: 'ca-toronto-1',
  yul: 'ca-montreal-1',
  gru: 'sa-saopaulo-1',
  scl: 'sa-santiago-1',
  vcp: 'sa-vinhedo-1',
  bog: 'sa-bogota-1',
  vap: 'sa-valparaiso-1',
  fra: 'eu-frankfurt-1',
  zrh: 'eu-zurich-1',
  ams: 'eu-amsterdam-1',
  mrs: 'eu-marseille-1',
  cdg: 'eu-paris-1',
  mad: 'eu-madrid-1',
  lin: 'eu-milan-1',
  arn: 'eu-stockholm-1',
  lhr: 'uk-london-1',
  cwl: 'uk-cardiff-1',
  nrt: 'ap-tokyo-1',
  kix: 'ap-osaka-1',
  icn: 'ap-seoul-1',
  syd: 'ap-sydney-1',
  mel: 'ap-melbourne-1',
  bom: 'ap-mumbai-1',
  hyd: 'ap-hyderabad-1',
  sin: 'ap-singapore-1',
  jed: 'me-jeddah-1',
  dxb: 'me-dubai-1',
  auh: 'me-abudhabi-1',
  ruh: 'me-riyadh-1',
  jnb: 'af-johannesburg-1',
  qro: 'mx-queretaro-1',
  mty: 'mx-monterrey-1',
  aga: 'us-saltlake-2',
};

const KNOWN_REGIONS_SET = new Set<string>(Object.values(REGION_SHORT_CODES));
const REGION_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const ORACLE_IDCS_HOST_SUFFIXES = [
  '.identity.oraclecloud.com',
  '.identity.oraclegovcloud.com',
  '.identity.oraclegovcloud.uk',
];

export function realmOf(region: string): string {
  if (region.startsWith('us-gov-') || region.startsWith('us-lang-')) {
    return 'oraclegovcloud.com';
  }
  if (region.startsWith('uk-gov-')) {
    return 'oraclegovcloud.uk';
  }
  return 'oraclecloud.com';
}

/**
 * 将三字母区域代号展开为全名并做小写/格式校验。非法格式（如含 "/" 试图主机名注入）返回空串。
 */
export function normalizeRegion(region: string): string {
  const r = region.trim().toLowerCase();
  if (!r) {
    return '';
  }
  const expanded = REGION_SHORT_CODES[r];
  if (expanded) {
    return expanded;
  }
  if (!REGION_PATTERN.test(r)) {
    return '';
  }
  return r;
}

export function isKnownRegion(region: string): boolean {
  return KNOWN_REGIONS_SET.has(normalizeRegion(region));
}

export function knownRegions(): string[] {
  return Array.from(KNOWN_REGIONS_SET).sort();
}

/**
 * 拼接服务基础 URL（不含版本段）。区域非法时抛出错误。
 */
export function resolveEndpoint(service: OciService, region: string): string {
  const normalized = normalizeRegion(region);
  if (!normalized) {
    throw new Error(`oci: 非法区域名称 "${region}"`);
  }
  const realm = realmOf(normalized);
  if (service.ociInfix) {
    return `https://${service.host}.${normalized}.oci.${realm}`;
  }
  return `https://${service.host}.${normalized}.${realm}`;
}

/**
 * 校验并归一化 Identity Domains 绝对端点地址，防止带签名请求被 SSRF 重定向至非 Oracle 域名。
 */
export function validateOracleIdentityDomainUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error(`oci: Identity Domain 端点地址无法解析: "${raw}"`);
  }
  if (u.protocol !== 'https:') {
    throw new Error(`oci: Identity Domain 端点必须为 https: "${raw}"`);
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error(`oci: Identity Domain 端点含非预期成分: "${raw}"`);
  }
  const host = u.hostname.toLowerCase();
  const validHost = ORACLE_IDCS_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (!validHost) {
    throw new Error(`oci: Identity Domain 端点不在受信任的 Oracle 域内: "${host}"`);
  }
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}
