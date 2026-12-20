// Package cfclient 提供轻量级 Cloudflare API v4 客户端，支持单一主凭据、
// 无副作用多维只读权限体检、Zone/DNS 记录管理与按最长域名后缀匹配的 DNS 同步。
package cfclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	DefaultBaseURL = "https://api.cloudflare.com/client/v4"
	CreateTokenURL = "https://dash.cloudflare.com/profile/api-tokens"

	PermOK      = "ok"
	PermMissing = "missing"
	PermUnknown = "unknown"
	PermError   = "error"

	maxCFResponseBytes = 4 << 20 // 4 MiB
)

var (
	tokenCharRe = regexp.MustCompile(`^[\x21-\x7E]{1,512}$`)
	zoneIDRe    = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	hostnameRe  = regexp.MustCompile(`^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]*$`)

	ErrInvalidToken   = errors.New("cfclient: Cloudflare API Token 格式非法（包含空白或控制字符）")
	ErrInvalidInput   = errors.New("cfclient: 参数校验失败")
	ErrZoneNotMatched = errors.New("cfclient: 未找到与目标域名匹配的 Cloudflare Zone")
)

// APIError 表示 Cloudflare API v4 返回的错误。
type APIError struct {
	StatusCode int
	Code       int
	Message    string
}

func (e *APIError) Error() string {
	if e.Code > 0 {
		return fmt.Sprintf("cloudflare: HTTP %d (code %d): %s", e.StatusCode, e.Code, e.Message)
	}
	return fmt.Sprintf("cloudflare: HTTP %d: %s", e.StatusCode, e.Message)
}

// IsPermissionDenied 判断错误是否属于认证失败、无效 Token 或权限不足。
func (e *APIError) IsPermissionDenied() bool {
	if e == nil {
		return false
	}
	if e.StatusCode == http.StatusUnauthorized || e.StatusCode == http.StatusForbidden {
		return true
	}
	if e.Code == 10000 || e.Code == 9109 || e.Code == 6003 || e.Code == 6111 {
		return true
	}
	low := strings.ToLower(e.Message)
	return strings.Contains(low, "authentication") ||
		strings.Contains(low, "unauthorized") ||
		strings.Contains(low, "forbidden") ||
		strings.Contains(low, "permission") ||
		strings.Contains(low, "not authorized") ||
		strings.Contains(low, "invalid request headers") ||
		strings.Contains(low, "invalid token") ||
		strings.Contains(low, "invalid format for authorization")
}

// ValidateToken 校验 Token 字符串不含非法空白或控制字符。
func ValidateToken(token string) error {
	t := strings.TrimSpace(token)
	if t == "" || !tokenCharRe.MatchString(t) {
		return ErrInvalidToken
	}
	return nil
}

// TokenHint 生成安全脱敏后的 Token 提示（如 cf_****abcd），绝不暴露完整令牌。
func TokenHint(token string) string {
	t := strings.TrimSpace(token)
	if t == "" {
		return ""
	}
	if len(t) <= 8 {
		return "****"
	}
	prefix := t[:3]
	if strings.HasPrefix(t, "cf_") && len(t) > 7 {
		prefix = "cf_"
	}
	return prefix + "****" + t[len(t)-4:]
}

// PermissionItem 描述单项权限体检结果。
type PermissionItem struct {
	Key    string `json:"key"`
	Status string `json:"status"` // ok | missing | unknown | error
	Detail string `json:"detail"`
}

// PermissionsMap 聚合四维只读权限体检结果。
type PermissionsMap struct {
	TokenVerify PermissionItem `json:"tokenVerify"`
	ZonesRead   PermissionItem `json:"zonesRead"`
	DNSRead     PermissionItem `json:"dnsRead"`
	DNSWrite    PermissionItem `json:"dnsWrite"`
}

// Status 是 Cloudflare 凭据状态与权限体检快照。
type Status struct {
	Configured     bool           `json:"configured"`
	TokenHint      string         `json:"tokenHint"`
	DefaultZoneID  string         `json:"defaultZoneId"`
	LastCheckedAt  string         `json:"lastCheckedAt"`
	Permissions    PermissionsMap `json:"permissions"`
	Missing        []string       `json:"missing"`
	CreateTokenURL string         `json:"createTokenUrl"`
}

