import path from 'path';
import { defineConfig } from '@lark-apaas/coding-preset-vite-react';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'client/src'),
    },
  },
  server: {
    watch: {
      ignored: ['**/logs/**', '**/scratch/**', '**/.git/**'],
    },
  },
});
