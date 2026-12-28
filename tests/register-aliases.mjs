import { existsSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = process.cwd();

const ALIAS_MAP = [
  { prefix: '@shared/', target: path.join(rootDir, 'shared') },
  { prefix: '@server/', target: path.join(rootDir, 'server') },
];

const tryResolveFile = (basePath) => {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    for (const alias of ALIAS_MAP) {
      if (specifier.startsWith(alias.prefix)) {
        const rel = specifier.slice(alias.prefix.length);
        const resolved = tryResolveFile(path.join(alias.target, rel));
        if (resolved) {
          return { url: resolved, shortCircuit: true };
        }
      }
    }

    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL &&
      context.parentURL.startsWith('file://')
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const resolved = tryResolveFile(path.resolve(parentDir, specifier));
      if (resolved) {
        return { url: resolved, shortCircuit: true };
      }
    }

    return nextResolve(specifier, context);
  },
});
