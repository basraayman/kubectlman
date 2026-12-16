/**
 * Electron fuses: the ones this app turns off, and the one the design names by itself.
 *
 * > "No stdio shim built on `ELECTRON_RUN_AS_NODE`. That fuse is the one Electron's own guidance
 * > says to disable."                    — docs/superpowers/specs/…-kubectlman-design.md, § MCP
 *
 * With `RunAsNode` left on, `ELECTRON_RUN_AS_NODE=1 /path/to/kubectlman` is a Node interpreter
 * that runs whatever script it is handed. Once this app is signed and notarized that interpreter
 * is a *trusted* one: anything already on the machine can borrow the signature, and launch-agent
 * persistence, Gatekeeper and TCC all read the binary's identity rather than the script it is
 * running. Nothing in `main.ts` can close it, because `main.ts` does not execute at all when the
 * binary is borrowed that way. The fuse is the only answer, which is why the design names it.
 *
 * Measured, not assumed, on Electron 45.7.0: with the fuse ENABLE,
 * `ELECTRON_RUN_AS_NODE=1 Electron -e 'console.log(process.version)'` printed `v24.23.0`. With it
 * DISABLE the same command runs no script at all.
 *
 * Fuses live in the Electron binary rather than in a config file, so this is applied to a built
 * binary: `npm run app:fuses` for the development one, and the packaging task's `afterPack` hook
 * for the real one. This module is the single definition both use.
 *
 * WHAT IS DELIBERATELY NOT SET, so the omissions are decisions rather than oversights:
 *
 * - `OnlyLoadAppFromAsar` and `EnableEmbeddedAsarIntegrityValidation` need a packaged asar and
 *   would stop the development binary loading anything. They belong to packaging, and belong
 *   turned ON there.
 * - `EnableCookieEncryption`: the window runs in an in-memory session and the page sets no cookie,
 *   so there is no cookie store. Left inherited rather than set to a value that claims to protect
 *   something that does not exist.
 * - `LoadBrowserProcessSpecificV8Snapshot` and `WasmTrapHandlers` are not security fuses.
 */

import { FuseV1Options, FuseVersion, type FuseConfig } from '@electron/fuses';

export const FUSES: FuseConfig = {
  version: FuseVersion.V1,
  /**
   * macOS keeps the fuse wire inside a signed binary, so flipping it invalidates the signature.
   * The development binary is ad-hoc signed, and this re-signs it the same way. A real identity
   * is the packaging task's problem.
   */
  resetAdHocDarwinSignature: process.platform === 'darwin',

  /** The one the design names. A signed build must never be a general-purpose Node. */
  [FuseV1Options.RunAsNode]: false,

  /** `NODE_OPTIONS=--require ./x.js` is the same borrowing through another door. */
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,

  /** `--inspect` attaches a debugger to the main process, which holds the launch token. */
  [FuseV1Options.EnableNodeCliInspectArguments]: false,

  /**
   * Nothing in this app is loaded over `file://`: the splash is a `data:` URL and the UI is HTTP
   * from the service. Choosing a `data:` splash over a bundled HTML file is what makes this
   * free — see the comment on `splash()` in main.ts.
   */
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
};
