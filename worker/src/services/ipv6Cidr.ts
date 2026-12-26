/**
 * 严格 128-bit IPv6 地址与 CIDR 算术工具（遵循 RFC 4291 / RFC 5952）。
 *
 * 用于从 OCI VCN IPv6 前缀（典型如日本区 `/56`：`2603:c023:4000:aa00::/56`、
 * `2603:c022:100::/56`、`2603:c023:0:100::/56`、`2603:c023::/56`）精确推导
 * 不与同 VCN 兄弟子网重叠的合法 `/64` 子网前缀，避免脆弱的字符串替换 Bug。
 */

export interface ParsedIpv6Cidr {
  network: bigint;
  prefixLength: number;
  canonical: string;
}

const MASK_128 = (1n << 128n) - 1n;

/**
 * 将任意合法 IPv6 字符串（含各种 `::` 零压缩形态与大小写）解析为 128-bit 无符号 BigInt。
 * 非法格式返回 null。
 */
export function parseIpv6ToBigInt(raw: string): bigint | null {
  const s = raw.trim();
  if (!s || !s.includes(':')) return null;

  // 禁止孤立首尾单冒号（如 ":1:2" 或 "1:2:"），允许 "::..." / "...::" / "::"
  if (
    (s.startsWith(':') && !s.startsWith('::')) ||
    (s.endsWith(':') && !s.endsWith('::'))
  ) {
    return null;
  }

  const parts = s.split('::');
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];

  for (const h of left) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(h)) return null;
  }
  for (const h of right) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(h)) return null;
  }

  let hextets: number[];
  if (parts.length === 1) {
    if (left.length !== 8) return null;
    hextets = left.map((h) => parseInt(h, 16));
  } else {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [
      ...left.map((h) => parseInt(h, 16)),
      ...new Array<number>(missing).fill(0),
      ...right.map((h) => parseInt(h, 16)),
    ];
  }

  let value = 0n;
  for (const h of hextets) {
    value = (value << 16n) | BigInt(h);
  }
  return value;
}

/**
 * 将 128-bit 无符号 BigInt 格式化为 RFC 5952 标准规范的小写压缩 IPv6 字符串：
 * - 去除每个 16-bit 组的前导零，统一小写十六进制；
 * - 仅压缩最长且长度 >= 2 的连续全零段（单个 0 组绝不压缩为 ::）；
 * - 存在等长零段时优先压缩最左侧段。
 */
