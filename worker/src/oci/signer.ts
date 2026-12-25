import {
  base64ToBytes,
  bytesToBase64,
  sha256Base64,
  toArrayBuffer,
  utf8Encode,
} from '../crypto/tokens';
import { normalizeRegion } from './endpoints';

const HEADERS_NO_BODY = ['date', '(request-target)', 'host'] as const;
const HEADERS_WITH_BODY = [
  'date',
  '(request-target)',
  'host',
  'content-length',
  'content-type',
  'x-content-sha256',
] as const;

// ASN.1 DER: SEQUENCE { OID 1.2.840.113549.1.1.1 (rsaEncryption), NULL }
const RSA_ALGORITHM_IDENTIFIER = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
]);

// ASN.1 DER: INTEGER 0
const PKCS8_VERSION = new Uint8Array([0x02, 0x01, 0x00]);

export type OciKeyErrorCode =
  | 'PEM_EMPTY'
  | 'PEM_INVALID'
  | 'PEM_ENCRYPTED'
  | 'PEM_UNSUPPORTED_TYPE'
  | 'KEY_IMPORT_FAILED';

export class OciKeyError extends Error {
  readonly code: OciKeyErrorCode;
  constructor(code: OciKeyErrorCode, message: string) {
    super(message);
    this.name = 'OciKeyError';
    this.code = code;
  }
}

export interface OciCredentials {
  tenancyOcid: string;
  userOcid: string;
  fingerprint: string;
  region: string;
  privateKeyPem: string;
}

export interface OciConfigProfile {
  name: string;
  user: string;
  fingerprint: string;
  tenancy: string;
  region: string;
  keyFile: string;
  hasPassPhrase: boolean;
  complete: boolean;
  missingFields: string[];
}

/* ---------- Lightweight ASN.1 DER helpers ---------- */

