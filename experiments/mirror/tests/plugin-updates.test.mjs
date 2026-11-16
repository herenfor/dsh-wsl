import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectedInstall, wslBundles } from '../mirror/plugins.mjs'
import { changeSource, BASE } from '../agent/follow.mjs'

test('the registry version shown by inspection is the exact install and expected result, including beta', () => {
  const inspection = { status: 'accepted', kind: 'registry', bundle: true, name: '@herenfor/dsh-tune', version: '0.2.19-beta.1', registry: null }
  const plan = inspectedInstall('@herenfor/dsh-tune@beta', inspection, { name: inspection.name, version: inspection.version })
  assert.equal(plan.spec, '@herenfor/dsh-tune@0.2.19-beta.1')
  assert.deepEqual(plan.options, { enabled: true, saveExact: true, expected: { name: inspection.name, version: inspection.version }, registry: null })
  assert.throws(() => inspectedInstall('@herenfor/dsh-tune@beta', { ...inspection, version: '0.2.19-beta.2' }, plan.options.expected), /changed since inspection/)
  assert.throws(() => inspectedInstall('pkg', { ...inspection, version: undefined }), /no exact package version/)
  assert.throws(() => inspectedInstall('pkg', { ...inspection, bundle: false }), /no DSH bundle/)
  assert.throws(() => inspectedInstall('pkg', { status: 'refused', reason: 'already installed' }), /already installed/)
  assert.deepEqual(inspectedInstall('file:/tmp/pkg.tgz', { status: 'accepted', kind: 'tarball', bundle: null }), { spec: 'file:/tmp/pkg.tgz', options: { enabled: true } })
})

test('the WSL page retains native update support and concrete diagnostics', () => {
  const [card] = wslBundles([{ name: 'plugin', installed: true, update: 'registry', error: { code: 'operation-error', diagnostic: 'tarball extraction failed' } }])
  assert.equal(card.update, 'registry')
  assert.equal(card.error, 'tarball extraction failed')
})

test('following an update pins the same version and keeps a disabled source bundle disabled', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-follow-update-'))
  try {
    const dir = join(home, 'profiles/web'); mkdirSync(dir, { recursive: true })
    const file = join(dir, 'package.json')
    writeFileSync(file, JSON.stringify({ dependencies: { plugin: '0.2.18' }, dsh: { profile: { bundles: [...BASE] } } }))
    const calls = []
    const run = (argv) => {
      calls.push(argv)
      const pkg = JSON.parse(readFileSync(file)); pkg.dependencies.plugin = '0.2.19-beta.1'
      writeFileSync(file, JSON.stringify(pkg))
      return { status: 0 }
    }
    assert.deepEqual(changeSource({ home, from: 'web', action: 'update', name: 'plugin', spec: 'plugin@0.2.19-beta.1', run }), { ok: true })
    assert.deepEqual(calls, [['plugin', '--profile', 'web', 'add', '--save-exact', 'plugin@0.2.19-beta.1']])
    assert.deepEqual(JSON.parse(readFileSync(file)).dsh.profile.bundles, [...BASE])
    assert.deepEqual(changeSource({ home, from: 'web', action: 'update', name: 'unshared', run: () => assert.fail('must not install an unshared bundle') }), { skipped: 'not in the source' })
    assert.match(changeSource({ home, from: 'web', action: 'update', name: 'plugin', spec: 'plugin@1', run: () => ({ status: 1, stderr: 'disk full' }) }).error, /disk full/)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

// The preview reads data only; npm archive scripts are never installed or executed.
test('pre-install documents are read from the exact integrity-checked archive without extracting its files', async () => {
  const { registryFiles } = await import('../agent/preview.mjs')
  const { execFileSync } = await import('node:child_process')
  const { createHash } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'preview-test-'))
  const saved = globalThis.fetch
  try {
    mkdirSync(join(dir, 'package')); writeFileSync(join(dir, 'package/README.md'), '# Actual plugin documentation')
    const bytes = execFileSync('tar', ['-czf', '-', '-C', dir, 'package'])
    const manifest = { name: 'example', version: '1.0.0', dist: { tarball: 'https://registry.npmjs.org/example/-/example-1.0.0.tgz', integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') } }
    globalThis.fetch = async url => String(url).endsWith('.tgz') ? new Response(bytes) : Response.json(manifest)
    const archive = await registryFiles('example', '1.0.0', names => names.find(n => n === 'README.md'), new AbortController().signal)
    try {
      assert.equal(String(await archive.files.read('README.md', 1024)), '# Actual plugin documentation')
      assert.equal(await archive.files.read('../README.md', 1024), undefined)
      assert.equal((await archive.files.readme('', 1024)).path, 'README.md')
    } finally { await archive.cleanup() }
    manifest.dist.integrity = 'sha512-wrong'
    await assert.rejects(registryFiles('example', '1.0.0', () => '', new AbortController().signal), /integrity mismatch/)
  } finally { globalThis.fetch = saved; rmSync(dir, { recursive: true, force: true }) }
})
