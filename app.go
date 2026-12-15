package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
	"unicode/utf8"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"kube-workbench/internal/cluster"
)

type App struct {
	ctx    context.Context
	cancel context.CancelFunc
	kube   *cluster.Service
	logs   *logSessions
	ready  chan struct{}
}

func newApp() *App {
	ctx, cancel := context.WithCancel(context.Background())
	return &App{ctx: ctx, cancel: cancel, kube: cluster.New(nil), ready: make(chan struct{})}
}

func (a *App) startup(ctx context.Context) {
	a.logs = newLogSessions(a.kube.OpenLogs, func(event LogEvent) {
		if a.ctx.Err() == nil {
			runtime.EventsEmit(ctx, "kube:log", event)
		}
	})
	// Wails runs OnStartup asynchronously with the initial page load.
	close(a.ready)
}

func (a *App) shutdown(context.Context) { a.cancel() }

func (a *App) Contexts() (cluster.ContextList, error) { return a.kube.Contexts() }

func (a *App) Namespaces(contextName string) ([]string, error) {
	return a.kube.Namespaces(a.ctx, contextName)
}

func (a *App) Pods(contextName, namespace string) ([]cluster.Pod, error) {
	return a.kube.Pods(a.ctx, contextName, namespace)
}

func (a *App) StartLogs(id, contextName, namespace, pod, container string, follow bool) error {
	select {
	case <-a.ready:
	case <-a.ctx.Done():
		return a.ctx.Err()
	}
	if err := a.ctx.Err(); err != nil {
		return err
	}
	scope := cluster.Scope{Context: contextName, Namespace: namespace, Pod: pod}
	return a.logs.start(a.ctx, id, scope, container, follow)
}

func (a *App) StopLogs(id string) {
	select {
	case <-a.ready:
		a.logs.stop(id)
	default:
		// No session can start before ready is closed.
	}
}

type LogEvent struct {
	ID        string `json:"id"`
	Text      string `json:"text,omitempty"`
	Error     string `json:"error,omitempty"`
	Connected bool   `json:"connected,omitempty"`
	Done      bool   `json:"done,omitempty"`
}

type openLogs func(context.Context, cluster.Scope, string, bool) (io.ReadCloser, error)

type logSessions struct {
	mu       sync.Mutex
	sessions map[string]context.CancelFunc
	open     openLogs
	emit     func(LogEvent)
}

func newLogSessions(open openLogs, emit func(LogEvent)) *logSessions {
	return &logSessions{sessions: make(map[string]context.CancelFunc), open: open, emit: emit}
}

func (s *logSessions) start(parent context.Context, id string, scope cluster.Scope, container string, follow bool) error {
	if id == "" {
		return errors.New("log session ID is required")
	}
	s.mu.Lock()
	if _, exists := s.sessions[id]; exists {
		s.mu.Unlock()
		return fmt.Errorf("log session %q is already running", id)
	}
	ctx, cancel := context.WithCancel(parent)
	s.sessions[id] = cancel
	s.mu.Unlock()

	go func() {
		err := s.read(ctx, id, scope, container, follow)
		event := LogEvent{ID: id, Done: true}
		if err != nil && ctx.Err() == nil {
			event.Error = err.Error()
		}
		cancel()
		s.mu.Lock()
		delete(s.sessions, id)
		s.mu.Unlock()
		s.emit(event)
	}()
	return nil
}

func (s *logSessions) stop(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if cancel := s.sessions[id]; cancel != nil {
		cancel()
	}
}

func (s *logSessions) read(ctx context.Context, id string, scope cluster.Scope, container string, follow bool) error {
	body, err := s.open(ctx, scope, container, follow)
	if err != nil {
		return err
	}
	defer body.Close()
	if err := ctx.Err(); err != nil {
		return err
	}
	s.emit(LogEvent{ID: id, Connected: true})

	buf := make([]byte, 8192)
	var carry int
	for {
		n, readErr := body.Read(buf[carry:])
		data := buf[:carry+n]
		complete := len(data)
		if readErr == nil {
			// Network reads can split a UTF-8 rune. Preserve the final partial
			// rune for the next chunk before JSON encodes it.
			for i := len(data) - 1; i >= 0 && len(data)-i < utf8.UTFMax; i-- {
				if utf8.RuneStart(data[i]) {
					if !utf8.FullRune(data[i:]) {
						complete = i
					}
					break
				}
			}
		}
		if complete > 0 && ctx.Err() == nil {
			s.emit(LogEvent{ID: id, Text: string(data[:complete])})
		}
		carry = copy(buf, data[complete:])
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}
