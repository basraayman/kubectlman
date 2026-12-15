package cluster

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"
)

func TestLiveSmoke(t *testing.T) {
	name := os.Getenv("KUBE_WORKBENCH_SMOKE_CONTEXT")
	if name == "" {
		t.Skip("set KUBE_WORKBENCH_SMOKE_CONTEXT to test an existing cluster")
	}
	s := New(nil)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	contexts, err := s.Contexts()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, item := range contexts.Items {
		found = found || item.Name == name
	}
	if !found {
		t.Fatalf("context %q is not in kubeconfig", name)
	}
	namespaces, err := s.Namespaces(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("loaded %d namespaces", len(namespaces))

	pods, err := s.Pods(ctx, name, "kube-system")
	if err != nil {
		t.Fatal(err)
	}
	for _, pod := range pods {
		if !strings.HasPrefix(pod.Name, "coredns-") || pod.Ready == 0 || len(pod.Containers) == 0 {
			continue
		}
		scope := Scope{Context: name, Namespace: "kube-system", Pod: pod.Name}
		for _, follow := range []bool{false, true} {
			if err := smokeRead(ctx, s, scope, pod.Containers[0], follow); err != nil {
				t.Fatalf("read logs (follow=%t): %v", follow, err)
			}
		}
		t.Logf("read recent and following logs from a live CoreDNS pod (%d system pods listed)", len(pods))
		return
	}
	t.Fatal("no ready CoreDNS pod found for the log smoke test")
}

func smokeRead(ctx context.Context, s *Service, scope Scope, container string, follow bool) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stream, err := s.OpenLogs(ctx, scope, container, follow)
	if err != nil {
		return err
	}
	defer stream.Close()
	if _, err := io.ReadFull(stream, make([]byte, 1)); err != nil {
		return err
	}
	if follow {
		cancel()
		if _, err := io.Copy(io.Discard, stream); !errors.Is(err, context.Canceled) {
			return errors.New("following log request did not end on cancellation")
		}
	}
	return nil
}
