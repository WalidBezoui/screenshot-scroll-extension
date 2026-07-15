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
          if (chunkInfo.name === 'sidepanel') return 'assets/sidepanel-[hash].js'
          if (chunkInfo.name === 'offscreen') return 'assets/offscreen-[hash].js'
          return 'assets/[name]-[hash].js'
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: (assetInfo) => {
          if (assetInfo.name?.endsWith('.css')) {
            return 'assets/[name]-[hash].[ext]'
          }
          return 'assets/[name]-[hash].[ext]'
        }
      }
    },
    minify: 'esbuild'
  },
  publicDir: 'public',
  plugins: [
    {
      name: 'move-html-to-root',
      closeBundle: () => {
        const candidates = [
          { srcRel: 'src/sidepanel/sidepanel.html', dest: 'dist/sidepanel.html' },
          { srcRel: 'src/offscreen/offscreen.html', dest: 'dist/offscreen.html' }
        ]
        for (const { srcRel, dest } of candidates) {
          const srcPath = resolve(__dirname, 'dist', srcRel)
          const destPath = resolve(__dirname, dest)
          if (fs.existsSync(srcPath)) {
            let content = fs.readFileSync(srcPath, 'utf-8')
            // Replace any sequence of ../ repeated before assets/ with ./assets/
            content = content.replace(/(\.\.\/)+assets\//g, './assets/')
            // Replace absolute /assets/ that is inside quotes and not already ./assets/
            content = content.replace(/(["'])\/assets\//g, '$1./assets/')
            fs.writeFileSync(destPath, content, 'utf-8')
            console.log(`[move-html] fixed ${srcRel} -> ${dest}`)
          }
        }
      }
    }
  ]
})
