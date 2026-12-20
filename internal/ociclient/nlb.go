package ociclient

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// NLBIPAddress 描述 NLB 分配的公网或私网 IP 地址。
type NLBIPAddress struct {
	IPAddress string `json:"ipAddress"`
	IsPublic  bool   `json:"isPublic"`
	IPVersion string `json:"ipVersion,omitempty"`
}

// NLBHealthChecker 是后端集健康检查配置。
type NLBHealthChecker struct {
	Protocol         string `json:"protocol"`
	Port             int    `json:"port"`
	IntervalInMillis int    `json:"intervalInMillis,omitempty"`
	TimeoutInMillis  int    `json:"timeoutInMillis,omitempty"`
	Retries          int    `json:"retries,omitempty"`
}

// NLBBackend 描述后端集内的单台后端实例。
type NLBBackend struct {
	Name      string `json:"name,omitempty"`
	TargetID  string `json:"targetId,omitempty"`
	IPAddress string `json:"ipAddress,omitempty"`
	Port      int    `json:"port"`
	Weight    int    `json:"weight,omitempty"`
	IsBackup  bool   `json:"isBackup,omitempty"`
	IsDrain   bool   `json:"isDrain,omitempty"`
	IsOffline bool   `json:"isOffline,omitempty"`
}

// NLBBackendSet 描述 NLB 后端集。
type NLBBackendSet struct {
	Name             string            `json:"name,omitempty"`
	Policy           string            `json:"policy"`
	IsPreserveSource bool              `json:"isPreserveSource"`
	IsFailOpen       bool              `json:"isFailOpen"`
	HealthChecker    *NLBHealthChecker `json:"healthChecker,omitempty"`
	Backends         []NLBBackend      `json:"backends,omitempty"`
}

// NLBListener 描述 NLB 监听器。
type NLBListener struct {
	Name                  string `json:"name"`
	DefaultBackendSetName string `json:"defaultBackendSetName"`
	Protocol              string `json:"protocol"`
	Port                  int    `json:"port"`
	IPVersion             string `json:"ipVersion,omitempty"`
}

// NetworkLoadBalancerSummary 是 OCI Network Load Balancer 列表项摘要。
type NetworkLoadBalancerSummary struct {
	ID             string                   `json:"id"`
	CompartmentID  string                   `json:"compartmentId"`
	DisplayName    string                   `json:"displayName"`
	LifecycleState string                   `json:"lifecycleState"`
	SubnetID       string                   `json:"subnetId"`
	IsPrivate      bool                     `json:"isPrivate"`
	IPAddresses    []NLBIPAddress           `json:"ipAddresses,omitempty"`
	Listeners      map[string]NLBListener   `json:"listeners,omitempty"`
	BackendSets    map[string]NLBBackendSet `json:"backendSets,omitempty"`
	TimeCreated    time.Time                `json:"timeCreated"`
}

// NetworkLoadBalancer 是单个 NLB 的完整详情。
type NetworkLoadBalancer struct {
	ID                          string                   `json:"id"`
	CompartmentID               string                   `json:"compartmentId"`
	DisplayName                 string                   `json:"displayName"`
	LifecycleState              string                   `json:"lifecycleState"`
	LifecycleDetails            string                   `json:"lifecycleDetails,omitempty"`
	SubnetID                    string                   `json:"subnetId"`
	IsPrivate                   bool                     `json:"isPrivate"`
	IsPreserveSourceDestination bool                     `json:"isPreserveSourceDestination,omitempty"`
	IPAddresses                 []NLBIPAddress           `json:"ipAddresses,omitempty"`
	Listeners                   map[string]NLBListener   `json:"listeners,omitempty"`
	BackendSets                 map[string]NLBBackendSet `json:"backendSets,omitempty"`
	TimeCreated                 time.Time                `json:"timeCreated"`
}

// CreateNetworkLoadBalancerRequest 是创建 NLB 的请求体。
type CreateNetworkLoadBalancerRequest struct {
	CompartmentID               string                   `json:"compartmentId"`
	DisplayName                 string                   `json:"displayName"`
	SubnetID                    string                   `json:"subnetId"`
	IsPrivate                   bool                     `json:"isPrivate"`
	IsPreserveSourceDestination bool                     `json:"isPreserveSourceDestination,omitempty"`
	Listeners                   map[string]NLBListener   `json:"listeners,omitempty"`
	BackendSets                 map[string]NLBBackendSet `json:"backendSets,omitempty"`
}

// NLBWorkRequestResource 描述 NLB 异步作业关联的资源。
type NLBWorkRequestResource struct {
	EntityType string `json:"entityType"`
	ActionType string `json:"actionType"`
	Identifier string `json:"identifier"`
	EntityURI  string `json:"entityUri,omitempty"`
}

