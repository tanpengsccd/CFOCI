import { ApiHttpError } from '../middleware';
import { isOciApiError, normalizeRegion } from '../oci';
import type { AccountRow } from '../services/accountsvc';

export function writeRegion(acc: AccountRow, raw?: string): string {
  const region = normalizeRegion(raw ?? acc.default_region);
  const allowed = (acc.subscribed_regions || acc.default_region).split(',').map(normalizeRegion);
  if (!region || !allowed.includes(region)) {
    throw new ApiHttpError(422, 'region_mismatch', '区域无效或账号未订阅该区域，请核对账号和区域');
  }
  return region;
}

function scopeMismatch() {
  return new ApiHttpError(409, 'resource_scope_mismatch', '当前账号、区间或区域下找不到该资源，或没有访问权限，请刷新后核对');
}

export function assertOwned(acc: Pick<AccountRow, 'compartment_ocid' | 'tenancy_ocid'>, id: string, item: { id: string; compartmentId: string }) {
  if (!id || item.id !== id || item.compartmentId !== (acc.compartment_ocid || acc.tenancy_ocid)) {
    throw scopeMismatch();
  }
}

export function versionConflict() {
  return new ApiHttpError(409, 'resource_changed', '资源版本或规则已变化，已取消操作，请刷新后重新确认');
}

export async function guardedOci<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (err) {
    if (isOciApiError(err)) {
      if (err.status === 403 || err.status === 404) throw scopeMismatch();
      if (err.status === 412 || err.status === 409) throw versionConflict();
    }
    throw err;
  }
}
