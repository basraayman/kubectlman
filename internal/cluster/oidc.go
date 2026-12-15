package cluster

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"

	_ "k8s.io/client-go/plugin/pkg/client/auth/oidc"
	"k8s.io/client-go/rest"
)

func configureOIDC(config *rest.Config, user string) error {
	auth := config.AuthProvider
	if auth == nil || auth.Name != "oidc" || config.ExecProvider != nil {
		// Leave mixed exec/auth-provider configurations for client-go to reject.
		return nil
	}

	// client-go's built-in OIDC cache keys on cluster, issuer and OAuth client
	// ID. Include the kubeconfig user and credential snapshot so two accounts
	// sharing those three values cannot reuse one another's tokens.
	snapshot, err := json.Marshal(auth.Config)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(append([]byte(user+"\x00"), snapshot...))
	cacheKey := fmt.Sprintf("%s#%x", config.Host, digest)

	// nil selects client-go's no-op persister. Refreshed tokens remain in the
	// OIDC provider's in-memory cache; the kubeconfig file is never rewritten.
	provider, err := rest.GetAuthProvider(cacheKey, auth, nil)
	if err != nil {
		return err
	}
	config.AuthProvider = nil
	config.AuthConfigPersister = nil
	config.Wrap(provider.WrapTransport)
	return nil
}