// UnconfiguredStatus 返回未配置 Token 时的默认状态对象。
func UnconfiguredStatus() Status {
	return Status{
		Configured:    false,
		TokenHint:     "",
		DefaultZoneID: "",
		LastCheckedAt: "",
		Permissions: PermissionsMap{
			TokenVerify: PermissionItem{Key: "tokenVerify", Status: PermMissing, Detail: "未配置 Cloudflare API Token"},
			ZonesRead:   PermissionItem{Key: "zonesRead", Status: PermMissing, Detail: "未配置 Cloudflare API Token"},
			DNSRead:     PermissionItem{Key: "dnsRead", Status: PermMissing, Detail: "未配置 Cloudflare API Token"},
			DNSWrite:    PermissionItem{Key: "dnsWrite", Status: PermMissing, Detail: "未配置 Cloudflare API Token"},
		},
		Missing:        []string{"tokenVerify", "zonesRead", "dnsRead", "dnsWrite"},
		CreateTokenURL: CreateTokenURL,
	}
}

// Zone 表示 Cloudflare 域名区域摘要。
type Zone struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status"`
}

// DNSRecord 表示一条 Cloudflare DNS 记录。
type DNSRecord struct {
	ID         string `json:"id"`
	ZoneID     string `json:"zoneId"`
	Type       string `json:"type"`
	Name       string `json:"name"`
	Content    string `json:"content"`
	TTL        int    `json:"ttl"`
	Proxied    bool   `json:"proxied"`
	ModifiedOn string `json:"modifiedOn"`
}

// DNSRecordInput 用于创建或更新 DNS 记录。
type DNSRecordInput struct {
	Type    string `json:"type"`
	Name    string `json:"name"`
	Content string `json:"content"`
	TTL     int    `json:"ttl,omitempty"`
	Proxied *bool  `json:"proxied,omitempty"`
}

// SyncDNSRequest 描述按域名自动同步 A/AAAA 记录的请求。
type SyncDNSRequest struct {
	RecordName string `json:"recordName"`
	IP         string `json:"ip"`
	IPVersion  string `json:"ipVersion,omitempty"` // ipv4 | ipv6 | "" (auto)
	ZoneID     string `json:"zoneId,omitempty"`
	Proxied    *bool  `json:"proxied,omitempty"`
	TTL        int    `json:"ttl,omitempty"`
}

// SyncDNSResult 描述 DNS 同步的结果。
type SyncDNSResult struct {
	Action string     `json:"action"` // created | updated
	ZoneID string     `json:"zoneId"`
	Record *DNSRecord `json:"record"`
}

// Option 配置 Client 行为。
type Option func(*Client)

// WithBaseURL 覆盖 Cloudflare API 基础地址（主要用于单元测试）。
func WithBaseURL(raw string) Option {
	return func(c *Client) {
		if trimmed := strings.TrimRight(strings.TrimSpace(raw), "/"); trimmed != "" {
			c.baseURL = trimmed
		}
	}
}

// WithHTTPClient 覆盖底层 HTTP 客户端。
func WithHTTPClient(hc *http.Client) Option {
	return func(c *Client) {
		if hc != nil {
			c.http = hc
		}
	}
}

// Client 是 Cloudflare API v4 客户端。
type Client struct {
	baseURL string
	token   string
	http    *http.Client
}

