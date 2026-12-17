import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// demo 的 web 产物：dist/（server.ts 直接静态服务；不做 HMR 单端口 —— 够演示用）。
export default defineConfig({
    plugins: [react(), tailwindcss()],
    build: { outDir: 'dist', emptyOutDir: true },
});