function encodeDerLength(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const bytes: number[] = [];
  let rem = length;
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem >>>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const c of chunks) {
    total += c.byteLength;
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function derWrap(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(new Uint8Array([tag]), encodeDerLength(content.byteLength), content);
}

/**
 * 将 PKCS#1 RSAPrivateKey DER 包装为 PKCS#8 PrivateKeyInfo DER，
 * 以便 WebCrypto `crypto.subtle.importKey('pkcs8', ...)` 原生导入。
 */
export function wrapPkcs1ToPkcs8(pkcs1Der: Uint8Array): Uint8Array<ArrayBuffer> {
  const octetString = derWrap(0x04, pkcs1Der);
  const body = concatBytes(PKCS8_VERSION, RSA_ALGORITHM_IDENTIFIER, octetString);
  return derWrap(0x30, body);
}

interface DerNode {
  tag: number;
  headerLen: number;
  contentLen: number;
  totalLen: number;
  contentStart: number;
}

function readDerNode(buf: Uint8Array, offset: number): DerNode {
  if (offset + 2 > buf.byteLength) {
    throw new OciKeyError('PEM_INVALID', 'ASN.1 DER 数据截断');
  }
  const tag = buf[offset]!;
  const firstLen = buf[offset + 1]!;
  let headerLen = 2;
  let contentLen = 0;
  if ((firstLen & 0x80) === 0) {
    contentLen = firstLen;
  } else {
    const numOctets = firstLen & 0x7f;
    if (numOctets === 0 || numOctets > 4 || offset + 2 + numOctets > buf.byteLength) {
      throw new OciKeyError('PEM_INVALID', 'ASN.1 DER 长度字段无效');
    }
    headerLen = 2 + numOctets;
    for (let i = 0; i < numOctets; i++) {
      contentLen = (contentLen << 8) | buf[offset + 2 + i]!;
    }
  }
  const contentStart = offset + headerLen;
  if (contentStart + contentLen > buf.byteLength) {
    throw new OciKeyError('PEM_INVALID', 'ASN.1 DER 内容超出边界');
  }
  return {
    tag,
    headerLen,
    contentLen,
    totalLen: headerLen + contentLen,
    contentStart,
  };
}

/**
 * 解析 PEM 私钥文本，同时兼容 PKCS#8 (PRIVATE KEY) 与 PKCS#1 (RSA PRIVATE KEY)。
 * 遇到加密私钥明确返回结构化 OciKeyError(code='PEM_ENCRYPTED')。
 */
export function parsePrivateKeyPem(pemText: string): {
  format: 'pkcs1' | 'pkcs8';
  pkcs1Der: Uint8Array<ArrayBuffer>;
  pkcs8Der: Uint8Array<ArrayBuffer>;
} {
  const trimmed = pemText.trim();
  if (!trimmed) {
    throw new OciKeyError('PEM_EMPTY', '私钥 PEM 内容为空');
  }

  if (
    /-----BEGIN\s+ENCRYPTED\s+PRIVATE\s+KEY-----/i.test(trimmed) ||
    /Proc-Type:\s*4,\s*ENCRYPTED/i.test(trimmed) ||
    /DEK-Info:/i.test(trimmed)
  ) {
    throw new OciKeyError(
      'PEM_ENCRYPTED',
      '不支持带口令保护的加密私钥（ENCRYPTED PRIVATE KEY），请先使用 openssl rsa -in key.pem -out key_plain.pem 移除口令后再导入',
    );
  }

  const match = trimmed.match(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/);
  if (!match) {
    throw new OciKeyError('PEM_INVALID', '未找到合法的 PEM 私钥区块（需包含 BEGIN/END 标记）');
  }

  const label = match[1]!.trim();
  const bodyB64 = match[2]!.replace(/\s+/g, '');
  let der: Uint8Array<ArrayBuffer>;
  try {
    der = base64ToBytes(bodyB64);
  } catch {
    throw new OciKeyError('PEM_INVALID', 'PEM Base64 解码失败');
  }

  if (label === 'RSA PRIVATE KEY') {
    return {
      format: 'pkcs1',
      pkcs1Der: der,
      pkcs8Der: wrapPkcs1ToPkcs8(der),
    };
  }

  if (label === 'PRIVATE KEY') {
    // Extract inner PKCS#1 octet string from PKCS#8 PrivateKeyInfo
    const outer = readDerNode(der, 0);
    if (outer.tag !== 0x30) {
      throw new OciKeyError('PEM_INVALID', 'PKCS#8 顶层结构不是 SEQUENCE');
    }
    let pos = outer.contentStart;
    const versionNode = readDerNode(der, pos);
    pos += versionNode.totalLen;
    const algNode = readDerNode(der, pos);
    pos += algNode.totalLen;
    const keyOctetNode = readDerNode(der, pos);
    if (keyOctetNode.tag !== 0x04) {
      throw new OciKeyError('PEM_INVALID', 'PKCS#8 缺少私钥匙 OCTET STRING');
    }
    const pkcs1Slice = der.subarray(
      keyOctetNode.contentStart,
      keyOctetNode.contentStart + keyOctetNode.contentLen,
    );
    const pkcs1Der = new Uint8Array(new ArrayBuffer(pkcs1Slice.byteLength));
    pkcs1Der.set(pkcs1Slice);
    return {
      format: 'pkcs8',
      pkcs1Der,
      pkcs8Der: der,
    };
  }

  throw new OciKeyError(
    'PEM_UNSUPPORTED_TYPE',
    `不支持的 PEM 类型 "${label}"，仅支持 RSA PRIVATE KEY (PKCS#1) 与 PRIVATE KEY (PKCS#8)`,
  );
}

/**
 * 导入 PEM 私钥为 WebCrypto RSASSA-PKCS1-v1_5 + SHA-256 CryptoKey。
 */
export async function importOciPrivateKey(pemText: string): Promise<CryptoKey> {
  const { pkcs8Der } = parsePrivateKeyPem(pemText);
  try {
    return await crypto.subtle.importKey(
      'pkcs8',
      toArrayBuffer(pkcs8Der),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );
  } catch (err) {
    throw new OciKeyError(
      'KEY_IMPORT_FAILED',
      `WebCrypto 导入 RSA 私钥失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/* ---------- Pure TS MD5 (solely for OCI public key fingerprint compatibility) ---------- */

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

function md5Digest(input: Uint8Array): Uint8Array {
  const bitLen = input.byteLength * 8;
  const padLen = ((56 - ((input.byteLength + 1) % 64)) + 64) % 64;
  const totalLen = input.byteLength + 1 + padLen + 8;
  const msg = new Uint8Array(totalLen);
  msg.set(input);
  msg[input.byteLength] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(totalLen - 8, bitLen >>> 0, true);
  view.setUint32(totalLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const M = new Uint32Array(16);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      M[j] = view.getUint32(offset + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) & 15;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) & 15;
      }
      const sum = (A + F + MD5_K[i]! + M[g]!) >>> 0;
      const shift = MD5_S[i]!;
      const rotated = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rotated) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return out;
}

/**
 * 计算 RSA 私钥对应的 OCI 公钥 MD5 指纹（格式 aa:bb:cc:...），用于离线凭据一致性校验。
 */
export function computeOciKeyFingerprint(pemText: string): string {
  const { pkcs1Der } = parsePrivateKeyPem(pemText);
  const seq = readDerNode(pkcs1Der, 0);
  if (seq.tag !== 0x30) {
    throw new OciKeyError('PEM_INVALID', 'PKCS#1 RSAPrivateKey 顶层结构不是 SEQUENCE');
  }
  let pos = seq.contentStart;
  const versionNode = readDerNode(pkcs1Der, pos);
  pos += versionNode.totalLen;
  const modulusNode = readDerNode(pkcs1Der, pos);
  const modulusTlv = pkcs1Der.subarray(pos, pos + modulusNode.totalLen);
  pos += modulusNode.totalLen;
  const expNode = readDerNode(pkcs1Der, pos);
  const expTlv = pkcs1Der.subarray(pos, pos + expNode.totalLen);

  // SubjectPublicKeyInfo ::= SEQUENCE { AlgorithmIdentifier, BIT STRING (0x00 || RSAPublicKey) }
  const rsaPubKeyDer = derWrap(0x30, concatBytes(modulusTlv, expTlv));
  const bitString = derWrap(0x03, concatBytes(new Uint8Array([0x00]), rsaPubKeyDer));
  const spkiDer = derWrap(0x30, concatBytes(RSA_ALGORITHM_IDENTIFIER, bitString));

  const digest = md5Digest(spkiDer);
  return Array.from(digest)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(':');
}

/* ---------- OCI Request Signer ---------- */

export function methodHasBody(method: string): boolean {
  const m = method.toUpperCase();
  return m === 'POST' || m === 'PUT' || m === 'PATCH';
}

export interface SignedRequestHeaders {
  headers: Record<string, string>;
  signingString: string;
  authorization: string;
}

export class OciSigner {
  readonly creds: OciCredentials;
  private keyPromise: Promise<CryptoKey> | null = null;
  private readonly nowFn: () => Date;

  constructor(creds: OciCredentials, nowFn: () => Date = () => new Date()) {
    this.creds = {
      ...creds,
      fingerprint: creds.fingerprint.trim().toLowerCase(),
      region: normalizeRegion(creds.region),
    };
    this.nowFn = nowFn;
  }

  private getKey(): Promise<CryptoKey> {
    if (!this.keyPromise) {
      this.keyPromise = importOciPrivateKey(this.creds.privateKeyPem);
    }
    return this.keyPromise;
  }

  get keyId(): string {
    return `${this.creds.tenancyOcid}/${this.creds.userOcid}/${this.creds.fingerprint}`;
  }

  /**
   * 离线校验凭据格式以及私钥与指纹是否匹配。
   */
  validateOffline(): void {
    if (!this.creds.tenancyOcid.startsWith('ocid1.tenancy.')) {
      throw new Error('oci: tenancyOcid 格式无效，必须以 ocid1.tenancy. 开头');
    }
    if (!this.creds.userOcid.startsWith('ocid1.user.')) {
      throw new Error('oci: userOcid 格式无效，必须以 ocid1.user. 开头');
    }
    if (!this.creds.region) {
      throw new Error('oci: region 不能为空或格式无效');
    }
    const actualFp = computeOciKeyFingerprint(this.creds.privateKeyPem);
    if (actualFp !== this.creds.fingerprint) {
      throw new Error(
        `oci: 公钥指纹与私钥不匹配（配置为 ${this.creds.fingerprint}，实际私钥指纹为 ${actualFp}）`,
      );
    }
  }

  async signRequest(params: {
    method: string;
    url: string | URL;
    body?: Uint8Array | string | null;
    contentType?: string;
    extraHeaders?: Record<string, string>;
  }): Promise<SignedRequestHeaders> {
    const method = params.method.toUpperCase();
    const url = typeof params.url === 'string' ? new URL(params.url) : params.url;
    const dateHeader = params.extraHeaders?.date || params.extraHeaders?.Date || this.nowFn().toUTCString();
    const hostHeader = url.host;

    const headers: Record<string, string> = {
      ...(params.extraHeaders ?? {}),
      date: dateHeader,
    };

    const hasBody = methodHasBody(method);
    const signingHeaderNames: readonly string[] = hasBody ? HEADERS_WITH_BODY : HEADERS_NO_BODY;

    let contentLength = '';
    let contentType = '';
    let xContentSha256 = '';

    if (hasBody) {
      const bodyBytes =
        params.body == null
          ? new Uint8Array(0)
          : typeof params.body === 'string'
            ? utf8Encode(params.body)
            : params.body;
      xContentSha256 = await sha256Base64(bodyBytes);
      contentLength = String(bodyBytes.byteLength);
      contentType = params.contentType || headers['content-type'] || headers['Content-Type'] || 'application/json';
      headers['x-content-sha256'] = xContentSha256;
      headers['content-type'] = contentType;
      headers['content-length'] = contentLength;
    }

    const requestTarget = `${method.toLowerCase()} ${url.pathname}${url.search}`;
    const lines: string[] = [];
    for (const name of signingHeaderNames) {
      let value: string;
      switch (name) {
        case '(request-target)':
          value = requestTarget;
          break;
        case 'date':
          value = dateHeader;
          break;
        case 'host':
          value = hostHeader;
          break;
        case 'content-length':
          value = contentLength;
          break;
        case 'content-type':
          value = contentType;
          break;
        case 'x-content-sha256':
          value = xContentSha256;
          break;
        default:
          value = headers[name] ?? '';
      }
      lines.push(`${name}: ${value}`);
    }

    const signingString = lines.join('\n');
    const key = await this.getKey();
    const sigBuf = await crypto.subtle.sign(
      { name: 'RSASSA-PKCS1-v1_5' },
      key,
      utf8Encode(signingString),
    );
    const signature = bytesToBase64(new Uint8Array(sigBuf));

    const authorization =
      `Signature version="1",keyId="${this.keyId}",algorithm="rsa-sha256",` +
      `headers="${signingHeaderNames.join(' ')}",signature="${signature}"`;

    headers['authorization'] = authorization;
    return { headers, signingString, authorization };
  }
}

/* ---------- OCI INI Config Parser ---------- */

function splitKeyValue(line: string): [string, string] | null {
  const eqIdx = line.indexOf('=');
  const colonIdx = line.indexOf(':');
  let idx = -1;
  if (eqIdx > 0 && colonIdx > 0) {
    idx = Math.min(eqIdx, colonIdx);
  } else if (eqIdx > 0) {
    idx = eqIdx;
  } else if (colonIdx > 0) {
    idx = colonIdx;
  }
  if (idx <= 0) {
    return null;
  }
  const key = line.slice(0, idx).trim();
  const value = line.slice(idx + 1).trim();
  if (!key || !value) {
    return null;
  }
  return [key, value];
}

function finalizeProfile(raw: Omit<OciConfigProfile, 'complete' | 'missingFields'>): OciConfigProfile {
  const missingFields: string[] = [];
  if (!raw.user) missingFields.push('user');
  if (!raw.fingerprint) missingFields.push('fingerprint');
  if (!raw.tenancy) missingFields.push('tenancy');
  if (!raw.region) missingFields.push('region');
  return {
    ...raw,
    complete: missingFields.length === 0,
    missingFields,
  };
}

/**
 * 解析标准 OCI INI 配置文件文本（兼容 UTF-8 BOM、多 Profile、省略 [DEFAULT] 头及 `=`/`:` 分隔符）。
 */
export function parseOciConfigText(text: string): OciConfigProfile[] {
  const profiles: OciConfigProfile[] = [];
  let current = {
    name: 'DEFAULT',
    user: '',
    fingerprint: '',
    tenancy: '',
    region: '',
    keyFile: '',
    hasPassPhrase: false,
  };
  let started = false;

  const flush = () => {
    if (current.user || current.tenancy || current.fingerprint || current.region) {
      profiles.push(finalizeProfile(current));
    }
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\ufeff/, '').trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }

    if (line.startsWith('[') && line.endsWith(']')) {
      if (started) {
        flush();
      }
      current = {
        name: line.slice(1, -1).trim() || 'DEFAULT',
        user: '',
        fingerprint: '',
        tenancy: '',
        region: '',
        keyFile: '',
        hasPassPhrase: false,
      };
      started = true;
      continue;
    }

    const kv = splitKeyValue(line);
    if (!kv) {
      continue;
    }
    started = true;
    const [k, v] = kv;
    switch (k.toLowerCase()) {
      case 'user':
        current.user = v;
        break;
      case 'fingerprint':
        current.fingerprint = v.toLowerCase();
        break;
      case 'tenancy':
        current.tenancy = v;
        break;
      case 'region':
        current.region = normalizeRegion(v);
        break;
      case 'key_file':
        current.keyFile = v;
        break;
      case 'pass_phrase':
      case 'passphrase':
        current.hasPassPhrase = v.length > 0;
        break;
    }
  }

  if (started) {
    flush();
  }
  return profiles;
}
