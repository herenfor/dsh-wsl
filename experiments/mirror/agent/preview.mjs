// Read-only pre-install descriptions, using the same document and image reader as DSH's plugin page.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
// Read a bounded, integrity-checked npm archive without installing it or extracting files to disk.
export async function registryFiles(name, version, readmeName, signal) {
  const meta = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, { signal })
  if (!meta.ok) throw new Error(`npm metadata: HTTP ${meta.status}`)
  const manifest = await meta.json(), dist = manifest.dist
  if (manifest.name !== name || manifest.version !== version || new URL(dist.tarball).origin !== 'https://registry.npmjs.org') throw new Error('Unexpected npm package source')
  const response = await fetch(dist.tarball, { signal })
  if (!response.ok) throw new Error(`npm archive: HTTP ${response.status}`)
  const chunks = []; let size = 0
  for await (const chunk of response.body) { size += chunk.length; if (size > 8 * 1024 * 1024) { await response.body.cancel().catch(() => {}); throw new Error('Plugin archive exceeds preview limit') }; chunks.push(chunk) }
  const bytes = Buffer.concat(chunks)
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (!dist.integrity?.split(/\s+/).includes(integrity)) throw new Error('Plugin archive integrity mismatch')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-preview-'))
  const cleanup = () => rm(dir, { recursive: true, force: true })
  try {
    const file = join(dir, 'package.tgz'); await writeFile(file, bytes)
    const listed = await run('tar', ['-tzf', file], { signal, timeout: 5000, maxBuffer: 1024 * 1024 })
    const names = new Set(listed.stdout.split('\n').filter(n => n.startsWith('package/')).map(n => n.slice(8)))
    const files = { key: `npm-archive:${name}@${version}`,
      async read(path, maxBytes) {
        if (!names.has(path) || path.split('/').some(part => part === '..' || part === '.') || path.startsWith('/')) return undefined
        return (await run('tar', ['-xOzf', file, '--', `package/${path}`], { signal, timeout: 5000, maxBuffer: maxBytes, encoding: 'buffer' })).stdout
      },
      async readme(path, maxBytes) {
        const prefix = path ? path + '/' : ''
        const selected = readmeName([...names].filter(n => n.startsWith(prefix) && !n.slice(prefix.length).includes('/')).map(n => n.slice(prefix.length)))
        return selected ? { path: prefix + selected, bytes: await files.read(prefix + selected, maxBytes) } : undefined
      },
    }
    return { files, cleanup }
  } catch (error) { await cleanup(); throw error }
}

export function registerPreview(ctx) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'wsl-agent: cancel document reads')
  let reader
  const loadReader = async () => {
    if (reader) return reader
    const host = createRequire(process.argv[1])
    let manager
    for (const name of ['@deepseek-ai/dsh-plugin-manager', 'dsh-plugin-manager']) { try { manager = host.resolve(name); break } catch {} }
    if (!manager) throw new Error('The WSL Host has no plugin document reader')
    return reader = await import(pathToFileURL(createRequire(manager).resolve('@deepseek-ai/dsh-plugin-detail')).href)
  }
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/wsl-bridge/plugin-preview', async handler(req, res) {
    const admission = ctx.get('connection')?.admit(req)
    if (!admission || 'rejection' in admission) { res.writeHead(admission?.rejection ?? 403); res.end(); return }
    const json = value => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    try {
      const query = new URL(req.url, 'http://localhost').searchParams
      const name = query.get('name'), version = query.get('version')
      if (!/^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/.test(name ?? '') || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version ?? '')) return json({ error: 'An exact npm package and version are required for preview' })
      const { npmFiles, NPM_FILE_SOURCES, languageChain, readPackageDocument, detailImage, readmeName } = await loadReader()
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(20000)])
      let archive
      try { archive = await registryFiles(name, version, readmeName, signal) } catch { signal.throwIfAborted() }
      const files = archive?.files ?? npmFiles(name, version, NPM_FILE_SOURCES, { timeoutMs: 5000, lifetime: lifetime.signal })
      try {
      if (query.has('image')) {
        const image = detailImage(query.get('document') ?? '', query.get('image'))
        const bytes = image && await files.read(image.path, 4 * 1024 * 1024, signal)
        if (!bytes) { res.writeHead(404); res.end(); return }
        res.writeHead(200, { 'content-type': image.mediaType, 'cache-control': 'no-store' }); res.end(bytes); return
      }
      const document = await readPackageDocument(files, '', languageChain(query.get('language') ?? 'en'), 1024 * 1024, signal)
      json({ detail: document ? { status: 'found', ...document } : { status: 'none' } })
      } finally { await archive?.cleanup() }
    } catch (error) { json({ error: error.message }) }
  } }), 'wsl-agent: pre-install plugin description')
}
