import { defineConfig } from 'vitest/config';
import path from 'node:path';

const root = import.meta.dirname;
const world = (...p: string[]) => path.join(root, 'vendor/starlight-world', ...p);

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@starlight\/(party-sim|party-net)$/, replacement: (_m: string, p: string) => world('packages', p, 'src/index.ts') },
    ],
  },
  test: { environment: 'node', include: ['apps/**/*.test.ts'] },
});
