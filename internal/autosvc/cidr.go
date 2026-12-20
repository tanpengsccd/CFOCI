// Package autosvc 提供 OCI 官方公网 CIDR 段库缓存、按目标 CIDR 定时换 IP
// （支持 IPv4/IPv6/预留 IP 两阶段 + Cloudflare DNS 联动）与定时升配队列调度引擎。
package autosvc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"sort"
	"strings"
	"sync"
	"time"

	"ocicore/internal/ociclient"
)

const (
	// DefaultOCICIDRsURL 是 Oracle 官方发布的区域公网 IP 段 JSON 地址。
	DefaultOCICIDRsURL = "https://docs.oracle.com/en-us/iaas/tools/public_ip_ranges.json"
	// DefaultCIDRCacheTTL 是内存缓存有效期（6 小时）。
	DefaultCIDRCacheTTL = 6 * time.Hour

	maxCIDRResponseBytes = 16 << 20 // 16 MiB
)

// CIDRResult 是单区域公网 CIDR 段列表及拉取时间戳。
type CIDRResult struct {
	Region    string    `json:"region"`
	CIDRs     []string  `json:"cidrs"`
	FetchedAt time.Time `json:"fetchedAt"`
	Stale     bool      `json:"stale,omitempty"`
}

type ociPublicIPRanges struct {
	LastUpdatedTimestamp string `json:"last_updated_timestamp"`
	Regions              []struct {
		Region string `json:"region"`
		CIDRs  []struct {
			CIDR string   `json:"cidr"`
			Tags []string `json:"tags"`
		} `json:"cidrs"`
	} `json:"regions"`
}

// CIDRStore 拉取并缓存 OCI 官方各区域公网 CIDR 段。
type CIDRStore struct {
	url    string
	ttl    time.Duration
	client *http.Client
	now    func() time.Time

	mu        sync.RWMutex
	byRegion  map[string][]string
	fetchedAt time.Time
}

// NewCIDRStore 创建 OCI CIDR 缓存库。
func NewCIDRStore(url string, client *http.Client) *CIDRStore {
	if strings.TrimSpace(url) == "" {
		url = DefaultOCICIDRsURL
	}
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	return &CIDRStore{
		url:    url,
		ttl:    DefaultCIDRCacheTTL,
		client: client,
		now:    time.Now,
	}
}

// GetRegionCIDRs 查询指定区域的公网 CIDR 段。缓存 6 小时有效；若远端拉取失败但已有旧缓存，
// 返回旧缓存并标记 Stale=true；若无任何缓存则返回清晰错误。
func (c *CIDRStore) GetRegionCIDRs(ctx context.Context, region string) (CIDRResult, error) {
	norm := ociclient.NormalizeRegion(region)
	if norm == "" {
		return CIDRResult{}, fmt.Errorf("%w: 非法区域名 %q", ErrValidation, region)
	}

	c.mu.RLock()
	hasCache := !c.fetchedAt.IsZero()
	fresh := hasCache && c.now().Sub(c.fetchedAt) < c.ttl
	cachedList := c.byRegion[norm]
	cachedAt := c.fetchedAt
	c.mu.RUnlock()

	if fresh {
		return CIDRResult{
			Region:    norm,
			CIDRs:     cloneStrings(cachedList),
			FetchedAt: cachedAt.UTC(),
		}, nil
	}

	if err := c.refresh(ctx); err != nil {
		if hasCache {
			return CIDRResult{
				Region:    norm,
				CIDRs:     cloneStrings(cachedList),
				FetchedAt: cachedAt.UTC(),
				Stale:     true,
			}, nil
		}
		return CIDRResult{}, fmt.Errorf("autosvc: 拉取 OCI 公网 CIDR 段库失败: %w", err)
	}

	c.mu.RLock()
	list := c.byRegion[norm]
	at := c.fetchedAt
	c.mu.RUnlock()

	return CIDRResult{
		Region:    norm,
		CIDRs:     cloneStrings(list),
		FetchedAt: at.UTC(),
	}, nil
}

func (c *CIDRStore) refresh(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxCIDRResponseBytes))
	if err != nil {
		return err
	}

	var parsed ociPublicIPRanges
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return fmt.Errorf("解析 JSON 失败: %w", err)
	}

	next := make(map[string][]string, len(parsed.Regions))
	for _, r := range parsed.Regions {
		key := ociclient.NormalizeRegion(r.Region)
		if key == "" {
			continue
		}
		seen := make(map[string]struct{}, len(r.CIDRs))
		list := make([]string, 0, len(r.CIDRs))
		for _, item := range r.CIDRs {
			cidr := strings.TrimSpace(item.CIDR)
			if cidr == "" {
				continue
			}
			if _, ok := seen[cidr]; ok {
				continue
			}
			seen[cidr] = struct{}{}
			list = append(list, cidr)
		}
		sort.Strings(list)
		next[key] = list
	}

	c.mu.Lock()
	c.byRegion = next
	c.fetchedAt = c.now().UTC()
	c.mu.Unlock()
	return nil
}

func cloneStrings(src []string) []string {
	if len(src) == 0 {
		return []string{}
	}
	dst := make([]string, len(src))
	copy(dst, src)
	return dst
}

// ValidateCIDRs 校验 CIDR 列表并按 IP 族约束（wantV6=true 要求 IPv6，false 要求 IPv4）。
func ValidateCIDRs(cidrs []string, wantV6 bool) ([]netip.Prefix, []string, error) {
	prefixes := make([]netip.Prefix, 0, len(cidrs))
	normalized := make([]string, 0, len(cidrs))
	seen := make(map[string]struct{}, len(cidrs))

	for _, raw := range cidrs {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return nil, nil, fmt.Errorf("%w: 非法 CIDR 网段 %q", ErrValidation, s)
		}
		if wantV6 && !p.Addr().Is6() {
			return nil, nil, fmt.Errorf("%w: IPv6 模式仅支持 IPv6 CIDR，非法项 %q", ErrValidation, s)
		}
		if !wantV6 && !p.Addr().Is4() {
			return nil, nil, fmt.Errorf("%w: IPv4/预留 IP 模式仅支持 IPv4 CIDR，非法项 %q", ErrValidation, s)
		}
		canon := p.Masked().String()
		if _, ok := seen[canon]; ok {
			continue
		}
		seen[canon] = struct{}{}
		prefixes = append(prefixes, p.Masked())
		normalized = append(normalized, canon)
	}
	return prefixes, normalized, nil
}

// MatchesAnyCIDR 判断目标 IP 是否命中任一 CIDR；目标列表为空时视为任意 IP 均命中。
func MatchesAnyCIDR(ipStr string, prefixes []netip.Prefix) bool {
	if len(prefixes) == 0 {
		return true
	}
	addr, err := netip.ParseAddr(strings.TrimSpace(ipStr))
	if err != nil {
		return false
	}
	for _, p := range prefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// ErrValidation 表示自动化任务参数未通过单源静态校验（HTTP 层映射为 422）。
var ErrValidation = errors.New("autosvc: 参数校验失败")
