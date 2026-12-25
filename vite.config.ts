import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8')
);

const localDanmakuSrc = path.resolve(__dirname, '../Danmaku/src/index.js');
const useLocalDanmaku =
  process.env.NOCTA_LOCAL_DANMAKU === '1' && fs.existsSync(localDanmakuSrc);
const nodeModulesDanmakuSrc = path.resolve(__dirname, 'node_modules/danmaku/src/index.js');
const danmakuEntry = useLocalDanmaku
  ? localDanmakuSrc
  : fs.existsSync(nodeModulesDanmakuSrc)
  ? nodeModulesDanmakuSrc
  : null;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  define: {
    'process.env': {},
    __APP_VERSION__: JSON.stringify(pkg.version || '0.1.0'),
  },
  build: {
    target: ['es2022', 'safari16'],
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (!normalized.includes('/node_modules/')) return undefined;
          if (
            normalized.includes('/node_modules/react/') ||
            normalized.includes('/node_modules/react-dom/') ||
            normalized.includes('/node_modules/react-router') ||
            normalized.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react';
          }
          if (
            normalized.includes('/node_modules/@tauri-apps/') ||
            normalized.includes('/node_modules/tauri-plugin-libmpv-api/')
          ) {
            return 'vendor-tauri';
          }
          if (normalized.includes('/node_modules/lucide-react/')) {
            return 'vendor-icons';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // 忽略 src-tauri 目录，避免 Rust 编译 target 时产生/锁定的可执行文件触发 EBUSY 异常
      ignored: ['**/src-tauri/**'],
    },
    fs: {
      // 仅在显式开启 NOCTA_LOCAL_DANMAKU=1 且存在同级 ../Danmaku 源码时放行上级目录
      allow: useLocalDanmaku ? ['..'] : ['.'],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // 默认固定指向 node_modules/danmaku/src/index.js（防止回退到旧版 dist）；仅 NOCTA_LOCAL_DANMAKU=1 时切换同级 ../Danmaku
      ...(danmakuEntry ? { danmaku: danmakuEntry } : {}),
    },
  },
  optimizeDeps: {
    ...(danmakuEntry ? { exclude: ['danmaku'] } : {}),
  },
});
