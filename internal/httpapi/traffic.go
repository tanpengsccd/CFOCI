package httpapi

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"ocicore/internal/i18n"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

// trafficDay 是实例本月流量按 UTC 日期拆开的一天。
type trafficDay struct {
	Date     string  `json:"date"`
	OutBytes float64 `json:"outBytes"`
	InBytes  float64 `json:"inBytes"`
}

// handleInstanceTraffic 返回实例本自然月（UTC）的已用流量。
//
// 数据取自 oci_vcn 命名空间的网卡指标，按小时求和后再折成天。
// 选它而不是 oci_computeagent 的 NetworksBytesOut：网卡指标由 VCN 在宿主侧统计，
// 不依赖实例里的 Oracle Cloud Agent，而且直接给出字节数，不用从速率反推。
//
// 它不是计费口径：VCN 内网和同区域 OCI 服务的流量也算在里面。
// 计费口径的出站流量在账单页（Usage API）。
func (s *Server) handleInstanceTraffic(w http.ResponseWriter, r *http.Request) {
	inst, err := s.st.GetInstance(r.Context(), r.PathValue("id"))
	if err != nil {
		writeStoreError(w, err)
		return
	}
	client, acc, err := s.conns.ForID(r.Context(), inst.AccountID)
	if err != nil {
		writeError(w, http.StatusBadGateway, "credentials", err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	compartment := orText(inst.CompartmentID, orText(acc.CompartmentOCID, acc.TenancyOCID))
	atts, err := client.ListVnicAttachments(ctx, inst.Region, compartment, inst.ID)
	if err != nil {
		writeError(w, http.StatusBadGateway, "oci", shortOCIError(err))
		return
	}
	vnics := make([]string, 0, len(atts))
	for _, att := range atts {
		// 已分离的网卡不再产生流量，但本月早些时候的流量仍算数；
		// 只排除还没挂上的，避免查一块从没用过的网卡。
		if att.VnicID != "" && att.LifecycleState != "ATTACHING" {
			vnics = append(vnics, att.VnicID)
		}
	}

	now := time.Now().UTC()
	start := ociclient.AlignMonth(now)
	end := now

	type job struct {
		metric string
		vnic   string
	}
	jobs := make([]job, 0, len(vnics)*2)
	for _, v := range vnics {
		jobs = append(jobs,
			job{ociclient.MetricVnicToNetworkBytes, v},
			job{ociclient.MetricVnicFromNetworkBytes, v})
	}

	var (
		mu       sync.Mutex
		wg       sync.WaitGroup
		points   = make(map[string][]ociclient.Datapoint) // metric → 全部网卡的点
		firstErr string
		failed   int
	)
	for _, j := range jobs {
		wg.Add(1)
		go func(j job) {
			defer wg.Done()
			series, err := client.SummarizeMetrics(ctx, ociclient.MetricQuery{
				CompartmentID: compartment,
				Region:        inst.Region,
				Namespace:     ociclient.NamespaceVCN,
				Query:         ociclient.VnicMetricQuery(j.metric, j.vnic, "1h"),
				StartTime:     start,
				EndTime:       end,
				Resolution:    "1h",
			})
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				failed++
				if firstErr == "" {
					firstErr = shortOCIError(err)
				}
				return
			}
			for _, sr := range series {
				points[j.metric] = append(points[j.metric], sr.AggregatedDatapoints...)
			}
		}(j)
	}
	wg.Wait()

	series, outBytes, inBytes, out24h, in24h := foldTraffic(
		points[ociclient.MetricVnicToNetworkBytes],
		points[ociclient.MetricVnicFromNetworkBytes],
		start, now)

	resp := map[string]any{
		"instanceId":      inst.ID,
		"month":           start.Format("2006-01"),
		"start":           start,
		"end":             end,
		"vnics":           len(vnics),
		"outBytes":        outBytes,
		"inBytes":         inBytes,
		"last24hOutBytes": out24h,
		"last24hInBytes":  in24h,
		"series":          series,
		"notice":          i18n.M("api.traffic_notice"),
	}
	// 部分网卡查失败时照样返回已有的数，同时带上错误；全部失败才算整体失败。
	if failed > 0 {
		resp["error"] = firstErr
	}
	if len(jobs) > 0 && failed == len(jobs) {
		writeError(w, http.StatusBadGateway, "oci", firstErr)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// foldTraffic 把按小时的出入站数据点折成按 UTC 日期的序列，并求出本月与最近 24 小时的合计。
//
// 日序列补齐没有数据的日子：停机的那几天也该占一格，显示为零。
func foldTraffic(out, in []ociclient.Datapoint, start, now time.Time) (series []trafficDay, outSum, inSum, out24h, in24h float64) {
	byDay := make(map[string]*trafficDay)
	day := func(t time.Time) *trafficDay {
		key := t.UTC().Format("2006-01-02")
		d := byDay[key]
		if d == nil {
			d = &trafficDay{Date: key}
			byDay[key] = d
		}
		return d
	}
	since := now.Add(-24 * time.Hour)

	for _, p := range out {
		day(p.Timestamp).OutBytes += p.Value
		outSum += p.Value
		if p.Timestamp.After(since) {
			out24h += p.Value
		}
	}
	for _, p := range in {
		day(p.Timestamp).InBytes += p.Value
		inSum += p.Value
		if p.Timestamp.After(since) {
			in24h += p.Value
		}
	}

	series = make([]trafficDay, 0, 31)
	for d := ociclient.AlignDay(start); !d.After(now); d = d.AddDate(0, 0, 1) {
		key := d.Format("2006-01-02")
		if v, ok := byDay[key]; ok {
			series = append(series, *v)
		} else {
			series = append(series, trafficDay{Date: key})
		}
	}
	return series, outSum, inSum, out24h, in24h
}

// trafficSeriesPoint 是分钟级/多粒度流量序列上的单个时间点。
type trafficSeriesPoint struct {
	TS       string  `json:"ts"`
	InBytes  float64 `json:"inBytes"`
	OutBytes float64 `json:"outBytes"`
}

// trafficSummaryItem 是跨账号/跨区域流量汇总中的单实例条目。
type trafficSummaryItem struct {
	AccountID    string  `json:"accountId"`
	AccountName  string  `json:"accountName"`
	Region       string  `json:"region"`
	InstanceID   string  `json:"instanceId"`
	InstanceName string  `json:"instanceName"`
	InBytes      float64 `json:"inBytes"`
	OutBytes     float64 `json:"outBytes"`
}

func (s *Server) ociClientForAccount(ctx context.Context, acc *store.Account) (*ociclient.Client, error) {
	if s.testClientFor != nil {
		return s.testClientFor(ctx, acc)
	}
	return s.conns.For(ctx, acc)
}

// handleTrafficSeries 查询单实例或全量/账号级聚合的分钟级/多粒度出入站流量时间序列。
//
// GET /api/traffic/series?accountId=&region=&instanceId=&granularity=1m|5m|1h|1d&window=1h|6h|24h|7d|30d
func (s *Server) handleTrafficSeries(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	accountID := strings.TrimSpace(q.Get("accountId"))
	region := ociclient.NormalizeRegion(q.Get("region"))
	instanceID := strings.TrimSpace(q.Get("instanceId"))
	granularity := strings.TrimSpace(q.Get("granularity"))
	if granularity == "" {
		granularity = "5m"
	}
	window := strings.TrimSpace(q.Get("window"))
	if window == "" {
		window = "24h"
	}

	mqlInterval, stepSeconds, okGran := ociclient.TrafficGranularityStep(granularity)
	if !okGran {
		writeError(w, http.StatusUnprocessableEntity, "invalid_granularity", "granularity 仅支持 1m、5m、1h、1d")
		return
	}
	winDur, okWin := ociclient.TrafficWindowDuration(window)
	if !okWin {
		writeError(w, http.StatusUnprocessableEntity, "invalid_window", "window 仅支持 1h、6h、24h、7d、30d")
		return
	}
	if instanceID == "" {
		s.handleAggregateTrafficSeries(w, r, accountID, region, granularity, window, mqlInterval, stepSeconds, winDur)
		return
	}

	// 若未显式传 accountId/region，尝试从本地实例缓存补齐。
	var cachedInst *store.Instance
	if inst, err := s.st.GetInstance(r.Context(), instanceID); err == nil && inst != nil {
		cachedInst = inst
		if accountID == "" {
			accountID = inst.AccountID
		}
		if region == "" {
			region = inst.Region
		}
	}
	if accountID == "" {
		writeError(w, http.StatusUnprocessableEntity, "missing_account_id", "缺少 accountId 参数")
		return
	}

	client, acc, resolvedRegion, ok := s.resolveAccountClient(w, r, accountID, region)
	if !ok {
		return
	}
	compartment := orText(acc.CompartmentOCID, acc.TenancyOCID)
	if cachedInst != nil && cachedInst.CompartmentID != "" {
		compartment = cachedInst.CompartmentID
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	atts, err := client.ListVnicAttachments(ctx, resolvedRegion, compartment, instanceID)
	if err != nil {
		writeOCIError(w, err)
		return
	}
	vnics := make([]string, 0, len(atts))
	for _, att := range atts {
		if att.VnicID != "" && att.LifecycleState != "ATTACHING" {
			vnics = append(vnics, att.VnicID)
		}
	}
	if len(vnics) == 0 && cachedInst != nil && cachedInst.VnicID != "" {
		vnics = append(vnics, cachedInst.VnicID)
	}

	now := time.Now().UTC()
	start := now.Add(-winDur)

	outPts, inPts, firstErr, failed, totalJobs := queryVnicMetrics(ctx, client, resolvedRegion, compartment, vnics, mqlInterval, start, now)
	if totalJobs > 0 && failed == totalJobs {
		writeError(w, http.StatusBadGateway, "oci", firstErr)
		return
	}

	points, totalIn, totalOut, peakInBps, peakOutBps := buildTrafficSeries(inPts, outPts, stepSeconds)
	resp := map[string]any{
		"accountId":     acc.ID,
		"region":        resolvedRegion,
		"instanceId":    instanceID,
		"granularity":   granularity,
		"window":        window,
		"points":        points,
		"totalInBytes":  totalIn,
		"totalOutBytes": totalOut,
		"peakInBps":     peakInBps,
		"peakOutBps":    peakOutBps,
	}
	if failed > 0 {
		resp["error"] = firstErr
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleAggregateTrafficSeries 按可选 accountId/region 聚合当前缓存活跃实例的 VNIC 流量时间序列。
// 当无账号或无活跃实例时返回 200 及合法空点集，避免前端汇总视图报错。
func (s *Server) handleAggregateTrafficSeries(
	w http.ResponseWriter,
	r *http.Request,
	accountID, region, granularity, window, mqlInterval string,
	stepSeconds float64,
	winDur time.Duration,
) {
	accounts, err := s.st.ListAccounts(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	accMap := make(map[string]store.Account, len(accounts))
	for _, a := range accounts {
		accMap[a.ID] = a
	}
	if accountID != "" {
		if _, exists := accMap[accountID]; !exists {
			writeError(w, http.StatusNotFound, "not_found", i18n.M("api.not_found"))
			return
		}
	}

	filter := store.InstanceFilter{}
	if accountID != "" {
		filter.AccountIDs = []string{accountID}
	}
	if region != "" {
		filter.Regions = []string{region}
	}
	instances, err := s.st.ListInstances(r.Context(), filter)
	if err != nil {
		writeStoreError(w, err)
		return
	}

	if len(instances) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{
			"accountId":     accountID,
			"region":        region,
			"instanceId":    "",
			"granularity":   granularity,
			"window":        window,
			"points":        []trafficSeriesPoint{},
			"totalInBytes":  0,
			"totalOutBytes": 0,
			"peakInBps":     0,
			"peakOutBps":    0,
		})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()

	now := time.Now().UTC()
	start := now.Add(-winDur)

	var (
		mu        sync.Mutex
		wg        sync.WaitGroup
		sem       = make(chan struct{}, 6)
		allInPts  []ociclient.Datapoint
		allOutPts []ociclient.Datapoint
		firstErr  string
		failedCnt int
	)

	for _, inst := range instances {
		acc, ok := accMap[inst.AccountID]
		if !ok {
			continue
		}
		wg.Add(1)
		go func(inst store.Instance, acc store.Account) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}

			client, err := s.ociClientForAccount(ctx, &acc)
			if err != nil {
				return
			}
			compartment := orText(inst.CompartmentID, orText(acc.CompartmentOCID, acc.TenancyOCID))
			var vnics []string
			if inst.VnicID != "" {
				vnics = []string{inst.VnicID}
			} else if atts, err := client.ListVnicAttachments(ctx, inst.Region, compartment, inst.ID); err == nil {
				for _, att := range atts {
					if att.VnicID != "" && att.LifecycleState != "ATTACHING" {
						vnics = append(vnics, att.VnicID)
					}
				}
			}
			if len(vnics) == 0 {
				return
			}

			outPts, inPts, errMsg, failed, _ := queryVnicMetrics(ctx, client, inst.Region, compartment, vnics, mqlInterval, start, now)
			mu.Lock()
			allInPts = append(allInPts, inPts...)
			allOutPts = append(allOutPts, outPts...)
			if failed > 0 {
				failedCnt += failed
				if firstErr == "" {
					firstErr = errMsg
				}
			}
			mu.Unlock()
		}(inst, acc)
	}
	wg.Wait()

	points, totalIn, totalOut, peakInBps, peakOutBps := buildTrafficSeries(allInPts, allOutPts, stepSeconds)
	resp := map[string]any{
		"accountId":     accountID,
		"region":        region,
		"instanceId":    "",
		"granularity":   granularity,
		"window":        window,
		"points":        points,
		"totalInBytes":  totalIn,
		"totalOutBytes": totalOut,
		"peakInBps":     peakInBps,
		"peakOutBps":    peakOutBps,
	}
	if failedCnt > 0 && firstErr != "" {
		resp["error"] = firstErr
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleTrafficSummary 跨账号/跨区域汇总各实例流量与总入/出站字节数。
//
// GET /api/traffic/summary?accountId=&window=24h|7d|30d
func (s *Server) handleTrafficSummary(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	accountID := strings.TrimSpace(q.Get("accountId"))
	window := strings.TrimSpace(q.Get("window"))
	if window == "" {
		window = "30d"
	}

	winDur, gran, okWin := ociclient.TrafficSummaryWindowDuration(window)
	if !okWin {
		writeError(w, http.StatusUnprocessableEntity, "invalid_window", "window 仅支持 24h、7d、30d")
		return
	}

	accounts, err := s.st.ListAccounts(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	accMap := make(map[string]store.Account, len(accounts))
	for _, a := range accounts {
		accMap[a.ID] = a
	}
	if accountID != "" {
		if _, exists := accMap[accountID]; !exists {
			writeError(w, http.StatusNotFound, "not_found", i18n.M("api.not_found"))
			return
		}
	}

	filter := store.InstanceFilter{}
	if accountID != "" {
		filter.AccountIDs = []string{accountID}
	}
	instances, err := s.st.ListInstances(r.Context(), filter)
	if err != nil {
		writeStoreError(w, err)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()

	now := time.Now().UTC()
	start := now.Add(-winDur)

	items := make([]trafficSummaryItem, len(instances))
	var (
		mu       sync.Mutex
		wg       sync.WaitGroup
		sem      = make(chan struct{}, 6)
		totalIn  float64
		totalOut float64
	)

	for i, inst := range instances {
		acc, ok := accMap[inst.AccountID]
		if !ok {
			continue
		}
		items[i] = trafficSummaryItem{
			AccountID:    inst.AccountID,
			AccountName:  acc.Alias,
			Region:       inst.Region,
			InstanceID:   inst.ID,
			InstanceName: inst.DisplayName,
		}

		wg.Add(1)
		go func(idx int, inst store.Instance, acc store.Account) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}

			client, err := s.ociClientForAccount(ctx, &acc)
			if err != nil {
				return
			}
			compartment := orText(inst.CompartmentID, orText(acc.CompartmentOCID, acc.TenancyOCID))
			var vnics []string
			if inst.VnicID != "" {
				vnics = []string{inst.VnicID}
			} else if atts, err := client.ListVnicAttachments(ctx, inst.Region, compartment, inst.ID); err == nil {
				for _, att := range atts {
					if att.VnicID != "" && att.LifecycleState != "ATTACHING" {
						vnics = append(vnics, att.VnicID)
					}
				}
			}
			if len(vnics) == 0 {
				return
			}

			outPts, inPts, _, _, _ := queryVnicMetrics(ctx, client, inst.Region, compartment, vnics, gran, start, now)
			var instIn, instOut float64
			for _, p := range inPts {
				instIn += p.Value
			}
			for _, p := range outPts {
				instOut += p.Value
			}

			mu.Lock()
			items[idx].InBytes = instIn
			items[idx].OutBytes = instOut
			totalIn += instIn
			totalOut += instOut
			mu.Unlock()
		}(i, inst, acc)
	}
	wg.Wait()

	// 过滤掉无效空条目并按出站流量降序排列。
	filtered := make([]trafficSummaryItem, 0, len(items))
	for _, it := range items {
		if it.InstanceID != "" {
			filtered = append(filtered, it)
		}
	}
	sort.Slice(filtered, func(i, j int) bool {
		if filtered[i].OutBytes != filtered[j].OutBytes {
			return filtered[i].OutBytes > filtered[j].OutBytes
		}
		return filtered[i].InstanceName < filtered[j].InstanceName
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"window":         window,
		"totalInBytes":   totalIn,
		"totalOutBytes":  totalOut,
		"freeQuotaBytes": ociclient.FreeEgressQuotaBytes,
		"items":          filtered,
	})
}

func queryVnicMetrics(ctx context.Context, client *ociclient.Client, region, compartment string, vnics []string, interval string, start, end time.Time) (outPts, inPts []ociclient.Datapoint, firstErr string, failed, totalJobs int) {
	type job struct {
		metric string
		vnic   string
	}
	jobs := make([]job, 0, len(vnics)*2)
	for _, v := range vnics {
		jobs = append(jobs,
			job{ociclient.MetricVnicToNetworkBytes, v},
			job{ociclient.MetricVnicFromNetworkBytes, v},
		)
	}
	totalJobs = len(jobs)

	var (
		mu sync.Mutex
		wg sync.WaitGroup
	)
	for _, j := range jobs {
		wg.Add(1)
		go func(j job) {
			defer wg.Done()
			series, err := client.SummarizeMetrics(ctx, ociclient.MetricQuery{
				CompartmentID: compartment,
				Region:        region,
				Namespace:     ociclient.NamespaceVCN,
				Query:         ociclient.VnicMetricQuery(j.metric, j.vnic, interval),
				StartTime:     start,
				EndTime:       end,
				Resolution:    interval,
			})
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				failed++
				if firstErr == "" {
					firstErr = shortOCIError(err)
				}
				return
			}
			for _, sr := range series {
				if j.metric == ociclient.MetricVnicToNetworkBytes {
					outPts = append(outPts, sr.AggregatedDatapoints...)
				} else {
					inPts = append(inPts, sr.AggregatedDatapoints...)
				}
			}
		}(j)
	}
	wg.Wait()
	return outPts, inPts, firstErr, failed, totalJobs
}

func buildTrafficSeries(inPts, outPts []ociclient.Datapoint, stepSeconds float64) (points []trafficSeriesPoint, totalIn, totalOut, peakInBps, peakOutBps float64) {
	if stepSeconds <= 0 {
		stepSeconds = 60
	}
	byTS := make(map[int64]*trafficSeriesPoint)
	get := func(t time.Time) *trafficSeriesPoint {
		u := t.UTC().Truncate(time.Second)
		k := u.Unix()
		p := byTS[k]
		if p == nil {
			p = &trafficSeriesPoint{TS: u.Format(time.RFC3339)}
			byTS[k] = p
		}
		return p
	}
	for _, dp := range inPts {
		get(dp.Timestamp).InBytes += dp.Value
		totalIn += dp.Value
	}
	for _, dp := range outPts {
		get(dp.Timestamp).OutBytes += dp.Value
		totalOut += dp.Value
	}

	keys := make([]int64, 0, len(byTS))
	for k := range byTS {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })

	points = make([]trafficSeriesPoint, 0, len(keys))
	for _, k := range keys {
		pt := *byTS[k]
		if bps := pt.InBytes / stepSeconds; bps > peakInBps {
			peakInBps = bps
		}
		if bps := pt.OutBytes / stepSeconds; bps > peakOutBps {
			peakOutBps = bps
		}
		points = append(points, pt)
	}
	return points, totalIn, totalOut, peakInBps, peakOutBps
}