export function formatBigIntToIpv6(rawValue: bigint): string {
  const value = rawValue & MASK_128;
  const hextets = new Array<number>(8);
  for (let i = 0; i < 8; i++) {
    hextets[i] = Number((value >> BigInt((7 - i) * 16)) & 0xffffn);
  }

  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;

  for (let i = 0; i < 8; i++) {
    if (hextets[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen++;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  // RFC 5952 §4.2.2: 长度为 1 的单个全零组不得压缩为 "::"
  if (bestLen < 2) {
    return hextets.map((h) => h.toString(16)).join(':');
  }

  const left = hextets
    .slice(0, bestStart)
    .map((h) => h.toString(16))
    .join(':');
  const right = hextets
    .slice(bestStart + bestLen)
    .map((h) => h.toString(16))
    .join(':');
  return `${left}::${right}`;
}

/**
 * 解析 IPv6 CIDR（如 `2603:c023:4000:aa00::/56`），归零主机位并返回标准格式。
 */
export function parseIpv6Cidr(raw: string): ParsedIpv6Cidr | null {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || trimmed.indexOf('/', slash + 1) !== -1) return null;

  const addrPart = trimmed.slice(0, slash);
  const lenPart = trimmed.slice(slash + 1);
  if (!/^(?:0|[1-9]\d{0,2})$/.test(lenPart)) return null;

  const prefixLength = Number(lenPart);
  if (!Number.isInteger(prefixLength) || prefixLength < 0 || prefixLength > 128) return null;

  const addr = parseIpv6ToBigInt(addrPart);
  if (addr === null) return null;

  const mask =
    prefixLength === 0 ? 0n : MASK_128 ^ ((1n << BigInt(128 - prefixLength)) - 1n);
  const network = addr & mask;
  return {
    network,
    prefixLength,
    canonical: `${formatBigIntToIpv6(network)}/${prefixLength}`,
  };
}

/**
 * 比较两个 IPv6 地址字面量在 128-bit 语义上是否指向同一地址（忽略大小写与压缩差异）。
 */
export function sameIpv6Address(a: string, b: string): boolean {
  const pa = parseIpv6ToBigInt(a);
  const pb = parseIpv6ToBigInt(b);
  if (pa !== null && pb !== null) {
    return pa === pb;
  }
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * 判断两个已解析的 IPv6 CIDR 是否存在地址空间重叠。
 */
export function ipv6CidrsOverlap(a: ParsedIpv6Cidr, b: ParsedIpv6Cidr): boolean {
  const minPrefix = Math.min(a.prefixLength, b.prefixLength);
  if (minPrefix === 0) return true;
  const shift = BigInt(128 - minPrefix);
  return (a.network >> shift) === (b.network >> shift);
}

/**
 * 判断 IPv6 前缀是否为公网单播（GUA，非 ULA `fc00::/7`、非链路本地 `fe80::/10`、非回环/未指定）。
 */
export function isGlobalUnicastIpv6(network: bigint): boolean {
  const top3 = network >> 125n;
  // 2000::/3 为 IANA 公网全球单播地址空间（含 Oracle GUA 2603:: 等）
  return top3 === 0b001n;
}

/**
 * 从 VCN 的 IPv6 前缀列表中，避开全部已占用子网前缀，推导首个可用 `/64` CIDR（RFC 5952 标准格式）。
 *
 * - 支持 `/48`、`/52`、`/56`、`/60`、`/64` 等任意 `<= 64` 长度 VCN 前缀；
 * - 优先从公网 GUA 前缀（`2000::/3`）中分配，保留原列表顺序；
 * - 使用 128-bit 精确比对避重，免疫 `::` 压缩、大小写及前导零差异；
 * - 若所有候选 `/64` 槽位均已被占用，返回 null。
 */
export function deriveAvailableSubnetIpv6Cidr(
  vcnIpv6Cidrs: readonly string[],
  usedSubnetCidrs: readonly string[],
): string | null {
  const parsedVcnCidrs = vcnIpv6Cidrs
    .map((c) => parseIpv6Cidr(c))
    .filter((c): c is ParsedIpv6Cidr => c !== null && c.prefixLength <= 64);

  if (parsedVcnCidrs.length === 0) return null;

  // 公网 GUA 前缀优先于 ULA/私网前缀，同组内保留原序
  const orderedVcnCidrs = [
    ...parsedVcnCidrs.filter((c) => isGlobalUnicastIpv6(c.network)),
    ...parsedVcnCidrs.filter((c) => !isGlobalUnicastIpv6(c.network)),
  ];

  const used64Prefixes = new Set<bigint>();
  const non64Used: ParsedIpv6Cidr[] = [];
  for (const raw of usedSubnetCidrs) {
    const parsed = parseIpv6Cidr(raw);
    if (!parsed) continue;
    if (parsed.prefixLength === 64) {
      used64Prefixes.add(parsed.network >> 64n);
    } else {
      non64Used.push(parsed);
    }
  }

  for (const vcnCidr of orderedVcnCidrs) {
    const base64 = vcnCidr.network >> 64n;
    const totalSlots = 1n << BigInt(64 - vcnCidr.prefixLength);
    // 单次扫描设安全上限（远高于单个 VCN 最大子网数 300）防止极端 /32 前缀耗尽 CPU
    const maxScan = totalSlots > 4096n ? 4096n : totalSlots;

    for (let idx = 0n; idx < maxScan; idx++) {
      const candidate64 = base64 + idx;
      if (used64Prefixes.has(candidate64)) continue;

      const candidateNet = candidate64 << 64n;
      const candidateCidr: ParsedIpv6Cidr = {
        network: candidateNet,
        prefixLength: 64,
        canonical: `${formatBigIntToIpv6(candidateNet)}/64`,
      };
      if (non64Used.some((u) => ipv6CidrsOverlap(candidateCidr, u))) {
        continue;
      }
      return candidateCidr.canonical;
    }
  }

  return null;
}
