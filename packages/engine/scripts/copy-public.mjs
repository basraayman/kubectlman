/*
  The build's second half. `tsc -p tsconfig.build.json` emits `src/*.ts` into `dist/`; this puts
  the served page beside it, at `dist/public/`.

  Why copy at all, when `dist/` sits inside the package and `../public/` would resolve from there:
  because `dist/` is what ships. The Electron app and anything that packages this later carry that
  one directory, and a `dist/` that answers `GET /` with ENOENT is not a service. Copying is the
  difference between "the build output happens to work while the repository is around it" and "the
  build output is the application".

  Node rather than `cp -r`: the Windows CI leg runs this too.

  The destination is removed first, so a page file deleted in `public/` does not survive in the
  output. A build that keeps yesterday's `app.js` is a build nobody can reason about.
*/
import { cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const from = fileURLToPath(new URL('../public/', import.meta.url));
const to = fileURLToPath(new URL('../dist/public/', import.meta.url));

rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