// New 构造 Cloudflare API v4 客户端。
func New(token string, opts ...Option) (*Client, error) {
	if err := ValidateToken(token); err != nil {
		return nil, err
	}
	c := &Client{
		baseURL: DefaultBaseURL,
		token:   strings.TrimSpace(token),
		http: &http.Client{
			Timeout: 15 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
	for _, opt := range opts {
		opt(c)
	}
	return c, nil
}

type cfEnvelope struct {
	Success    bool            `json:"success"`
	Errors     []cfErrorItem   `json:"errors"`
	Messages   []cfErrorItem   `json:"messages"`
	Result     json.RawMessage `json:"result"`
	ResultInfo *cfResultInfo   `json:"result_info,omitempty"`
}

type cfErrorItem struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type cfResultInfo struct {
	Page       int `json:"page"`
	PerPage    int `json:"per_page"`
	Count      int `json:"count"`
	TotalCount int `json:"total_count"`
	TotalPages int `json:"total_pages"`
}

func (c *Client) do(ctx context.Context, method, path string, query url.Values, body any) (*cfEnvelope, error) {
	target := c.baseURL + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, fmt.Errorf("cfclient: 序列化请求体失败: %w", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return nil, fmt.Errorf("cfclient: 构造请求失败: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cfclient: 网络请求失败: %w", err)
	}
	defer resp.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxCFResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("cfclient: 读取响应失败: %w", err)
	}

	var env cfEnvelope
	_ = json.Unmarshal(rawBody, &env)

	if resp.StatusCode >= 400 || !env.Success {
		apiErr := &APIError{
			StatusCode: resp.StatusCode,
			Message:    http.StatusText(resp.StatusCode),
		}
		if len(env.Errors) > 0 {
			apiErr.Code = env.Errors[0].Code
			if env.Errors[0].Message != "" {
				apiErr.Message = env.Errors[0].Message
			}
		} else if trimmed := strings.TrimSpace(string(rawBody)); trimmed != "" && len(trimmed) < 256 {
			apiErr.Message = trimmed
		}
		return nil, apiErr
	}
	return &env, nil
}

// CheckPermissions 执行严格无副作用的多维只读权限体检（仅发 GET 请求）。
func (c *Client) CheckPermissions(ctx context.Context, defaultZoneID string) Status {
	defaultZoneID = strings.TrimSpace(defaultZoneID)
	st := Status{
		Configured:     true,
		TokenHint:      TokenHint(c.token),
		DefaultZoneID:  defaultZoneID,
		LastCheckedAt:  time.Now().UTC().Format(time.RFC3339),
		Missing:        []string{},
		CreateTokenURL: CreateTokenURL,
		Permissions: PermissionsMap{
			TokenVerify: PermissionItem{Key: "tokenVerify", Status: PermUnknown},
			ZonesRead:   PermissionItem{Key: "zonesRead", Status: PermUnknown},
			DNSRead:     PermissionItem{Key: "dnsRead", Status: PermUnknown},
			DNSWrite:    PermissionItem{Key: "dnsWrite", Status: PermUnknown},
		},
	}

	// 1. tokenVerify: GET /user/tokens/verify
	var verifyResult struct {
		ID          string   `json:"id"`
		Status      string   `json:"status"`
		Permissions []string `json:"permissions,omitempty"`
	}
	env, err := c.do(ctx, http.MethodGet, "/user/tokens/verify", nil, nil)
	if err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.IsPermissionDenied() {
			st.Permissions.TokenVerify = PermissionItem{
				Key:    "tokenVerify",
				Status: PermMissing,
				Detail: "Token 无效或已失效：" + apiErr.Message,
			}
		} else {
			st.Permissions.TokenVerify = PermissionItem{
				Key:    "tokenVerify",
				Status: PermError,
				Detail: "Token 校验请求失败：" + err.Error(),
			}
		}
	} else {
		_ = json.Unmarshal(env.Result, &verifyResult)
		if verifyResult.Status == "" || strings.EqualFold(verifyResult.Status, "active") {
			st.Permissions.TokenVerify = PermissionItem{
				Key:    "tokenVerify",
				Status: PermOK,
				Detail: "Token 有效（active）",
			}
		} else {
			st.Permissions.TokenVerify = PermissionItem{
				Key:    "tokenVerify",
				Status: PermMissing,
				Detail: fmt.Sprintf("Token 状态异常：%s", verifyResult.Status),
			}
		}
	}

	// 2. zonesRead: GET /zones/{defaultZoneId} 或 GET /zones?per_page=50
	targetZoneID := ""
	if defaultZoneID != "" {
		if !zoneIDRe.MatchString(defaultZoneID) {
			st.Permissions.ZonesRead = PermissionItem{
				Key:    "zonesRead",
				Status: PermError,
				Detail: "默认 Zone ID 格式无效",
			}
		} else {
			zEnv, zErr := c.do(ctx, http.MethodGet, "/zones/"+url.PathEscape(defaultZoneID), nil, nil)
			if zErr != nil {
				st.Permissions.ZonesRead = classifyZoneErr(zErr)
			} else {
				var z struct {
					ID     string `json:"id"`
					Name   string `json:"name"`
					Status string `json:"status"`
				}
				_ = json.Unmarshal(zEnv.Result, &z)
				if z.ID != "" {
					targetZoneID = z.ID
					st.Permissions.ZonesRead = PermissionItem{
						Key:    "zonesRead",
						Status: PermOK,
						Detail: fmt.Sprintf("已验证默认 Zone：%s", z.Name),
					}
				} else {
					st.Permissions.ZonesRead = PermissionItem{
						Key:    "zonesRead",
						Status: PermError,
						Detail: "未获取到指定 Zone 详情",
					}
				}
			}
		}
	} else {
		q := url.Values{}
		q.Set("per_page", "50")
		zEnv, zErr := c.do(ctx, http.MethodGet, "/zones", q, nil)
		if zErr != nil {
			st.Permissions.ZonesRead = classifyZoneErr(zErr)
		} else {
			var zones []Zone
			_ = json.Unmarshal(zEnv.Result, &zones)
			if len(zones) == 0 {
				st.Permissions.ZonesRead = PermissionItem{
					Key:    "zonesRead",
					Status: PermMissing,
					Detail: "未发现可访问的 Zone，请授予 Zone:Read 权限并勾选目标域名",
				}
			} else {
				targetZoneID = zones[0].ID
				st.Permissions.ZonesRead = PermissionItem{
					Key:    "zonesRead",
					Status: PermOK,
					Detail: fmt.Sprintf("可访问 %d 个 Zone（首个：%s）", len(zones), zones[0].Name),
				}
			}
		}
	}

	// 3. dnsRead: GET /zones/{targetZoneId}/dns_records?per_page=1
	if targetZoneID == "" {
		if st.Permissions.TokenVerify.Status == PermMissing || st.Permissions.ZonesRead.Status == PermMissing {
			st.Permissions.DNSRead = PermissionItem{
				Key:    "dnsRead",
				Status: PermMissing,
				Detail: "因 Token 无效或缺少 Zone:Read，无法探测 DNS 读权限",
			}
		} else {
			st.Permissions.DNSRead = PermissionItem{
				Key:    "dnsRead",
				Status: PermUnknown,
				Detail: "需先定位可访问的 Zone 后才能探测 DNS 读权限",
			}
		}
	} else {
		q := url.Values{}
		q.Set("per_page", "1")
		_, dErr := c.do(ctx, http.MethodGet, "/zones/"+url.PathEscape(targetZoneID)+"/dns_records", q, nil)
		if dErr != nil {
			var apiErr *APIError
			if errors.As(dErr, &apiErr) && apiErr.IsPermissionDenied() {
				st.Permissions.DNSRead = PermissionItem{
					Key:    "dnsRead",
					Status: PermMissing,
					Detail: "缺少 Zone DNS:Read 权限",
				}
			} else {
				st.Permissions.DNSRead = PermissionItem{
					Key:    "dnsRead",
					Status: PermError,
					Detail: "DNS 读权限探测失败：" + dErr.Error(),
				}
			}
		} else {
			st.Permissions.DNSRead = PermissionItem{
				Key:    "dnsRead",
				Status: PermOK,
				Detail: "已实测 Zone DNS 记录读取权限",
			}
		}
	}

	// 4. dnsWrite: 严格无副作用评估（绝不发送 POST/PUT/DELETE 探测请求）
	st.Permissions.DNSWrite = evaluateDNSWrite(st.Permissions.TokenVerify, st.Permissions.DNSRead, verifyResult.Permissions)

	// 汇总缺失或异常项，保持稳定顺序（绝不将 error 漏出导致调用方误判全部通过）
	for _, item := range []PermissionItem{
		st.Permissions.TokenVerify,
		st.Permissions.ZonesRead,
		st.Permissions.DNSRead,
		st.Permissions.DNSWrite,
	} {
		if item.Status == PermMissing || item.Status == PermError {
			st.Missing = append(st.Missing, item.Key)
		}
	}

	return st
}

