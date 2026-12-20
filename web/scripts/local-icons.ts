import { icons as tabler } from '@iconify-json/tabler'
import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

const VIRTUAL_ID = '\0cfoci-local-icons'

/**
 * Collect literal `tabler:<name>` icons at build time and bundle them with
 * `@iconify/vue/offline` so runtime never performs external icon fetches under strict CSP.
 */
export function localIcons(srcDir: string): Plugin {
  return {
    name: 'cfoci-local-icons',
    enforce: 'pre',
    resolveId(id) {
      if (id === '@iconify/vue') return VIRTUAL_ID
      return undefined
    },
    load(id) {
      if (id !== VIRTUAL_ID) return undefined
      const icons: Record<string, unknown> = {}
      const tablerIcons = tabler.icons as Record<string, unknown>
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) {
            walk(full)
          } else if (entry.isFile() && /\.(vue|ts|js)$/.test(entry.name)) {
            this.addWatchFile(full)
            const content = fs.readFileSync(full, 'utf8')
            for (const match of content.matchAll(/tabler:([a-z0-9-]+)/g)) {
              const name = match[1]
              if (!name) continue
              if (!tablerIcons[name]) {
                this.error(`Unknown Tabler icon in ${path.relative(srcDir, full)}: tabler:${name}`)
              }
              icons[name] = tablerIcons[name]
            }
          }
        }
      }
      walk(srcDir)
      const { width, height, prefix } = tabler
      return `import { Icon, addCollection } from '@iconify/vue/offline'\naddCollection(${JSON.stringify({ prefix, width, height, icons })})\nexport { Icon }\n`
    }
  }
}
