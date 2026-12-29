/** The page itself: its files, and the headers they go out with. */

import fs from 'node:fs';
import path from 'node:path';
import { resolvePublicDir } from '../paths.js';
import type { Shared } from './shared.js';

// Found from the folder above this one, where the service is: see there for the two places it can be.
const publicDir = resolvePublicDir(new URL('../service.js', import.meta.url).href);

export const pageFile = (name: string): string => fs.readFileSync(path.join(publicDir, name), 'utf8');

/**
 * The page's own files, as an allowlist rather than a directory walk: no URL ever becomes part of
 * a filesystem path, so there is no traversal to get wrong. Read per request on purpose — the
 * point of a page with no build step is that editing it and reloading is the whole edit cycle.
 */
const PAGE: ReadonlyMap<string, { file: string; type: string }> = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.css', { file: 'app.css', type: 'text/css; charset=utf-8' }],
  // Its code. The names are what is in that folder when the engine starts, not what a URL asks for.
  ...fs.readdirSync(path.join(publicDir, 'page')).map((name) =>
    [`/page/${name}`, { file: `page/${name}`, type: 'text/javascript; charset=utf-8' }] as const),
  /*
   * Monaco, made out of `node_modules` by `packages/engine/scripts/vendor-monaco.mjs` and served
   * like the rest of the page: behind the bearer, as two literal entries in this allowlist, with no
   * URL ever becoming part of a path. It is two files because a part it fetched later would come
   * without a bearer and be answered 401 -- see that script's header.
   *
   * ABSENT in a tree where the vendor step has not run, which is a state the page is told about
   * rather than one it discovers as a blank pane: `GET /vendor/monaco/monaco.js` then answers 503
   * with a reason naming the command to run.
   */
  ['/vendor/monaco/monaco.css', { file: 'vendor/monaco/monaco.css', type: 'text/css; charset=utf-8' }],
  ['/vendor/monaco/monaco.js', { file: 'vendor/monaco/monaco.js', type: 'text/javascript; charset=utf-8' }],
  // The terminal, made the same way by `scripts/vendor-xterm.mjs`.
  ['/vendor/xterm/xterm.css', { file: 'vendor/xterm/xterm.css', type: 'text/css; charset=utf-8' }],
  ['/vendor/xterm/xterm.js', { file: 'vendor/xterm/xterm.js', type: 'text/javascript; charset=utf-8' }],
]);

/**
 * Headers for every byte of the page. The page fetches its own CSS and JS as text, because a
 * browser cannot put a bearer on a `<link>`, a `<script src>` or an import. It inserts the CSS as
 * an inline element and hands each JS file to the browser as a blob, so `'unsafe-inline'` and
 * `blob:` are not avoidable here. A blob is made by a script that already runs in this page, so
 * that opens no door the first one had closed. What the policy still buys is the
 * part that matters for a workbench that renders command output: with `default-src 'none'` and
 * `connect-src 'self'`, nothing the page displays can fetch, frame or beacon to another origin.
 *
 * `font-src data:` is for Monaco's codicon font, which its stylesheet inlines as a `data:` URL.
 * Without it the font falls through to `default-src 'none'` and is refused -- measured, in those
 * words: "'font-src' was not explicitly set, so 'default-src' is used as a fallback. The action
 * has been blocked." A `data:` font is bytes out of a file this app already serves over this same
 * connection; it reaches no origin, which is the property the rest of this policy exists to keep.
 * Workers are refused by name, because without it `script-src blob:` would let them in: see
 * `packages/engine/scripts/vendor-monaco.mjs`.
 */
export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline' blob:; worker-src 'none'; " +
    "style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; " +
    "form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export function pageRoutes({ app }: Shared): void {
  // The page. Behind the same hook as everything else: see the comment in it.
  for (const [url, { file, type }] of PAGE) {
    app.get(url, async (_req, reply) => {
      try {
        // Before the type is set, which the answer below doesn't have.
        const text = pageFile(file);
        return reply.headers(PAGE_HEADERS).type(type).send(text);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        // Only the vendored files can be missing from a working tree, and a 503 with the command
        // to run is a better answer than a blank editor pane that nobody can explain.
        return reply.code(503).send({
          error: 'not-vendored',
          reason: `${file} is not in this build; run \`npm run build\` to produce it`,
        });
      }
    });
  }
}