func classifyZoneErr(err error) PermissionItem {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		if apiErr.IsPermissionDenied() {
			return PermissionItem{
				Key:    "zonesRead",
				Status: PermMissing,
				Detail: "Token 无效或缺少 Zone:Read 权限",
			}
		}
		if apiErr.StatusCode == http.StatusNotFound || apiErr.Code == 7003 || apiErr.Code == 1001 {
			return PermissionItem{
				Key:    "zonesRead",
				Status: PermError,
				Detail: "未找到指定 Zone，请检查默认 Zone ID",
			}
		}
	}
	return PermissionItem{
		Key:    "zonesRead",
		Status: PermError,
		Detail: "Zone 列表探测失败：" + err.Error(),
	}
}

func evaluateDNSWrite(tokenVerify, dnsRead PermissionItem, explicitPerms []string) PermissionItem {
	if tokenVerify.Status == PermMissing || dnsRead.Status == PermMissing {
		return PermissionItem{
			Key:    "dnsWrite",
			Status: PermMissing,
			Detail: "缺少 Zone DNS:Edit 写入权限",
		}
	}
	if len(explicitPerms) > 0 {
		hasWrite := false
		for _, p := range explicitPerms {
			low := strings.ToLower(strings.TrimSpace(p))
			if low == "dns:edit" || low == "dns:write" || low == "zone:dns:edit" {
				hasWrite = true
				break
			}
		}
		if hasWrite {
			return PermissionItem{
				Key:    "dnsWrite",
				Status: PermOK,
				Detail: "已确认具备 Zone DNS:Edit 权限",
			}
		}
		return PermissionItem{
			Key:    "dnsWrite",
			Status: PermMissing,
			Detail: "令牌策略未包含 Zone DNS:Edit 写权限",
		}
	}
	if dnsRead.Status == PermOK {
		return PermissionItem{
			Key:    "dnsWrite",
			Status: PermUnknown,
			Detail: "已实测 DNS 读权限；为保证体检无副作用，DNS 写权限（Zone:DNS:Edit）将在首次同步或修改记录时由 Cloudflare 校验",
		}
	}
	return PermissionItem{
		Key:    "dnsWrite",
		Status: PermUnknown,
		Detail: "尚无法评估 DNS 写权限，请先通过 Zone 与 DNS 读校验",
	}
}

