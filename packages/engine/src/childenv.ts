import type { ResolvedPath } from './binaries.js';

const POSIX_PASSTHROUGH = ['HOME', 'USER', 'TMPDIR'] as const;
// Windows executables (and credential plugins) fail without these.
const WINDOWS_PASSTHROUGH = [
  'USERPROFILE', 'USERNAME', 'SystemRoot', 'SystemDrive', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP',
] as const;

/**
 * Build the environment for a kubectl child from scratch. Nothing is copied
 * wholesale, so KUBERC, KUBECTL_*, proxy and TLS variables cannot leak in.
 * The managed kuberc is passed by flag (see kubercArgs), not by environment.
 * Excluding KUBERC and KUBECTL_KUBERC is deliberate: KUBERC=off conflicts with
 * --kuberc (mutually exclusive error) and KUBECTL_KUBERC=false removes the flag.
 */
export function childEnv(
  resolved: ResolvedPath,
  _kubercPath: string, // deliberately ignored: the kuberc travels in argv via kubercArgs
  kubeconfigPath: string,
  parent: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const names = platform === 'win32' ? WINDOWS_PASSTHROUGH : POSIX_PASSTHROUGH;
  for (const n of names) {
    const v = parent[n];
    if (v !== undefined) env[n] = v;
  }
  env.PATH = resolved.path.join(platform === 'win32' ? ';' : ':');
  env.KUBECONFIG = kubeconfigPath;
  return env;
}

/** argv fragment that points kubectl at the managed kuberc. */
export function kubercArgs(kubercPath: string): string[] {
  return [`--kuberc=${kubercPath}`];
}
