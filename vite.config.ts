import { defineConfig } from 'vite'
import { resolve } from 'path'
import fs from 'fs'

export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        sidepanel: resolve(__dirname, 'src/sidepanel/sidepanel.html'),
        offscreen: resolve(__dirname, 'src/offscreen/offscreen.html'),
        background: resolve(__dirname, 'src/background/serviceWorker.ts'),
        content: resolve(__dirname, 'src/content/content.ts')
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === 'background') return 'background.js'
          if (chunkInfo.name === 'content') return 'content.js'
          return 'assets/[name]-[hash].js'
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: (assetInfo) => {
          if (assetInfo.name?.endsWith('.css')) {
            return 'assets/[name]-[hash].[ext]'
          }
          return 'assets/[name]-[hash].[ext]'
        },
        // Keep ES format for module service worker
        format: 'es'
      }
    },
    minify: 'esbuild'
  },
  publicDir: 'public',
  plugins: [
    {
      name: 'extension-postbuild',
      closeBundle: () => {
        // Fix HTML files moved to root
        const htmlMappings = [
          { srcRel: 'src/sidepanel/sidepanel.html', dest: 'dist/sidepanel.html' },
          { srcRel: 'src/offscreen/offscreen.html', dest: 'dist/offscreen.html' }
        ]

        for (const { srcRel, dest } of htmlMappings) {
          const srcPath = resolve(__dirname, 'dist', srcRel)
          const destPath = resolve(__dirname, dest)
          if (fs.existsSync(srcPath)) {
            let html = fs.readFileSync(srcPath, 'utf-8')
            // All asset references like ../../assets/ or ../assets/ should become ./assets/
            html = html.replace(/(\.\.\/)+assets\//g, './assets/')
            // Also fix absolute /assets/ inside quotes
            html = html.replace(/(["'])\/assets\//g, '$1./assets/')
            fs.writeFileSync(destPath, html, 'utf-8')
            console.log(`[postbuild] ${srcRel} -> ${dest} fixed`)
          }
        }

        // Clean nested src folder from dist (not needed for extension)
        const nestedSrc = resolve(__dirname, 'dist/src')
        if (fs.existsSync(nestedSrc)) {
          fs.rmSync(nestedSrc, { recursive: true, force: true })
          console.log('[postbuild] cleaned dist/src')
        }

        // Verify critical files exist
        const required = [
          'dist/manifest.json',
          'dist/background.js',
          'dist/content.js',
          'dist/sidepanel.html',
          'dist/offscreen.html',
          'dist/icons/icon-128.png'
        ]
        for (const f of required) {
          const p = resolve(__dirname, f)
          if (!fs.existsSync(p)) {
            console.error(`[postbuild] MISSING ${f}`)
          } else {
            console.log(`[postbuild] OK ${f}`)
          }
        }
      }
    }
  ]
})