// ListZones 列出当前 Token 有权访问的全部 Zone（最多翻页 10 页）。
func (c *Client) ListZones(ctx context.Context) ([]Zone, error) {
	all := make([]Zone, 0)
	for page := 1; page <= 10; page++ {
		q := url.Values{}
		q.Set("per_page", "50")
		q.Set("page", fmt.Sprintf("%d", page))
		env, err := c.do(ctx, http.MethodGet, "/zones", q, nil)
		if err != nil {
			return nil, err
		}
		var batch []Zone
		if err := json.Unmarshal(env.Result, &batch); err != nil {
			return nil, fmt.Errorf("cfclient: 解析 Zone 列表失败: %w", err)
		}
		all = append(all, batch...)
		if env.ResultInfo == nil || page >= env.ResultInfo.TotalPages || len(batch) == 0 {
			break
		}
	}
	return all, nil
}

type cfRawRecord struct {
	ID         string `json:"id"`
	ZoneID     string `json:"zone_id"`
	Type       string `json:"type"`
	Name       string `json:"name"`
	Content    string `json:"content"`
	TTL        int    `json:"ttl"`
	Proxied    bool   `json:"proxied"`
	ModifiedOn string `json:"modified_on"`
}

func (r cfRawRecord) toRecord(fallbackZoneID string) DNSRecord {
	zid := r.ZoneID
	if zid == "" {
		zid = fallbackZoneID
	}
	return DNSRecord{
		ID:         r.ID,
		ZoneID:     zid,
		Type:       r.Type,
		Name:       r.Name,
		Content:    r.Content,
		TTL:        r.TTL,
		Proxied:    r.Proxied,
		ModifiedOn: r.ModifiedOn,
	}
}

// ListDNSRecords 列出指定 Zone 下的 DNS 记录（支持按 type 与 name 过滤）。
func (c *Client) ListDNSRecords(ctx context.Context, zoneID, recordType, name string) ([]DNSRecord, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !zoneIDRe.MatchString(zoneID) {
		return nil, fmt.Errorf("%w: 无效的 zoneId", ErrInvalidInput)
	}
	all := make([]DNSRecord, 0)
	for page := 1; page <= 10; page++ {
		q := url.Values{}
		q.Set("per_page", "100")
		q.Set("page", fmt.Sprintf("%d", page))
		if t := strings.ToUpper(strings.TrimSpace(recordType)); t != "" {
			q.Set("type", t)
		}
		if n := strings.TrimSpace(name); n != "" {
			q.Set("name", n)
		}
		env, err := c.do(ctx, http.MethodGet, "/zones/"+url.PathEscape(zoneID)+"/dns_records", q, nil)
		if err != nil {
			return nil, err
		}
		var batch []cfRawRecord
		if err := json.Unmarshal(env.Result, &batch); err != nil {
			return nil, fmt.Errorf("cfclient: 解析 DNS 记录列表失败: %w", err)
		}
		for _, item := range batch {
			all = append(all, item.toRecord(zoneID))
		}
		if env.ResultInfo == nil || page >= env.ResultInfo.TotalPages || len(batch) == 0 {
			break
		}
	}
	return all, nil
}

