package cluster

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/tools/clientcmd"
	clientapi "k8s.io/client-go/tools/clientcmd/api"
)

func fixture(t *testing.T, handler http.HandlerFunc) *Service {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	path := filepath.Join(t.TempDir(), "config")
	config := clientapi.Config{
		Clusters: map[string]*clientapi.Cluster{"fixture": {Server: server.URL}},
		AuthInfos: map[string]*clientapi.AuthInfo{
			"tester": {Token: "fixture-token"},
		},
		Contexts: map[string]*clientapi.Context{
			"alpha": {Cluster: "fixture", AuthInfo: "tester", Namespace: "team"},
			"beta":  {Cluster: "fixture", AuthInfo: "tester"},
		},
		CurrentContext: "alpha",
	}
	if err := clientcmd.WriteToFile(config, path); err != nil {
		t.Fatal(err)
	}
	return New(&clientcmd.ClientConfigLoadingRules{ExplicitPath: path})
}

func TestContexts(t *testing.T) {
	s := fixture(t, http.NotFound)
	got, err := s.Contexts()
	want := ContextList{Current: "alpha", Items: []ContextItem{{"alpha", "team"}, {"beta", "default"}}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("Contexts = %#v, %v; want %#v", got, err, want)
	}
	if _, err := s.Pods(context.Background(), "unknown", "team"); err == nil || !strings.Contains(err.Error(), "unknown") {
		t.Fatalf("unknown context: %v", err)
	}
}

func TestNamespacesAndPodsUseScopedRequests(t *testing.T) {
	s := fixture(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodGet {
			t.Errorf("method = %s", r.Method)
		}
		switch r.URL.Path {
		case "/api/v1/namespaces":
			io.WriteString(w, `{"kind":"NamespaceList","apiVersion":"v1","items":[{"metadata":{"name":"team"}},{"metadata":{"name":"default"}}]}`)
		case "/api/v1/namespaces/team/pods":
			io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","items":[{"metadata":{"name":"example"},"spec":{"containers":[{"name":"web"}],"initContainers":[{"name":"init"}],"ephemeralContainers":[{"name":"debug"}]},"status":{"phase":"Running","containerStatuses":[{"name":"web","ready":true,"restartCount":2}]}}]}`)
		default:
			t.Errorf("path = %s", r.URL.Path)
			http.NotFound(w, r)
		}
	})
	ctx := context.Background()
	namespaces, err := s.Namespaces(ctx, "alpha")
	if err != nil || !reflect.DeepEqual(namespaces, []string{"default", "team"}) {
		t.Fatalf("Namespaces = %v, %v", namespaces, err)
	}
	pods, err := s.Pods(ctx, "alpha", "team")
	want := []Pod{{Name: "example", Phase: "Running", Ready: 1, Total: 1, Restarts: 2, Containers: []string{"web", "init", "debug"}}}
	if err != nil || !reflect.DeepEqual(pods, want) {
		t.Fatalf("Pods = %#v, %v; want %#v", pods, err, want)
	}
}

func TestNamespacedPodAccessStillWorksWhenNamespaceListIsDenied(t *testing.T) {
	s := fixture(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/v1/namespaces" {
			w.WriteHeader(http.StatusForbidden)
			io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","message":"cannot list namespaces","code":403}`)
			return
		}
		io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","items":[]}`)
	})
	ctx := context.Background()
	if _, err := s.Namespaces(ctx, "alpha"); !apierrors.IsForbidden(err) {
		t.Fatalf("Namespaces error = %v", err)
	}
	if pods, err := s.Pods(ctx, "alpha", "team"); err != nil || pods == nil || len(pods) != 0 {
		t.Fatalf("empty Pods = %#v, %v", pods, err)
	}
}

func TestFollowLogsIsScopedAndCancelable(t *testing.T) {
	s := fixture(t, func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.URL.Path != "/api/v1/namespaces/team/pods/example/log" ||
			q.Get("container") != "web" || q.Get("follow") != "true" || q.Get("tailLines") != "200" {
			t.Errorf("unexpected logs URL: %s", r.URL)
		}
		io.WriteString(w, "example log\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream, err := s.OpenLogs(ctx, Scope{"alpha", "team", "example"}, "web", true)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	line := make([]byte, len("example log\n"))
	if _, err := io.ReadFull(stream, line); err != nil || string(line) != "example log\n" {
		t.Fatalf("read = %q, %v", line, err)
	}
	cancel()
	if _, err := stream.Read(make([]byte, 1)); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled read = %v", err)
	}
}
