package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// 自动化任务类型与状态常量，与数据库 CHECK 约束严格一致。
const (
	AutoKindIPRotate = "ip_rotate"
	AutoKindResize   = "resize"

	AutoStateRunning   = "running"
	AutoStatePaused    = "paused"
	AutoStateSucceeded = "succeeded"
	AutoStateFailed    = "failed"
)

// ErrAutomationNotFound 表示自动化任务不存在。
var ErrAutomationNotFound = errors.New("store: 自动化任务不存在")

// AutomationTask 表示一条换 IP 或定时升配自动化任务。
type AutomationTask struct {
	ID           string          `json:"id"`
	Kind         string          `json:"kind"`
	AccountID    string          `json:"accountId"`
	Region       string          `json:"region"`
	InstanceID   string          `json:"instanceId"`
	InstanceName string          `json:"instanceName"`
	State        string          `json:"state"`
	SpecJSON     string          `json:"-"`
	Spec         json.RawMessage `json:"spec"`
	IntervalSec  int             `json:"intervalSec"`
	Attempts     int             `json:"attempts"`
	LastIP       string          `json:"lastIp"`
	LastMessage  string          `json:"lastMessage"`
	LastError    string          `json:"lastError"`
	NextRunAt    int64           `json:"nextRunAt"`
	LockedUntil  int64           `json:"lockedUntil"`
	CreatedAt    time.Time       `json:"createdAt"`
	UpdatedAt    time.Time       `json:"updatedAt"`
}

// AutomationFilter 控制 ListAutomationTasks 的筛选条件。
type AutomationFilter struct {
	Kind      string
	AccountID string
	State     string
}

// AutomationPatch 描述 PATCH 更新的字段，nil 表示不修改。
type AutomationPatch struct {
	State        *string
	SpecJSON     *string
	IntervalSec  *int
	InstanceName *string
	NextRunAt    *int64
}

// AutomationRunUpdate 描述单轮执行后回写的运行状态。
type AutomationRunUpdate struct {
	State       string
	SpecJSON    *string
	Attempts    int
	LastIP      string
	LastMessage string
	LastError   string
	NextRunAt   int64
}

// ValidAutomationKind 判断任务类型是否合法。
func ValidAutomationKind(kind string) bool {
	return kind == AutoKindIPRotate || kind == AutoKindResize
}

// ValidAutomationState 判断任务状态是否合法。
func ValidAutomationState(state string) bool {
	switch state {
	case AutoStateRunning, AutoStatePaused, AutoStateSucceeded, AutoStateFailed:
		return true
	default:
		return false
	}
}

func scanAutomationTask(row interface{ Scan(dest ...any) error }) (*AutomationTask, error) {
	var (
		t         AutomationTask
		createdAt int64
		updatedAt int64
	)
	if err := row.Scan(
		&t.ID, &t.Kind, &t.AccountID, &t.Region, &t.InstanceID, &t.InstanceName,
		&t.State, &t.SpecJSON, &t.IntervalSec, &t.Attempts, &t.LastIP,
		&t.LastMessage, &t.LastError, &t.NextRunAt, &t.LockedUntil,
		&createdAt, &updatedAt,
	); err != nil {
		return nil, err
	}
	if strings.TrimSpace(t.SpecJSON) == "" {
		t.SpecJSON = "{}"
	}
	t.Spec = json.RawMessage(t.SpecJSON)
	t.CreatedAt = unixToTime(createdAt)
	t.UpdatedAt = unixToTime(updatedAt)
	return &t, nil
}

const automationTaskColumns = `
	id, kind, account_id, region, instance_id, instance_name,
	state, spec_json, interval_sec, attempts, last_ip,
	last_message, last_error, next_run_at, locked_until,
	created_at, updated_at`

