// Package cluster provides the Kubernetes API operations used by the desktop app.
package cluster

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sort"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	coreclient "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

const requestTimeout = 15 * time.Second

type Service struct {
	rules *clientcmd.ClientConfigLoadingRules
}

func New(rules *clientcmd.ClientConfigLoadingRules) *Service {
	if rules == nil {
		rules = clientcmd.NewDefaultClientConfigLoadingRules()
	}
	return &Service{rules: rules}
}

type ContextItem struct {
	Name      string `json:"name"`
	Namespace string `json:"namespace"`
}

type ContextList struct {
	Current string        `json:"current"`
	Items   []ContextItem `json:"items"`
}

type Scope struct {
	Context   string
	Namespace string
	Pod       string
}

type Pod struct {
	Name       string   `json:"name"`
	Phase      string   `json:"phase"`
	Ready      int      `json:"ready"`
	Total      int      `json:"total"`
	Restarts   int      `json:"restarts"`
	Containers []string `json:"containers"`
}

func (s *Service) load() (*api.Config, error) {
	// Loading rules normally migrate old config files if ~/.kube/config is
	// missing. Disable that write; browsing never modifies local kubeconfig.
	rules := *s.rules
	rules.MigrationRules = nil
	cfg, err := rules.Load()
	if err != nil {
		return nil, fmt.Errorf("load kubeconfig: %w", err)
	}
	return cfg, nil
}

func (s *Service) Contexts() (ContextList, error) {
	cfg, err := s.load()
	if err != nil {
		return ContextList{}, err
	}
	out := ContextList{Current: cfg.CurrentContext, Items: make([]ContextItem, 0, len(cfg.Contexts))}
	for name, kubeContext := range cfg.Contexts {
		namespace := kubeContext.Namespace
		if namespace == "" {
			namespace = "default"
		}
		out.Items = append(out.Items, ContextItem{Name: name, Namespace: namespace})
	}
	sort.Slice(out.Items, func(i, j int) bool { return out.Items[i].Name < out.Items[j].Name })
	return out, nil
}

func (s *Service) core(name string) (*coreclient.CoreV1Client, error) {
	cfg, err := s.load()
	if err != nil {
		return nil, err
	}
	kubeContext := cfg.Contexts[name]
	if name == "" || kubeContext == nil {
		return nil, fmt.Errorf("kubeconfig context %q was not found", name)
	}
	config := clientcmd.NewNonInteractiveClientConfig(*cfg, name, &clientcmd.ConfigOverrides{CurrentContext: name}, s.rules)
	restConfig, err := config.ClientConfig()
	if err != nil {
		return nil, fmt.Errorf("configure context %q: %w", name, err)
	}
	if err := configureOIDC(restConfig, kubeContext.AuthInfo); err != nil {
		return nil, fmt.Errorf("configure OIDC for context %q: %w", name, err)
	}
	restConfig.UserAgent = "kube-workbench"
	return coreclient.NewForConfig(restConfig)
}

func (s *Service) Namespaces(ctx context.Context, contextName string) ([]string, error) {
	client, err := s.core(contextName)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	list, err := client.Namespaces().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list namespaces on %q: %w", contextName, err)
	}
	names := make([]string, 0, len(list.Items))
	for _, ns := range list.Items {
		names = append(names, ns.Name)
	}
	sort.Strings(names)
	return names, nil
}

func (s *Service) Pods(ctx context.Context, contextName, namespace string) ([]Pod, error) {
	if len(validation.IsDNS1123Label(namespace)) != 0 {
		return nil, fmt.Errorf("invalid namespace %q", namespace)
	}
	client, err := s.core(contextName)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	list, err := client.Pods(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list pods in %q on %q: %w", namespace, contextName, err)
	}
	pods := make([]Pod, 0, len(list.Items))
	for _, item := range list.Items {
		pod := Pod{
			Name: item.Name, Phase: string(item.Status.Phase), Total: len(item.Spec.Containers),
			Containers: make([]string, 0, len(item.Spec.Containers)),
		}
		if item.DeletionTimestamp != nil {
			pod.Phase = "Terminating"
		} else if pod.Phase == "" {
			pod.Phase = "Unknown"
		}
		for _, container := range item.Spec.Containers {
			pod.Containers = append(pod.Containers, container.Name)
		}
		for _, container := range item.Spec.InitContainers {
			pod.Containers = append(pod.Containers, container.Name)
		}
		for _, container := range item.Spec.EphemeralContainers {
			pod.Containers = append(pod.Containers, container.Name)
		}
		for _, status := range item.Status.ContainerStatuses {
			if status.Ready {
				pod.Ready++
			}
			pod.Restarts += int(status.RestartCount)
		}
		pods = append(pods, pod)
	}
	sort.Slice(pods, func(i, j int) bool { return pods[i].Name < pods[j].Name })
	return pods, nil
}

func (s *Service) OpenLogs(ctx context.Context, scope Scope, container string, follow bool) (io.ReadCloser, error) {
	if len(validation.IsDNS1123Label(scope.Namespace)) != 0 ||
		len(validation.IsDNS1123Subdomain(scope.Pod)) != 0 ||
		len(validation.IsDNS1123Label(container)) != 0 {
		return nil, errors.New("select a valid namespace, pod and container")
	}
	client, err := s.core(scope.Context)
	if err != nil {
		return nil, err
	}
	tail := int64(200)
	req := client.Pods(scope.Namespace).GetLogs(scope.Pod, &corev1.PodLogOptions{
		Container: container, Follow: follow, TailLines: &tail,
	})
	if !follow {
		req.Timeout(requestTimeout)
	}
	stream, err := req.Stream(ctx)
	if err != nil {
		return nil, fmt.Errorf("open logs for %s/%s (%s): %w", scope.Namespace, scope.Pod, container, err)
	}
	return stream, nil
}
