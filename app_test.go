package main

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"kube-workbench/internal/cluster"
)

func receiveLog(t *testing.T, events <-chan LogEvent) LogEvent {
	t.Helper()
	select {
	case event := <-events:
		return event
	case <-time.After(5 * time.Second):
		t.Fatal("no log event")
		return LogEvent{}
	}
}

func TestAppShutdownCanPrecedeWailsStartup(t *testing.T) {
	app := newApp()
	app.shutdown(t.Context())
	if err := app.StartLogs("a", "context", "default", "example", "web", true); !errors.Is(err, context.Canceled) {
		t.Fatalf("StartLogs after shutdown = %v", err)
	}
	app.StopLogs("a")
}

func TestLogSessionDeliversTextAndEnd(t *testing.T) {
	events := make(chan LogEvent, 5)
	logs := newLogSessions(func(context.Context, cluster.Scope, string, bool) (io.ReadCloser, error) {
		return io.NopCloser(strings.NewReader("one\n\nlast")), nil
	}, func(event LogEvent) { events <- event })
	if err := logs.start(t.Context(), "a", cluster.Scope{}, "web", false); err != nil {
		t.Fatal(err)
	}
	var text strings.Builder
	for {
		event := receiveLog(t, events)
		if event.ID != "a" || event.Error != "" {
			t.Fatalf("unexpected event: %#v", event)
		}
		text.WriteString(event.Text)
		if event.Done {
			break
		}
	}
	if text.String() != "one\n\nlast" {
		t.Fatalf("log text = %q", text.String())
	}
}

func TestQuietLogSessionSignalsConnectionBeforeOutput(t *testing.T) {
	reader, writer := io.Pipe()
	defer reader.Close()
	defer writer.Close()
	events := make(chan LogEvent, 5)
	logs := newLogSessions(func(context.Context, cluster.Scope, string, bool) (io.ReadCloser, error) {
		return reader, nil
	}, func(event LogEvent) { events <- event })
	if err := logs.start(t.Context(), "a", cluster.Scope{}, "web", true); err != nil {
		t.Fatal(err)
	}
	if event := receiveLog(t, events); !event.Connected || event.ID != "a" || event.Text != "" || event.Done {
		t.Fatalf("connection event = %#v", event)
	}
}

func TestLogSessionRejectsDuplicatesAndStopsRequest(t *testing.T) {
	opened := make(chan context.Context, 1)
	events := make(chan LogEvent, 5)
	logs := newLogSessions(func(ctx context.Context, _ cluster.Scope, _ string, _ bool) (io.ReadCloser, error) {
		opened <- ctx
		<-ctx.Done()
		return nil, ctx.Err()
	}, func(event LogEvent) { events <- event })
	if err := logs.start(t.Context(), "a", cluster.Scope{}, "web", true); err != nil {
		t.Fatal(err)
	}
	ctx := <-opened
	if err := logs.start(t.Context(), "a", cluster.Scope{}, "web", true); err == nil {
		t.Fatal("duplicate id was accepted")
	}
	logs.stop("a")
	select {
	case <-ctx.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("underlying request wasn't canceled")
	}
	if event := receiveLog(t, events); !event.Done || event.Error != "" {
		t.Fatalf("stop event = %#v", event)
	}
}

func TestLogSessionReportsOpenError(t *testing.T) {
	events := make(chan LogEvent, 5)
	logs := newLogSessions(func(context.Context, cluster.Scope, string, bool) (io.ReadCloser, error) {
		return nil, errors.New("access denied")
	}, func(event LogEvent) { events <- event })
	if err := logs.start(t.Context(), "a", cluster.Scope{}, "web", false); err != nil {
		t.Fatal(err)
	}
	if event := receiveLog(t, events); !event.Done || event.Error != "access denied" {
		t.Fatalf("error event = %#v", event)
	}
}