// CreateAutomationTask 创建一条新的自动化任务。
func (s *Store) CreateAutomationTask(ctx context.Context, t AutomationTask) (*AutomationTask, error) {
	if !ValidAutomationKind(t.Kind) {
		return nil, fmt.Errorf("store: 非法自动化任务类型: %q", t.Kind)
	}
	if t.ID == "" {
		id, err := newID()
		if err != nil {
			return nil, err
		}
		t.ID = id
	}
	if t.State == "" {
		t.State = AutoStateRunning
	}
	if !ValidAutomationState(t.State) {
		return nil, fmt.Errorf("store: 非法自动化任务状态: %q", t.State)
	}
	if strings.TrimSpace(t.SpecJSON) == "" {
		t.SpecJSON = "{}"
	}
	if t.IntervalSec <= 0 {
		t.IntervalSec = 60
	}
	now := nowUnix()
	if t.NextRunAt == 0 && t.State == AutoStateRunning {
		t.NextRunAt = now
	}

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO automation_tasks (
			id, kind, account_id, region, instance_id, instance_name,
			state, spec_json, interval_sec, attempts, last_ip,
			last_message, last_error, next_run_at, locked_until,
			created_at, updated_at
		) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		t.ID, t.Kind, t.AccountID, t.Region, t.InstanceID, t.InstanceName,
		t.State, t.SpecJSON, t.IntervalSec, t.Attempts, t.LastIP,
		t.LastMessage, t.LastError, t.NextRunAt, t.LockedUntil,
		now, now,
	)
	if err != nil {
		return nil, fmt.Errorf("store: 创建自动化任务失败: %w", err)
	}
	return s.GetAutomationTask(ctx, t.ID)
}

// GetAutomationTask 按 ID 获取自动化任务。
func (s *Store) GetAutomationTask(ctx context.Context, id string) (*AutomationTask, error) {
	row := s.reader().QueryRowContext(ctx,
		`SELECT `+automationTaskColumns+` FROM automation_tasks WHERE id = ?`, id)
	t, err := scanAutomationTask(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrAutomationNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("store: 读取自动化任务失败: %w", err)
	}
	return t, nil
}

// ListAutomationTasks 按可选条件列出自动化任务，按创建时间倒序。
func (s *Store) ListAutomationTasks(ctx context.Context, filter AutomationFilter) ([]AutomationTask, error) {
	var (
		where []string
		args  []any
	)
	if filter.Kind != "" {
		where = append(where, "kind = ?")
		args = append(args, filter.Kind)
	}
	if filter.AccountID != "" {
		where = append(where, "account_id = ?")
		args = append(args, filter.AccountID)
	}
	if filter.State != "" {
		where = append(where, "state = ?")
		args = append(args, filter.State)
	}

	query := `SELECT ` + automationTaskColumns + ` FROM automation_tasks`
	if len(where) > 0 {
		query += ` WHERE ` + strings.Join(where, " AND ")
	}
	query += ` ORDER BY created_at DESC, id DESC`

	rows, err := s.reader().QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("store: 查询自动化任务列表失败: %w", err)
	}
	defer rows.Close()

	out := make([]AutomationTask, 0)
	for rows.Next() {
		t, err := scanAutomationTask(rows)
		if err != nil {
			return nil, fmt.Errorf("store: 解析自动化任务失败: %w", err)
		}
		out = append(out, *t)
	}
	return out, rows.Err()
}

// UpdateAutomationTask 更新自动化任务的参数或启停状态。
func (s *Store) UpdateAutomationTask(ctx context.Context, id string, patch AutomationPatch) (*AutomationTask, error) {
	var (
		sets []string
		args []any
	)
	if patch.State != nil {
		if !ValidAutomationState(*patch.State) {
			return nil, fmt.Errorf("store: 非法自动化任务状态: %q", *patch.State)
		}
		sets = append(sets, "state = ?")
		args = append(args, *patch.State)
	}
	if patch.SpecJSON != nil {
		sets = append(sets, "spec_json = ?")
		args = append(args, *patch.SpecJSON)
	}
	if patch.IntervalSec != nil {
		sets = append(sets, "interval_sec = ?")
		args = append(args, *patch.IntervalSec)
	}
	if patch.InstanceName != nil {
		sets = append(sets, "instance_name = ?")
		args = append(args, *patch.InstanceName)
	}
	if patch.NextRunAt != nil {
		sets = append(sets, "next_run_at = ?")
		args = append(args, *patch.NextRunAt)
	}
	if len(sets) == 0 {
		return s.GetAutomationTask(ctx, id)
	}
	sets = append(sets, "updated_at = ?")
	args = append(args, nowUnix(), id)

	res, err := s.db.ExecContext(ctx,
		`UPDATE automation_tasks SET `+strings.Join(sets, ", ")+` WHERE id = ?`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: 更新自动化任务失败: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrAutomationNotFound
	}
	return s.GetAutomationTask(ctx, id)
}

