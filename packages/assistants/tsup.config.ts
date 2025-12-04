import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  target: 'node20',
  external: [
    '@claude-support/core',
    '@claude-support/memory',
    '@claude-support/context',
    '@claude-support/multiplexer',
  ],
});