// CreateDNSRecord 在指定 Zone 下创建一条 DNS 记录。
func (c *Client) CreateDNSRecord(ctx context.Context, zoneID string, input DNSRecordInput) (*DNSRecord, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !zoneIDRe.MatchString(zoneID) {
		return nil, fmt.Errorf("%w: 无效的 zoneId", ErrInvalidInput)
	}
	payload, err := buildRecordPayload(input)
	if err != nil {
		return nil, err
	}
	env, err := c.do(ctx, http.MethodPost, "/zones/"+url.PathEscape(zoneID)+"/dns_records", nil, payload)
	if err != nil {
		return nil, err
	}
	var raw cfRawRecord
	if err := json.Unmarshal(env.Result, &raw); err != nil {
		return nil, fmt.Errorf("cfclient: 解析新建 DNS 记录失败: %w", err)
	}
	rec := raw.toRecord(zoneID)
	return &rec, nil
}

// UpdateDNSRecord 更新指定 Zone 下的单条 DNS 记录。
func (c *Client) UpdateDNSRecord(ctx context.Context, zoneID, recordID string, input DNSRecordInput) (*DNSRecord, error) {
	zoneID = strings.TrimSpace(zoneID)
	recordID = strings.TrimSpace(recordID)
	if !zoneIDRe.MatchString(zoneID) || !zoneIDRe.MatchString(recordID) {
		return nil, fmt.Errorf("%w: 无效的 zoneId 或 recordId", ErrInvalidInput)
	}
	payload, err := buildRecordPayload(input)
	if err != nil {
		return nil, err
	}
	env, err := c.do(ctx, http.MethodPut, "/zones/"+url.PathEscape(zoneID)+"/dns_records/"+url.PathEscape(recordID), nil, payload)
	if err != nil {
		return nil, err
	}
	var raw cfRawRecord
	if err := json.Unmarshal(env.Result, &raw); err != nil {
		return nil, fmt.Errorf("cfclient: 解析更新 DNS 记录失败: %w", err)
	}
	rec := raw.toRecord(zoneID)
	return &rec, nil
}

// DeleteDNSRecord 删除指定 Zone 下的单条 DNS 记录。
func (c *Client) DeleteDNSRecord(ctx context.Context, zoneID, recordID string) error {
	zoneID = strings.TrimSpace(zoneID)
	recordID = strings.TrimSpace(recordID)
	if !zoneIDRe.MatchString(zoneID) || !zoneIDRe.MatchString(recordID) {
		return fmt.Errorf("%w: 无效的 zoneId 或 recordId", ErrInvalidInput)
	}
	_, err := c.do(ctx, http.MethodDelete, "/zones/"+url.PathEscape(zoneID)+"/dns_records/"+url.PathEscape(recordID), nil, nil)
	return err
}

func buildRecordPayload(in DNSRecordInput) (map[string]any, error) {
	recType := strings.ToUpper(strings.TrimSpace(in.Type))
	name := strings.TrimRight(strings.TrimSpace(in.Name), ".")
	content := strings.TrimSpace(in.Content)
	if recType == "" || name == "" || content == "" {
		return nil, fmt.Errorf("%w: type、name 与 content 均为必填项", ErrInvalidInput)
	}
	ttl := in.TTL
	if ttl <= 0 {
		ttl = 1 // 1 = Auto
	}
	body := map[string]any{
		"type":    recType,
		"name":    name,
		"content": content,
		"ttl":     ttl,
	}
	if in.Proxied != nil {
		body["proxied"] = *in.Proxied
	}
	return body, nil
}

