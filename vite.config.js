import { defineConfig } from 'vite';

// The app, the site registration page, and the privacy notice are separate pages.
export default defineConfig({
  build: {
    rollupOptions: {
      input: { main: 'index.html', register: 'register.html', privacy: 'privacy.html' },
    },
  },
});
