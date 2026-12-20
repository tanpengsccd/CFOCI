package ociclient

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// NetworkLoadBalancerSummary 是 OCI Network Load Balancer 列表项摘要。
type NetworkLoadBalancerSummary struct {
	ID             string    `json:"id"`
	CompartmentID  string    `json:"compartmentId"`
	DisplayName    string    `json:"displayName"`
	LifecycleState string    `json:"lifecycleState"`
	SubnetID       string    `json:"subnetId"`
	IsPrivate      bool      `json:"isPrivate"`
	TimeCreated    time.Time `json:"timeCreated"`
}

type nlbCollection struct {
	Items []NetworkLoadBalancerSummary `json:"items"`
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
