import { defineConfig } from 'vitest/config';
import path from 'node:path';

const root = import.meta.dirname;
const world = (...p: string[]) => path.join(root, 'vendor/starlight-world', ...p);

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@starlight\/(party-sim|party-net)$/, replacement: (_m: string, p: string) => world('packages', p, 'src/index.ts') },
      { find: /^@starlight\/net-protocol$/, replacement: world('packages/net-protocol/src/index.ts') },
      { find: /^@starlight\/server-core$/, replacement: path.join(root, 'packages/server-core/src/index.ts') },
      { find: /^@starlight\/(content|sim)\//, replacement: (_m: string, p: string) => world('packages', p, 'src') + '/' },
    ],
  },
  test: { environment: 'node', include: ['packages/**/*.test.ts', 'apps/**/*.test.ts'] },
});
