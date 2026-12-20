package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestWave4TablesAndIdempotentMigration(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "wave4.db")
	st := openTestStoreFile(t, dbPath)
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	// 第二次打开验证完全幂等。
	st = openTestStoreFile(t, dbPath)
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	for _, tbl := range []string{"api_tokens", "oauth_codes", "passkey_credentials"} {
		var name string
		if err := st.DB().QueryRowContext(ctx, `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, tbl).Scan(&name); err != nil {
			t.Fatalf("table %s missing: %v", tbl, err)
		}
	}
}

func TestAPITokenLifecycleOAuthCodesAndTier0Revocation(t *testing.T) {
	st := openTestStoreFile(t, filepath.Join(t.TempDir(), "tokens.db"))
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()

	admin1, err := st.CreateUser(ctx, "admin1", "hash1")
	if err != nil {
		t.Fatal(err)
	}
	admin2, err := st.CreateUser(ctx, "admin2", "hash2")
	if err != nil {
		t.Fatal(err)
	}

	// 1. 静态 API Token CRUD 与按哈希查询。
	exp := time.Now().Add(24 * time.Hour)
	tok, err := st.CreateAPIToken(ctx, NewAPIToken{
		Name:        "ci-bot",
		TokenPrefix: "cfoci_abcd1234",
		TokenHash:   HashAPIToken("cfoci_secret_demo_1"),
		Kind:        TokenKindStatic,
		Scope:       TokenScopeFull,
		AccountIDs:  []string{"acc-1", "acc-1", "acc-2"},
		ExpiresAt:   &exp,
		CreatedBy:   admin2.ID,
	})
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	if !tok.Active || len(tok.AccountIDs) != 2 {
		t.Fatalf("unexpected token: %+v", tok)
	}
	if err := st.TouchAPITokenUsage(ctx, tok.ID, "198.51.100.10"); err != nil {
		t.Fatalf("TouchAPITokenUsage: %v", err)
	}
	fetched, err := st.GetAPITokenByHash(ctx, HashAPIToken("cfoci_secret_demo_1"))
	if err != nil || fetched.LastUsedIP != "198.51.100.10" || fetched.LastUsedAt == nil {
		t.Fatalf("GetAPITokenByHash after touch: got %+v, err=%v", fetched, err)
	}

	// 2. OAuth 授权码单次原子消费防重放。
	codeHash := HashAPIToken("cfoci_code.demo_once")
	if err := st.StoreOAuthCode(ctx, OAuthCode{
		CodeHash:      codeHash,
		ClientID:      "cfoci_cid.demo",
		RedirectURI:   "http://127.0.0.1:9999/cb",
		Scope:         "mcp:full",
		CodeChallenge: "demo_challenge_1234567890123456789012345678901234",
		UserID:        admin2.ID,
		ExpiresAt:     time.Now().Add(5 * time.Minute),
	}); err != nil {
		t.Fatalf("StoreOAuthCode: %v", err)
	}
	consumed, err := st.ConsumeOAuthCode(ctx, codeHash)
	if err != nil || consumed.UserID != admin2.ID || !consumed.Used {
		t.Fatalf("first ConsumeOAuthCode failed: got %+v err=%v", consumed, err)
	}
	if _, err := st.ConsumeOAuthCode(ctx, codeHash); !errors.Is(err, ErrOAuthCodeUsed) {
		t.Fatalf("second ConsumeOAuthCode expected ErrOAuthCodeUsed, got %v", err)
	}

	// 3. OAuth Refresh 轮换原子吊销旧记录，二次轮换被拒。
	oldOAuth, err := st.CreateAPIToken(ctx, NewAPIToken{
		Name:        "OAuth: Demo",
		TokenPrefix: "cfoci_oat.1111",
		TokenHash:   HashAPIToken("cfoci_ort.old"),
		Kind:        TokenKindOAuth,
		Scope:       TokenScopeFull,
		ClientID:    "cfoci_cid.demo",
		CreatedBy:   admin2.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	rotated, err := st.RotateOAuthToken(ctx, oldOAuth.ID, HashAPIToken("cfoci_ort.old"), NewAPIToken{
		Name:        "OAuth: Demo",
		TokenPrefix: "cfoci_oat.2222",
		TokenHash:   HashAPIToken("cfoci_ort.new"),
		Kind:        TokenKindOAuth,
		Scope:       TokenScopeRead,
		ClientID:    "cfoci_cid.demo",
		CreatedBy:   admin2.ID,
	})
	if err != nil || !rotated.Active {
		t.Fatalf("RotateOAuthToken failed: %+v err=%v", rotated, err)
	}
	if oldAfter, _ := st.GetAPIToken(ctx, oldOAuth.ID); oldAfter.Active {
		t.Fatal("old oauth token should be revoked after rotation")
	}
	if _, err := st.RotateOAuthToken(ctx, oldOAuth.ID, HashAPIToken("cfoci_ort.old"), NewAPIToken{
		Name: "dup", TokenPrefix: "cfoci_oat.3333", TokenHash: HashAPIToken("cfoci_ort.dup"), Kind: TokenKindOAuth, Scope: TokenScopeRead, CreatedBy: admin2.ID,
	}); !errors.Is(err, ErrOAuthCodeUsed) {
		t.Fatalf("replayed rotation should return ErrOAuthCodeUsed, got %v", err)
	}

	// 4. Tier 0 禁用 admin2 时，同一事务内不仅删 sessions，还吊销 admin2 名下所有活跃 api_tokens。
	disabled := true
	if _, err := st.UpdateUserAdmin(ctx, admin1.ID, admin2.ID, UserAdminUpdate{Disabled: &disabled}, AuditEntry{
		Action: "user_disable", IP: "127.0.0.1",
	}); err != nil {
		t.Fatalf("UpdateUserAdmin disable: %v", err)
	}
	tokAfter, err := st.GetAPIToken(ctx, tok.ID)
	if err != nil || tokAfter.Active || tokAfter.RevokedAt == nil {
		t.Fatalf("admin2 static api token must be revoked on user disable: %+v err=%v", tokAfter, err)
	}
	rotAfter, err := st.GetAPIToken(ctx, rotated.ID)
	if err != nil || rotAfter.Active || rotAfter.RevokedAt == nil {
		t.Fatalf("admin2 oauth token must be revoked on user disable: %+v err=%v", rotAfter, err)
	}
}

func TestPasskeyStoreCRUDAndCounterUpdate(t *testing.T) {
	st := openTestStoreFile(t, filepath.Join(t.TempDir(), "passkey.db"))
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()

	u, err := st.CreateUser(ctx, "pkadmin", "hash")
	if err != nil {
		t.Fatal(err)
	}
	cnt, err := st.CountPasskeys(ctx)
	if err != nil || cnt != 0 {
		t.Fatalf("initial CountPasskeys = %d, err=%v", cnt, err)
	}

	cred, err := st.CreatePasskey(ctx, PasskeyCredential{
		UserID:         u.ID,
		CredentialID:   []byte("cred-id-bytes-1"),
		PublicKey:      []byte("pub-key-cose-bytes"),
		Attestation:    "none",
		SignCount:      1,
		Transports:     []string{"internal", "hybrid"},
		Name:           "MacBook Touch ID",
		BackupEligible: true,
		BackupState:    true,
	})
	if err != nil {
		t.Fatalf("CreatePasskey: %v", err)
	}
	if cnt, _ := st.CountPasskeys(ctx); cnt != 1 {
		t.Fatalf("CountPasskeys after create = %d, want 1", cnt)
	}
	if err := st.UpdatePasskeyUsage(ctx, cred.CredentialID, 5, true, true); err != nil {
		t.Fatalf("UpdatePasskeyUsage: %v", err)
	}
	reloaded, err := st.GetPasskeyByCredentialID(ctx, cred.CredentialID)
	if err != nil || reloaded.SignCount != 5 || reloaded.LastUsedAt == nil {
		t.Fatalf("reloaded passkey = %+v, err=%v", reloaded, err)
	}
	renamed, err := st.UpdatePasskeyName(ctx, cred.ID, u.ID, "Office MacBook")
	if err != nil || renamed.Name != "Office MacBook" {
		t.Fatalf("UpdatePasskeyName = %+v, err=%v", renamed, err)
	}
	if _, err := st.DeletePasskey(ctx, cred.ID, "wrong-user"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleting another user's passkey should return ErrNotFound, got %v", err)
	}
	if _, err := st.DeletePasskey(ctx, cred.ID, u.ID); err != nil {
		t.Fatalf("DeletePasskey: %v", err)
	}
	if cnt, _ := st.CountPasskeys(ctx); cnt != 0 {
		t.Fatalf("CountPasskeys after delete = %d, want 0", cnt)
	}
}
