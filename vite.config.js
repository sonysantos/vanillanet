import { defineConfig } from 'vite';

// The app and the site registration page are separate pages.
export default defineConfig({
  build: {
    rollupOptions: {
      input: { main: 'index.html', register: 'register.html' },
    },
  },
});
