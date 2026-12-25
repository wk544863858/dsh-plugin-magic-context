/**
 * Release-manifest guard.
 *
 * Local development tooling and procedure documents must never leak into the
 * published package: the plugin ships compiled runtime files, vendor assets and
 * user-facing documentation only. The manifest also uses the standard semantic
 * version (no local/prerelease suffix). These are static checks: they read the
 * manifest and docs only and never pack, publish or touch the live profile.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = process.cwd()
const read = (relativePath: string): string => readFileSync(join(root, relativePath), 'utf8')

interface PackageManifest {
  readonly name?: string
  readonly version: string
  readonly files: readonly string[]
}
const manifest = JSON.parse(read('package.json')) as PackageManifest
const lock = JSON.parse(read('package-lock.json')) as {
  readonly version?: string
  readonly packages?: Record<string, { readonly version?: string }>
}

describe('release manifest guard', () => {
  it('uses a standard semantic version consistently across manifest, lockfile and changelog', () => {
    expect(manifest.version).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
    expect(manifest.version).not.toMatch(/[-+]/)
    expect(lock.version, 'package-lock top-level version').toBe(manifest.version)
    expect(lock.packages?.['']?.version, 'package-lock root package version').toBe(manifest.version)
    const escaped = manifest.version.replaceAll('.', '\\.')
    expect(read('CHANGELOG.md')).toMatch(new RegExp(`^## \\[${escaped}\\]`, 'm'))
  })

  it('keeps local-only scripts, process documents and test material out of the published file list', () => {
    // npm packs only the explicit allowlist, plus package.json/README/LICENSE.
    expect([...manifest.files].sort()).toEqual(['LICENSE', 'NOTICE', 'README.md', 'cordis.patch.yml', 'lib', 'vendor'].sort())
    for (const localOnly of ['scripts', 'docs', 'tests', 'tools', 'dist', '.tmp-pack-cache', 'docs/dev-hot-reload.md', 'scripts/dev-hmr.mjs']) {
      expect(manifest.files, localOnly).not.toContain(localOnly)
    }
  })

  it('keeps the developer-only hot-reload procedure and prerelease version suffixes out of the shipped README', () => {
    const readme = read('README.md')
    expect(readme).not.toMatch(/^#{1,6}\s+.*Develop with hot reload/im)
    expect(readme).not.toMatch(/\bnpm run dev\b/)
    // npm automatically includes README.zh-CN.md even though `files` lists only
    // README.md, so guard both shipped user-facing READMEs against leaking
    // developer-only tooling or prerelease version suffixes.
    for (const shippedReadme of ['README.md', 'README.zh-CN.md']) {
      const text = read(shippedReadme)
      expect(text, shippedReadme).not.toContain('dev-hmr')
      expect(text, shippedReadme).not.toContain('MAGIC_CONTEXT_DEV_HMR')
      expect(text, shippedReadme).not.toMatch(/\b\d+\.\d+\.\d+-local\.\d+\b/)
    }
    // The procedure remains available to contributors from the source checkout.
    const devDoc = read('docs/dev-hot-reload.md')
    expect(devDoc).toContain('# Develop with hot reload')
    expect(devDoc).toContain('not included in the published package')
  })

  it('keeps documented adapter schema fences in sync with the source schema version', () => {
    const version = Number(/export const SCHEMA_VERSION = (\d+)/.exec(read('src/core/stores.ts'))?.[1])
    expect(Number.isInteger(version)).toBe(true)
    expect(version).toBeGreaterThanOrEqual(11)
    const readme = read('README.md')
    expect(readme).toContain(`schema chain is at **v${version}**`)
    expect(readme).toContain(`schema v${version}`)
    expect(readme).not.toContain('schema chain is at **v10**')
    expect(readme).not.toMatch(/schema v10\);/)
  })
})