// NLBWorkRequest 是 NLB 异步创建/删除的工作请求状态。
type NLBWorkRequest struct {
	ID              string                   `json:"id"`
	OperationType   string                   `json:"operationType"`
	Status          string                   `json:"status"`
	CompartmentID   string                   `json:"compartmentId"`
	PercentComplete float32                  `json:"percentComplete"`
	Resources       []NLBWorkRequestResource `json:"resources,omitempty"`
}

type nlbCollection struct {
	Items []NetworkLoadBalancerSummary `json:"items"`
}

// ListNetworkLoadBalancers 列出分区内全部 Network Load Balancer（自动翻页）。
func (c *Client) ListNetworkLoadBalancers(ctx context.Context, region, compartmentID string) ([]NetworkLoadBalancerSummary, error) {
	if compartmentID == "" {
		compartmentID = c.creds.TenancyOCID
	}
	query := url.Values{}
	query.Set("compartmentId", compartmentID)
	query.Set("limit", "100")

	all := make([]NetworkLoadBalancerSummary, 0)
	err := listPages(ctx, c, Request{
		Method:  http.MethodGet,
		Service: ServiceNLB,
		Path:    "/networkLoadBalancers",
		Region:  region,
		Query:   query,
	}, 20, func(page []byte) error {
		var col nlbCollection
		if err := json.Unmarshal(page, &col); err != nil {
			return err
		}
		all = append(all, col.Items...)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return all, nil
}

// ListNetworkLoadBalancersLimit 单页列出分区内的 Network Load Balancer，供只读权限探测使用。
// limit <= 0 时默认取 1，不跟随分页游标。
func (c *Client) ListNetworkLoadBalancersLimit(ctx context.Context, region, compartmentID string, limit int) ([]NetworkLoadBalancerSummary, error) {
	if compartmentID == "" {
		compartmentID = c.creds.TenancyOCID
	}
	if limit <= 0 {
		limit = 1
	}
	query := url.Values{}
	query.Set("compartmentId", compartmentID)
	query.Set("limit", strconv.Itoa(limit))

	var out nlbCollection
	_, err := c.Do(ctx, Request{
		Method:  http.MethodGet,
		Service: ServiceNLB,
		Path:    "/networkLoadBalancers",
		Region:  region,
		Query:   query,
	}, &out)
	if err != nil {
		return nil, err
	}
	if out.Items == nil {
		return []NetworkLoadBalancerSummary{}, nil
	}
	return out.Items, nil
}

// GetNetworkLoadBalancer 按 OCID 查询单个 NLB 详情。
func (c *Client) GetNetworkLoadBalancer(ctx context.Context, region, nlbID string) (*NetworkLoadBalancer, error) {
	var out NetworkLoadBalancer
	_, err := c.Do(ctx, Request{
		Method:  http.MethodGet,
		Service: ServiceNLB,
		Path:    "/networkLoadBalancers/" + url.PathEscape(nlbID),
		Region:  region,
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// CreateNetworkLoadBalancer 创建一个新的 NLB，并返回 NLB 对象与异步工作请求 ID（若有）。
func (c *Client) CreateNetworkLoadBalancer(ctx context.Context, region string, req CreateNetworkLoadBalancerRequest) (*NetworkLoadBalancer, string, error) {
	if req.CompartmentID == "" {
		req.CompartmentID = c.creds.TenancyOCID
	}
	var out NetworkLoadBalancer
	resp, err := c.Do(ctx, Request{
		Method:  http.MethodPost,
		Service: ServiceNLB,
		Path:    "/networkLoadBalancers",
		Region:  region,
		Body:    req,
	}, &out)
	if err != nil {
		return nil, "", err
	}
	wrID := ""
	if resp != nil {
		wrID = resp.OpcWorkRequestID
	}
	return &out, wrID, nil
}

// DeleteNetworkLoadBalancer 删除指定 NLB，返回异步工作请求 ID（若有）。
func (c *Client) DeleteNetworkLoadBalancer(ctx context.Context, region, nlbID string) (string, error) {
	resp, err := c.Do(ctx, Request{
		Method:  http.MethodDelete,
		Service: ServiceNLB,
		Path:    "/networkLoadBalancers/" + url.PathEscape(nlbID),
		Region:  region,
	}, nil)
	if err != nil {
		return "", err
	}
	if resp != nil {
		return resp.OpcWorkRequestID, nil
	}
	return "", nil
}

// GetWorkRequest 查询 NLB 异步工作请求状态。
func (c *Client) GetWorkRequest(ctx context.Context, region, workRequestID string) (*NLBWorkRequest, error) {
	var out NLBWorkRequest
	_, err := c.Do(ctx, Request{
		Method:  http.MethodGet,
		Service: ServiceNLB,
		Path:    "/workRequests/" + url.PathEscape(workRequestID),
		Region:  region,
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}
