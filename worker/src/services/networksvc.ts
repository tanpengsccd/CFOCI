import {
  addSubnetIpv6Cidr,
  addVcnIpv6Cidr,
  createInternetGateway,
  createSubnet,
  createVcn,
  getRouteTable,
  listInternetGateways,
  listSubnets,
  listVcns,
  updateRouteTable,
  type OciClient,
} from '../oci';

export interface EnsurePublicSubnetResult {
  vcnId: string;
  vcnName: string;
  subnetId: string;
  subnetName: string;
  created: boolean;
  steps: string[];
}

/**
 * 幂等准备区域公网 VCN / IGW / 默认出网路由 / 公网子网。
 * 供面板 `/api/network/ensure`、抢机 `autoCreateNetwork: true` 与立即创建共享单源复用。
 */
export async function ensurePublicSubnet(
  client: OciClient,
  region: string,
  compartmentId: string,
  enableIpv6 = false,
): Promise<EnsurePublicSubnetResult> {
  const steps: string[] = [];
  const vcns = await listVcns(client, region, compartmentId);
  let vcn = vcns.find((v) => v.lifecycleState === 'AVAILABLE');
  let created = false;
  if (!vcn) {
    vcn = await createVcn(client, region, {
      compartmentId,
      cidrBlock: '10.0.0.0/16',
      displayName: 'cfoci-vcn',
      isIpv6Enabled: enableIpv6,
    });
    created = true;
    steps.push(`已创建 VCN ${vcn.displayName}`);
  } else if (enableIpv6 && (!vcn.ipv6CidrBlocks || vcn.ipv6CidrBlocks.length === 0)) {
    await addVcnIpv6Cidr(client, region, vcn.id);
    steps.push('已为现有 VCN 分配 IPv6 CIDR');
  }

  const igws = await listInternetGateways(client, region, compartmentId, vcn.id);
  let igw = igws[0];
  if (!igw) {
    igw = await createInternetGateway(client, region, compartmentId, vcn.id, 'cfoci-igw');
    steps.push('已创建互联网网关');
  }

  if (vcn.defaultRouteTableId) {
    const rt = await getRouteTable(client, region, vcn.defaultRouteTableId);
    const hasDefaultRoute = (rt.routeRules ?? []).some((r) => r.destination === '0.0.0.0/0');
    if (!hasDefaultRoute) {
      await updateRouteTable(
        client,
        region,
        rt.id,
        [
          ...(rt.routeRules ?? []),
          { destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: igw.id },
        ],
        rt.etag,
      );
      steps.push('已添加默认出网路由 0.0.0.0/0');
    }
  }

  const subnets = await listSubnets(client, region, compartmentId, vcn.id);
  let subnet = subnets.find((s) => !s.prohibitPublicIpOnVnic);
  if (!subnet) {
    subnet = await createSubnet(client, region, {
      compartmentId,
      vcnId: vcn.id,
      cidrBlock: '10.0.0.0/24',
      displayName: 'cfoci-public-subnet',
      prohibitPublicIpOnVnic: false,
    });
    created = true;
    steps.push(`已创建公网子网 ${subnet.displayName}`);
  } else if (enableIpv6 && !subnet.ipv6CidrBlock) {
    await addSubnetIpv6Cidr(client, region, subnet.id).catch(() => undefined);
    steps.push('已为公网子网分配 IPv6 CIDR');
  }

  return {
    vcnId: vcn.id,
    vcnName: vcn.displayName,
    subnetId: subnet.id,
    subnetName: subnet.displayName,
    created,
    steps,
  };
}
