import { defineConfig } from 'vite';

// Relative base so the build works from any GitHub Pages project path
// (https://user.github.io/flrh-reader/) as well as from a domain root.
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    sourcemap: false,
    assetsDir: 'assets',
  },
  server: {
    port: 5173,
  },
});