// MatchZoneByLongestSuffix 按最长域名后缀从候选 Zone 列表中匹配目标域名所属 Zone。
func MatchZoneByLongestSuffix(recordName string, zones []Zone) (Zone, bool) {
	host := strings.ToLower(strings.TrimRight(strings.TrimSpace(recordName), "."))
	if host == "" {
		return Zone{}, false
	}
	var (
		best    Zone
		matched bool
	)
	for _, z := range zones {
		zn := strings.ToLower(strings.TrimRight(strings.TrimSpace(z.Name), "."))
		if zn == "" {
			continue
		}
		if host == zn || strings.HasSuffix(host, "."+zn) {
			if !matched || len(zn) > len(strings.TrimRight(strings.TrimSpace(best.Name), ".")) {
				best = z
				matched = true
			}
		}
	}
	return best, matched
}

// SyncDNSRecord 按最长域名后缀匹配 Zone（若未指定 zoneId），自动创建或更新 A/AAAA 记录。
func (c *Client) SyncDNSRecord(ctx context.Context, req SyncDNSRequest) (*SyncDNSResult, error) {
	recordName := strings.ToLower(strings.TrimRight(strings.TrimSpace(req.RecordName), "."))
	if recordName == "" || !hostnameRe.MatchString(recordName) {
		return nil, fmt.Errorf("%w: 非法域名 %q", ErrInvalidInput, req.RecordName)
	}
	addr, err := netip.ParseAddr(strings.TrimSpace(req.IP))
	if err != nil {
		return nil, fmt.Errorf("%w: 非法 IP 地址 %q", ErrInvalidInput, req.IP)
	}

	recType := "A"
	ipVer := strings.ToLower(strings.TrimSpace(req.IPVersion))
	switch ipVer {
	case "", "auto":
		if addr.Is6() {
			recType = "AAAA"
		}
	case "ipv4", "4", "v4", "a":
		if !addr.Is4() {
			return nil, fmt.Errorf("%w: ipVersion=%s 但提供的不是 IPv4 地址", ErrInvalidInput, req.IPVersion)
		}
		recType = "A"
	case "ipv6", "6", "v6", "aaaa":
		if !addr.Is6() {
			return nil, fmt.Errorf("%w: ipVersion=%s 但提供的不是 IPv6 地址", ErrInvalidInput, req.IPVersion)
		}
		recType = "AAAA"
	default:
		return nil, fmt.Errorf("%w: 不支持的 ipVersion %q", ErrInvalidInput, req.IPVersion)
	}

	zoneID := strings.TrimSpace(req.ZoneID)
	if zoneID == "" {
		zones, err := c.ListZones(ctx)
		if err != nil {
			return nil, err
		}
		matched, ok := MatchZoneByLongestSuffix(recordName, zones)
		if !ok {
			return nil, fmt.Errorf("%w: %s", ErrZoneNotMatched, recordName)
		}
		zoneID = matched.ID
	}

	existing, err := c.ListDNSRecords(ctx, zoneID, recType, recordName)
	if err != nil {
		return nil, err
	}

	ttl := req.TTL
	if ttl <= 0 {
		ttl = 1
	}

	for _, rec := range existing {
		if strings.EqualFold(strings.TrimRight(rec.Name, "."), recordName) && strings.EqualFold(rec.Type, recType) {
			proxied := rec.Proxied
			if req.Proxied != nil {
				proxied = *req.Proxied
			}
			updTTL := req.TTL
			if updTTL <= 0 {
				updTTL = rec.TTL
				if updTTL <= 0 {
					updTTL = 1
				}
			}
			updated, err := c.UpdateDNSRecord(ctx, zoneID, rec.ID, DNSRecordInput{
				Type:    recType,
				Name:    recordName,
				Content: addr.String(),
				TTL:     updTTL,
				Proxied: &proxied,
			})
			if err != nil {
				return nil, err
			}
			return &SyncDNSResult{Action: "updated", ZoneID: zoneID, Record: updated}, nil
		}
	}

	proxied := false
	if req.Proxied != nil {
		proxied = *req.Proxied
	}
	created, err := c.CreateDNSRecord(ctx, zoneID, DNSRecordInput{
		Type:    recType,
		Name:    recordName,
		Content: addr.String(),
		TTL:     ttl,
		Proxied: &proxied,
	})
	if err != nil {
		return nil, err
	}
	return &SyncDNSResult{Action: "created", ZoneID: zoneID, Record: created}, nil
}
