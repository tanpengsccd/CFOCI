import type { OciClient } from './client';

const ADMIN_V1 = '/admin/v1';
const SCIM_PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const SCIM_NOTIFICATION_SETTINGS_SCHEMA =
  'urn:ietf:params:scim:schemas:oracle:idcs:NotificationSettings';
const SCIM_PASSWORD_CHANGER_SCHEMA =
  'urn:ietf:params:scim:schemas:oracle:idcs:UserPasswordChanger';

interface ScimListResponse<T> {
  schemas?: string[];
  totalResults?: number;
  Resources?: T[];
}

export interface IdcsEmail {
  value: string;
  type?: string;
  primary?: boolean;
  verified?: boolean;
}

export interface IdcsUser {
  id: string;
  ocid?: string;
  userName: string;
  displayName?: string;
  active: boolean;
  description?: string;
  emails?: IdcsEmail[];
}

export interface IdcsPasswordPolicy {
  id: string;
  name: string;
  description?: string;
  passwordExpiresAfter?: number | null;
  passwordExpireWarning?: number | null;
  minLength?: number | null;
  maxLength?: number | null;
  minUpperCase?: number | null;
  minLowerCase?: number | null;
  minNumerals?: number | null;
  minSpecialChars?: number | null;
  numPasswordsInHistory?: number | null;
  maxIncorrectAttempts?: number | null;
  lockoutDuration?: number | null;
  priority?: number | null;
}

export interface IdcsNotificationSetting {
  id: string;
  schemas?: string[];
  testModeEnabled: boolean;
  testRecipients: string[];
}

export function getPrimaryEmail(user: IdcsUser): string {
  const emails = user.emails ?? [];
  const primary = emails.find((e) => e.primary && e.value);
  if (primary) return primary.value;
  return emails.find((e) => e.value)?.value ?? '';
}

export async function listIdcsUsers(
  client: OciClient,
  domainUrl: string,
  maxPages = 10,
): Promise<IdcsUser[]> {
  const all: IdcsUser[] = [];
  let startIndex = 1;
  const count = 100;

  for (let page = 0; page < maxPages; page++) {
    const resp = await client.request<ScimListResponse<IdcsUser>>({
      method: 'GET',
      baseUrl: domainUrl,
      path: `${ADMIN_V1}/Users`,
      query: { count, startIndex },
    });
    const batch = Array.isArray(resp.data?.Resources) ? resp.data.Resources : [];
    all.push(...batch);
    const total = resp.data?.totalResults ?? all.length;
    if (batch.length < count || all.length >= total) {
      break;
    }
    startIndex += batch.length;
  }

  return all;
}

export async function setIdcsUserActive(
  client: OciClient,
  domainUrl: string,
  userId: string,
  active: boolean,
): Promise<IdcsUser> {
  const resp = await client.request<IdcsUser>({
    method: 'PATCH',
    baseUrl: domainUrl,
    path: `${ADMIN_V1}/Users/${encodeURIComponent(userId)}`,
    body: {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'replace', path: 'active', value: active }],
    },
  });
  return resp.data;
}

export async function resetIdcsUserPassword(
  client: OciClient,
  domainUrl: string,
  userId: string,
  newPassword: string,
): Promise<void> {
  await client.request<void>({
    method: 'PUT',
    baseUrl: domainUrl,
    path: `${ADMIN_V1}/UserPasswordChanger/${encodeURIComponent(userId)}`,
    body: {
      schemas: [SCIM_PASSWORD_CHANGER_SCHEMA],
      password: newPassword,
      bypassNotification: true,
    },
  });
}

export async function listPasswordPolicies(
  client: OciClient,
  domainUrl: string,
): Promise<IdcsPasswordPolicy[]> {
  const resp = await client.request<ScimListResponse<IdcsPasswordPolicy>>({
    method: 'GET',
    baseUrl: domainUrl,
    path: `${ADMIN_V1}/PasswordPolicies`,
  });
  return Array.isArray(resp.data?.Resources) ? resp.data.Resources : [];
}

export async function getPasswordPolicy(
  client: OciClient,
  domainUrl: string,
  policyId: string,
): Promise<IdcsPasswordPolicy> {
  const resp = await client.request<IdcsPasswordPolicy>({
    method: 'GET',
    baseUrl: domainUrl,
    path: `${ADMIN_V1}/PasswordPolicies/${encodeURIComponent(policyId)}`,
  });
  return resp.data;
}

export async function setPasswordExpiry(
  client: OciClient,
  domainUrl: string,
  policyId: string,
  days: number | null,
): Promise<IdcsPasswordPolicy> {
  const op =
    days === null
      ? { op: 'remove', path: 'passwordExpiresAfter' }
      : (() => {
          if (!Number.isInteger(days) || days < 0) {
            throw new Error(`oci: 密码过期天数必须为非负整数（实际 ${days}）`);
          }
          return { op: 'replace', path: 'passwordExpiresAfter', value: days };
        })();

  await client.request<void>({
    method: 'PATCH',
    baseUrl: domainUrl,
    path: `${ADMIN_V1}/PasswordPolicies/${encodeURIComponent(policyId)}`,
    body: {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [op],
    },
  });

  // 回读服务端真实落盘值，与 Go 实现对齐
  return getPasswordPolicy(client, domainUrl, policyId);
}

export async function getNotificationSetting(
  client: OciClient,
  domainUrl: string,
): Promise<{ setting: IdcsNotificationSetting; raw: Record<string, unknown> } | null> {
  const resp = await client.request<ScimListResponse<Record<string, unknown>>>({
    method: 'GET',
    baseUrl: domainUrl,
    path: `${ADMIN_V1}/NotificationSettings`,
  });
  const resources = Array.isArray(resp.data?.Resources) ? resp.data.Resources : [];
  if (resources.length === 0) {
    return null;
  }
  const raw = resources[0]!;
  const setting: IdcsNotificationSetting = {
    id: String(raw.id ?? ''),
    schemas: Array.isArray(raw.schemas) ? (raw.schemas as string[]) : undefined,
    testModeEnabled: Boolean(raw.testModeEnabled),
    testRecipients: Array.isArray(raw.testRecipients) ? (raw.testRecipients as string[]) : [],
  };
  return { setting, raw };
}

export async function updateNotificationRecipients(
  client: OciClient,
  domainUrl: string,
  recipients: string[],
): Promise<IdcsNotificationSetting> {
  const current = await getNotificationSetting(client, domainUrl);
  if (!current || !current.setting.id) {
    throw new Error('oci: 当前身份域未返回 NotificationSettings 对象');
  }
  const cleanRecipients = recipients ?? [];
  const payload: Record<string, unknown> = {
    ...current.raw,
    schemas:
      current.setting.schemas && current.setting.schemas.length > 0
        ? current.setting.schemas
        : [SCIM_NOTIFICATION_SETTINGS_SCHEMA],
    testRecipients: cleanRecipients,
    testModeEnabled: cleanRecipients.length > 0,
  };
  const resp = await client.request<IdcsNotificationSetting>({
    method: 'PUT',
    baseUrl: domainUrl,
    path: `${ADMIN_V1}/NotificationSettings/${encodeURIComponent(current.setting.id)}`,
    body: payload,
  });
  return {
    ...resp.data,
    testRecipients: Array.isArray(resp.data.testRecipients) ? resp.data.testRecipients : [],
  };
}
