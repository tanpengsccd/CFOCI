package backupsvc

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ocicore/internal/auth"
	"ocicore/internal/cryptobox"
	"ocicore/internal/ociclient"
	"ocicore/internal/proxypool"
	"ocicore/internal/store"
)

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	key := make([]byte, cryptobox.KeySize)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	box, err := cryptobox.New(key)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "backup-test.db"), box)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestEncryptedBackupExportDryRunAndAtomicRestore(t *testing.T) {
	ctx := context.Background()
	src := openTestStore(t)

	// 构造真实 RSA 私钥与各类敏感凭据
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	privPEM := string(pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(priv),
	}))
	proxyPass := "proxy-super-secret-8899"
	sshSecret := "ssh-super-secret-pass-7766"
	cfToken := "cf-super-secret-token-5544"
	tgToken := "123456:tg-super-secret-token-3322"
	passphrase := "StrongBackupPassphrase#2026!"

	p, err := src.CreateProxy(ctx, proxypool.Parsed{
		Label: "exit-1", Scheme: "http", Host: "198.51.100.10", Port: 8080,
		Username: "puser", Password: proxyPass,
	})
	if err != nil {
		t.Fatal(err)
	}
	acc, err := src.CreateAccount(ctx, store.NewAccount{
		Alias:           "prod-tokyo",
		Code:            "TYO",
		ColorIndex:      1,
		TenancyOCID:     "ocid1.tenancy.oc1..aaaabackup1",
		UserOCID:        "ocid1.user.oc1..aaaabackup1",
		Fingerprint:     ociclient.FingerprintOf(&priv.PublicKey),
		PrivateKeyPEM:   privPEM,
		DefaultRegion:   "ap-tokyo-1",
		CompartmentOCID: "ocid1.tenancy.oc1..aaaabackup1",
		ProxyID:         p.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := src.CreateChannel(ctx, store.NewChannel{
		Kind: "webhook", Name: "ops-hook",
		Config: map[string]string{"url": "https://example.com/hook", "secret": "hook-secret-111"},
		Events: []string{"danger_operation"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := src.CreateSshConnection(ctx, store.NewSshConnection{
		Name: "tokyo-vm", AccountID: acc.ID, Host: "198.51.100.20", Port: 22,
		Username: "ubuntu", AuthType: store.SSHAuthPassword, Secret: sshSecret,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := src.CreateAutomationTask(ctx, store.AutomationTask{
		Kind: store.AutoKindIPRotate, AccountID: acc.ID, Region: "ap-tokyo-1",
		InstanceID: "ocid1.instance.oc1..demo1", InstanceName: "vm-1",
		SpecJSON: `{"ipVersion":"ipv4"}`, IntervalSec: 60,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := src.CreateHuntTask(ctx, store.HuntTask{
		AccountID: acc.ID, Region: "ap-tokyo-1", Name: "arm-hunt",
		Spec: `{"shape":"VM.Standard.A1.Flex"}`, IntervalSeconds: 60,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := src.CreateCapacityWatch(ctx, store.CapacityWatch{
		AccountID: acc.ID, Region: "ap-tokyo-1", AvailabilityDomain: "AD-1",
		Shape: "VM.Standard.A1.Flex", Ocpus: 2, MemoryGB: 12,
	}); err != nil {
		t.Fatal(err)
	}
	if err := src.SetCFToken(ctx, cfToken); err != nil {
		t.Fatal(err)
	}
	if err := src.SetTGBotToken(ctx, tgToken); err != nil {
		t.Fatal(err)
	}

	// 1. 短口令必须拒绝
	if _, err := Export(ctx, src, "short123", "v3.0.0", false); !errors.Is(err, ErrWeakPassphrase) {
		t.Fatalf("short passphrase err = %v, want ErrWeakPassphrase", err)
	}

	// 2. 导出加密包并验证外层 JSON 零明文秘密泄露
	env, err := Export(ctx, src, passphrase, "v3.0.0", false)
	if err != nil {
		t.Fatalf("Export: %v", err)
	}
	if env.Format != BackupFormatV1 || env.KDF != BackupKDFName {
		t.Fatalf("unexpected envelope header: %+v", env)
	}
	rawJSON, err := json.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	rawStr := string(rawJSON)
	for _, secret := range []string{
		"BEGIN RSA PRIVATE KEY",
		privPEM[:64],
		proxyPass,
		sshSecret,
		cfToken,
		tgToken,
		"hook-secret-111",
		passphrase,
	} {
		if strings.Contains(rawStr, secret) {
			t.Fatalf("exported backup JSON leaked plaintext secret %q", secret)
		}
	}

	// 3. 在另一个独立实例（不同主密钥！）准备管理员账号与活跃会话，验证 Tier 0 不破坏当前会话
	dst := openTestStore(t)
	pwHash, err := auth.HashPassword("admin-secret-password-123")
	if err != nil {
		t.Fatal(err)
	}
	adminUser, err := dst.CreateUser(ctx, "rootadmin", pwHash)
	if err != nil {
		t.Fatal(err)
	}
	if err := dst.CreateSession(ctx, adminUser.ID, "active-admin-session-token", "127.0.0.1", "test-ua", time.Hour, true); err != nil {
		t.Fatal(err)
	}

	// 4. 错误口令必须被拒
	if _, err := DryRun(ctx, dst, env, "WrongPassphrase#2026!", "replace"); !errors.Is(err, ErrInvalidBackup) {
		t.Fatalf("wrong passphrase err = %v, want ErrInvalidBackup", err)
	}

	// 5. 篡改密文必须被 GCM 认证硬拒收
	tampered := *env
	ctBytes, err := base64.StdEncoding.DecodeString(env.Ciphertext)
	if err != nil {
		t.Fatal(err)
	}
	ctBytes[len(ctBytes)/2] ^= 0xff
	tampered.Ciphertext = base64.StdEncoding.EncodeToString(ctBytes)
	if _, err := DryRun(ctx, dst, &tampered, passphrase, "replace"); !errors.Is(err, ErrInvalidBackup) {
		t.Fatalf("tampered ciphertext err = %v, want ErrInvalidBackup", err)
	}

	// 6. dry-run 成功且绝对零落库
	dryRes, err := DryRun(ctx, dst, env, passphrase, "replace")
	if err != nil {
		t.Fatalf("DryRun: %v", err)
	}
	if !dryRes.OK || dryRes.Counts.Accounts != 1 || dryRes.Counts.SshConnections != 1 || dryRes.Counts.Proxies != 1 {
		t.Fatalf("unexpected dry-run result: %+v", dryRes)
	}
	if accs, _ := dst.ListAccounts(ctx); len(accs) != 0 {
		t.Fatalf("dry-run mutated accounts table: got %d", len(accs))
	}

	// 7. 原子恢复（replace 模式）到不同主密钥的目标实例
	restored, err := Import(ctx, dst, env, passphrase, "replace")
	if err != nil {
		t.Fatalf("Import: %v", err)
	}
	if restored.Accounts != 1 || restored.Proxies != 1 || restored.SshConnections != 1 || restored.NotifyChannels != 1 {
		t.Fatalf("unexpected restored counts: %+v", restored)
	}

	// Tier 0 断言：管理员与活跃会话完好无损
	if u, err := dst.GetUser(ctx, adminUser.ID); err != nil || u.Username != "rootadmin" {
		t.Fatalf("admin user damaged after restore: u=%+v err=%v", u, err)
	}
	if sess, err := dst.GetSession(ctx, "active-admin-session-token"); err != nil || sess.UserID != adminUser.ID {
		t.Fatalf("active admin session damaged after restore: sess=%+v err=%v", sess, err)
	}

	// 验证所有凭据均已使用目标实例新主密钥重新加密并可正确解密
	creds, err := dst.Credentials(ctx, acc.ID)
	if err != nil || creds.TenancyOCID != acc.TenancyOCID {
		t.Fatalf("restored account credentials failed: %v", err)
	}
	sshList, err := dst.ListSshConnections(ctx)
	if err != nil || len(sshList) != 1 {
		t.Fatalf("restored ssh list: %+v err=%v", sshList, err)
	}
	sshSec, err := dst.GetSshConnectionSecret(ctx, sshList[0].ID)
	if err != nil || sshSec.Secret != sshSecret {
		t.Fatalf("restored ssh secret mismatch: got %q err=%v", sshSec.Secret, err)
	}
	if gotCF, err := dst.GetCFToken(ctx); err != nil || gotCF != cfToken {
		t.Fatalf("restored CF token = %q err=%v, want %q", gotCF, err, cfToken)
	}
	if gotTG, err := dst.GetTGBotToken(ctx); err != nil || gotTG != tgToken {
		t.Fatalf("restored TG token = %q err=%v, want %q", gotTG, err, tgToken)
	}
}
