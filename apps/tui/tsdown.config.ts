import { defineConfig } from 'tsdown'

export default defineConfig([{
  entry: { index: 'lib/types/index.js' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: ['lib/*.js'],
  deps: {
    alwaysBundle: [
      /^@deepseek-ai\/dsh-api-remotes\//u,
      /^@deepseek-ai\/dsh-api-gateway\//u,
      /^@deepseek-ai\/dsh-client-connection\//u,
      /^@deepseek-ai\/dsh-typert-registry\//u,
    ],
    onlyBundle: false,
  },
}, {
  // The Host plugins behind composer suggestions, the `/loop` wakeup tool, memory, and `/swarm`, loaded by the Web
  // profile from these paths; their Host packages stay external and resolve from this package at
  // load time.
  entry: {
    'host/next-prompt': 'lib/types/host/next-prompt.js',
    'host/loop': 'lib/types/host/loop.js',
    'host/memory': 'lib/types/host/memory.js',
    'host/swarm': 'lib/types/host/swarm.js',
  },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: ['lib/host/*.js'],
}])
