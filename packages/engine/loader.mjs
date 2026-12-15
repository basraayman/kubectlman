/*
  `npm start` runs the engine straight from its TypeScript sources, because the point of this slice
  is that it boots with `npm start` and nothing else — no bundler, no emit step, no dist/.

  Node strips the types itself. What it will not do is resolve `./auth.js` to `auth.ts`, and the
  sources are written with `.js` specifiers because `verbatimModuleSyntax` and `module: node20`
  require them. So this hook does exactly that one rewrite, for relative specifiers only, and only
  when the `.ts` file is really there. It transforms nothing, writes nothing, and installs no
  dependency: the tests still run through vitest, which resolves the same files its own way.
*/
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, next) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')) {
      const candidate = `${specifier.slice(0, -3)}.ts`;
      if (context.parentURL !== undefined
          && existsSync(fileURLToPath(new URL(candidate, context.parentURL)))) {
        return next(candidate, context);
      }
    }
    return next(specifier, context);
  },
});
