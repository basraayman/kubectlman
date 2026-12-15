package cluster

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"k8s.io/client-go/tools/clientcmd"
	clientapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestOIDCKeepsContextsSeparateAndDoesNotRewriteKubeconfig(t *testing.T) {
	fixtureToken := func(subject string) string {
		payload := fmt.Sprintf(`{"exp":%d,"sub":%q}`, time.Now().Add(time.Hour).Unix(), subject)
		return "fixture." + base64.RawURLEncoding.EncodeToString([]byte(payload)) + ".test"
	}
	alpha, beta := fixtureToken("alpha"), fixtureToken("beta")
	var refreshes atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			json.NewEncoder(w).Encode(map[string]string{"token_endpoint": "https://" + r.Host + "/token"})
		case "/token":
			refreshes.Add(1)
			if r.FormValue("refresh_token") != "fixture-refresh" {
				t.Error("OIDC refresh did not use the configured credential")
			}
			json.NewEncoder(w).Encode(map[string]string{
				"access_token": "fixture-access", "token_type": "Bearer",
				"id_token": alpha, "refresh_token": "fixture-rotated",
			})
		case "/api/v1/namespaces/alpha/pods", "/api/v1/namespaces/beta/pods":
			token := alpha
			if r.URL.Path == "/api/v1/namespaces/beta/pods" {
				token = beta
			}
			if r.Header.Get("Authorization") != "Bearer "+token {
				t.Errorf("wrong OIDC identity for %s", r.URL.Path)
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","items":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	auth := func(key, value string) *clientapi.AuthInfo {
		return &clientapi.AuthInfo{AuthProvider: &clientapi.AuthProviderConfig{Name: "oidc", Config: map[string]string{
			"idp-issuer-url": server.URL, "client-id": "fixture",
			"idp-certificate-authority-data": base64.StdEncoding.EncodeToString(ca),
			key:                              value,
		}}}
	}
	path := filepath.Join(t.TempDir(), "config")
	cfg := clientapi.Config{
		Clusters: map[string]*clientapi.Cluster{"fixture": {Server: server.URL, CertificateAuthorityData: ca}},
		AuthInfos: map[string]*clientapi.AuthInfo{
			"alpha": auth("refresh-token", "fixture-refresh"),
			"beta":  auth("id-token", beta),
		},
		Contexts: map[string]*clientapi.Context{
			"alpha": {Cluster: "fixture", AuthInfo: "alpha"},
			"beta":  {Cluster: "fixture", AuthInfo: "beta"},
		},
		CurrentContext: "alpha",
	}
	if err := clientcmd.WriteToFile(cfg, path); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	s := New(&clientcmd.ClientConfigLoadingRules{ExplicitPath: path})
	for _, name := range []string{"alpha", "beta", "alpha"} {
		if _, err := s.Pods(t.Context(), name, name); err != nil {
			t.Fatalf("read pods using %s: %v", name, err)
		}
	}
	if refreshes.Load() != 1 {
		t.Fatal("refreshed OIDC credentials were not reused within the session")
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("OIDC refresh modified kubeconfig")
	}
}
