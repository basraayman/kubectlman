/*
  electron-builder's `afterPack` hook: flip the Electron fuses on the binary it just produced.

  WHY HERE AND NOWHERE ELSE. Fuses are bytes inside the Electron binary, not a setting the app can
  read at startup, so there is nothing to flip until a binary exists. `afterPack` is the last hook
  that runs with the unpacked bundle on disk and before anything is signed or wrapped into a dmg,
  nsis installer or AppImage. Flipping afterwards would mean flipping inside an installer.

  WHAT IT APPLIES. `packages/app/src/fuses.ts` is the single definition — read it for why each one
  is off — plus the two that package.json cannot have and this build can:

    OnlyLoadAppFromAsar                    there is now an asar to insist on
    EnableEmbeddedAsarIntegrityValidation  and now a hash of it in a signed Info.plist

  Both were left INHERIT for the development binary, which loads a directory and has no asar at
  all. `docs/status.md` recorded that as a deliberate omission to be closed in packaging. This is
  packaging.

  THE ONE PLATFORM EXCEPTION, which is a correctness matter and not caution. Electron implements
  embedded asar integrity validation on macOS (hashes in `Info.plist`) and Windows (hashes in the
  executable's resources) and NOT on Linux. electron-builder writes the hashes for exactly those
  two. An ENABLE on Linux would be a fuse pointing at data nobody wrote, on the one platform whose
  artifacts cannot be launched from here. It is left INHERIT there, so the Linux
  builds carry one fewer fuse than the other two.

  MACOS SIGNING, since this app is deliberately unsigned. `mac.identity` is `null`, so
  electron-builder does no signing at all — and an arm64 Mach-O with no signature whatsoever is
  killed by the kernel, so "unsigned" cannot mean "no signature". It means AD-HOC: a signature with
  no identity behind it, which satisfies the kernel and tells Gatekeeper nothing. `FUSES` sets
  `resetAdHocDarwinSignature` on darwin, and @electron/fuses re-signs the whole bundle ad-hoc after
  writing the fuse bytes, which is exactly what is needed and the reason `identity` is `null`
  rather than `'-'`: `'-'` makes electron-builder search the keychain first, and on a machine that
  has a Developer ID it would quietly sign a release with it.

  It prints the wire before and after, because a fuse you cannot see is a fuse you are trusting.
*/

const fs = require('node:fs');
const path = require('node:path');

/** Where the Electron executable is inside what electron-builder just packed. */
function executable(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  const name = packager.appInfo.productFilename;
  switch (electronPlatformName) {
    // The `.app` bundle, not the binary inside it: @electron/fuses writes into the Electron
    // Framework and re-signs the bundle, and both need the bundle path.
    case 'darwin':
    case 'mas':
      return path.join(appOutDir, `${name}.app`);
    case 'win32':
      return path.join(appOutDir, `${name}.exe`);
    default:
      return path.join(appOutDir, packager.executableName);
  }
}

module.exports = async function afterPack(context) {
  const { FuseV1Options, FuseState, flipFuses, getCurrentFuseWire } = await import('@electron/fuses');
  // The same module `npm run app:fuses` applies to the development binary, so the two can never
  // drift. It is the BUILT one: this hook runs from `npm run package`, after `npm run build`.
  const { FUSES } = await import('../packages/app/dist/fuses.js');

  const binary = executable(context);
  if (!fs.existsSync(binary)) {
    throw new Error(`afterPack: expected a packed binary at ${binary}`);
  }

  const platform = context.electronPlatformName;

  // node-pty 1.1.0 publishes the program it starts children through as not executable. Before the
  // signature, which @electron/fuses writes below.
  if (platform === 'darwin') {
    const pty = path.join(binary, 'Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds');
    for (const arch of fs.readdirSync(pty)) fs.chmodSync(path.join(pty, arch, 'spawn-helper'), 0o755);
  }

  const asarIntegrity = platform === 'darwin' || platform === 'mas' || platform === 'win32';

  const config = {
    ...FUSES,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    ...(asarIntegrity ? { [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true } : {}),
  };

  const names = Object.fromEntries(
    Object.entries(FuseV1Options)
      .filter(([, v]) => typeof v === 'number')
      .map(([k, v]) => [v, k]),
  );
  const states = Object.fromEntries(Object.entries(FuseState).map(([k, v]) => [v, k]));
  const show = async (when) => {
    const wire = await getCurrentFuseWire(binary);
    const rows = Object.entries(wire)
      .filter(([k]) => k !== 'version')
      .map(([k, v]) => `      ${String(names[k] ?? k).padEnd(38)} ${states[v] ?? v}`);
    console.log(`    fuses ${when} (${platform}/${context.arch}):\n${rows.join('\n')}`);
  };

  await show('before');
  await flipFuses(binary, config);
  await show('after');
  if (!asarIntegrity) {
    console.log('    EnableEmbeddedAsarIntegrityValidation not touched: Electron does not'
      + ' implement it on this platform. It keeps whatever the stock binary shipped, which is'
      + ' DISABLE rather than INHERIT.');
  }
};