// DeleteAutomationTask 删除一条自动化任务。
func (s *Store) DeleteAutomationTask(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM automation_tasks WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("store: 删除自动化任务失败: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrAutomationNotFound
	}
	return nil
}

// ListDueAutomationTasks 查询到期且未被锁定的运行中自动化任务。
func (s *Store) ListDueAutomationTasks(ctx context.Context, now int64, limit int) ([]AutomationTask, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.reader().QueryContext(ctx,
		`SELECT `+automationTaskColumns+`
		 FROM automation_tasks
		 WHERE state = 'running' AND next_run_at <= ? AND locked_until <= ?
		 ORDER BY next_run_at ASC
		 LIMIT ?`, now, now, limit)
	if err != nil {
		return nil, fmt.Errorf("store: 查询到期自动化任务失败: %w", err)
	}
	defer rows.Close()

	out := make([]AutomationTask, 0)
	for rows.Next() {
		t, err := scanAutomationTask(rows)
		if err != nil {
			return nil, fmt.Errorf("store: 解析到期自动化任务失败: %w", err)
		}
		out = append(out, *t)
	}
	return out, rows.Err()
}

// AcquireAutomationLock 使用 SQLite 乐观锁原子抢占任务执行权，防止并发重入。
func (s *Store) AcquireAutomationLock(ctx context.Context, id string, now, lockUntil int64) (bool, error) {
	res, err := s.db.ExecContext(ctx, `
		UPDATE automation_tasks
		SET locked_until = ?
		WHERE id = ? AND locked_until <= ?`,
		lockUntil, id, now)
	if err != nil {
		return false, fmt.Errorf("store: 抢占自动化任务锁失败: %w", err)
	}
	n, _ := res.RowsAffected()
	return n == 1, nil
}

// ReleaseAutomationLock 释放自动化任务乐观锁。
func (s *Store) ReleaseAutomationLock(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE automation_tasks SET locked_until = 0 WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("store: 释放自动化任务锁失败: %w", err)
	}
	return nil
}

// RecordAutomationRun 回写单轮执行结果并释放乐观锁。
func (s *Store) RecordAutomationRun(ctx context.Context, id string, upd AutomationRunUpdate) (*AutomationTask, error) {
	if !ValidAutomationState(upd.State) {
		return nil, fmt.Errorf("store: 非法自动化任务状态: %q", upd.State)
	}
	now := nowUnix()
	var (
		res sql.Result
		err error
	)
	if upd.SpecJSON != nil {
		res, err = s.db.ExecContext(ctx, `
			UPDATE automation_tasks
			SET state = ?, spec_json = ?, attempts = ?, last_ip = ?, last_message = ?,
			    last_error = ?, next_run_at = ?, locked_until = 0, updated_at = ?
			WHERE id = ?`,
			upd.State, *upd.SpecJSON, upd.Attempts, upd.LastIP, upd.LastMessage,
			upd.LastError, upd.NextRunAt, now, id)
	} else {
		res, err = s.db.ExecContext(ctx, `
			UPDATE automation_tasks
			SET state = ?, attempts = ?, last_ip = ?, last_message = ?,
			    last_error = ?, next_run_at = ?, locked_until = 0, updated_at = ?
			WHERE id = ?`,
			upd.State, upd.Attempts, upd.LastIP, upd.LastMessage,
			upd.LastError, upd.NextRunAt, now, id)
	}
	if err != nil {
		return nil, fmt.Errorf("store: 回写自动化任务执行结果失败: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrAutomationNotFound
	}
	return s.GetAutomationTask(ctx, id)
}
