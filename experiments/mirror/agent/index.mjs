// WSL side of the UI mirror experiment. Serves GET /wsl-bridge/events: a server-sent event stream that sends
// { graph, origin } on connect and after every graph change. `graph` is this Host's client module graph as is;
// `origin[id]` is 'builtin' when the row's bundle ships inside the DSH installation, 'user' otherwise.
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { BrokerClient, brokerCredentials } from './broker.mjs'
import { changeSource, followState, noteFollowed, runDsh, sourceInstallSpec } from './follow.mjs'
import { admitted } from './http.mjs'
import { registerPreview } from './preview.mjs'

export const name = 'wsl-agent'
export const inject = ['clientModules', 'webServer']
export const EVENTS = '/wsl-bridge/events'
export const FOLLOW = '/wsl-bridge/follow'
const MODULES_ID = '@deepseek-ai/dsh-client-modules'

const real = (p) => { try { return realpathSync(p) } catch { return p } }

// The directory the DSH installation keeps its own packages in, found from the client-modules bundle:
//   npm (hoisted):  <root>/@deepseek-ai/dsh-client-modules/lib/client.js
//   pnpm:           <root>/.pnpm/@deepseek-ai+dsh-client-modules@<version>/node_modules/@deepseek-ai/dsh-client-modules/lib/client.js
// Counting four levels up suits only the first: under pnpm (a dsh installed with the dsh CLI) it stopped at the one
// package's store folder, every other official bundle counted as the person's own, and Desktop replaced its whole
// UI with the WSL side's (0.1.4 and earlier: a blank window).
export function builtinRoot(modulesClientPath) {
  const file = real(modulesClientPath)
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) if (basename(dir) === '.pnpm') return dirname(dir)
  return dirname(dirname(dirname(dirname(file))))
}
/** A client path belongs to the DSH installation under `root`. */
export const isBuiltin = (path, root) => path !== undefined && real(path).startsWith(root + sep)

// The WSL Host's HTTP route table (path names only), read from the web server's private maps, and the exact Fetch
// routes plugins register under /api (`ctx.connection.fetch.register`, e.g. DS Bot's /api/bot), with their methods.
export function routeTable(ws, connection) {
  const fetch = [...(connection?.fetchRoutes ?? [])].map(([path, route]) => ({ path, methods: [...(route.methods ?? [])] }))
  return { exact: [...(ws.exact?.keys() ?? [])], prefix: [...(ws.prefixes?.keys() ?? [])], upgrade: [...(ws.upgrades?.keys() ?? [])], fetch }
}

/**
 * Entries that the bundle patches of third-party plugins switch off: top-level patch items `{ id, disabled: true }`
 * (no insert). `patches` is [{ bundle, items }] with each bundle's parsed cordis.patch.yml; `names` maps an entry id to
 * its package name (the client graph row id). Returns [{ id, name, by }] for the ids that have a name.
 */
export function disabledByPatches(patches, names) {
  const out = []
  for (const { bundle, items } of patches) {
    for (const item of Array.isArray(items) ? items : []) {
      if (item === null || typeof item !== 'object' || typeof item.id !== 'string' || item.disabled !== true || 'insert' in item) continue
      const name = names.get(item.id)
      if (typeof name === 'string') out.push({ id: item.id, name, by: bundle })
    }
  }
  return out
}

/**
 * The parsed cordis.patch.yml of each enabled third-party bundle of a profile: [{ bundle, items }]. Enabled bundles are
 * the profile manifest's `dsh.profile.bundles`; official ones (@deepseek-ai/) are skipped.
 */
export function bundlePatches(profileDir, parseYaml) {
  let pkg
  try { pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) } catch { return [] }
  const out = []
  for (const bundle of pkg.dsh?.profile?.bundles ?? []) {
    if (typeof bundle !== 'string' || bundle.startsWith('@deepseek-ai/')) continue
    try {
      const dir = join(profileDir, 'node_modules', bundle)
      const patch = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dsh?.bundle?.patch
      if (typeof patch === 'string') out.push({ bundle, items: parseYaml(readFileSync(join(dir, patch), 'utf8')) })
    } catch {}
  }
  return out
}

/** This Host's profile folder: <DSH home>/profiles/<--profile>. */
function profileDir() {
  const i = process.argv.indexOf('--profile')
  const profile = i >= 0 ? process.argv[i + 1] : undefined
  return profile ? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', profile) : undefined
}

/**
 * The third-party plugins of a profile and their real folders: [{ name, dir }] from its manifest's dependencies.
 * Official packages (@deepseek-ai/) and this plugin's own agent are left out.
 */
export function profilePlugins(profileDir) {
  let pkg
  try { pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) } catch { return [] }
  return Object.keys(pkg.dependencies ?? {})
    .filter((name) => !name.startsWith('@deepseek-ai/') && name !== 'dsh-wsl-agent')
    .map((name) => ({ name, dir: real(join(profileDir, 'node_modules', ...name.split('/'))) }))
}

/**
 * `origin[id]`: 'builtin' or 'user'. `owner[id]`: for a user row, the third-party plugin of the profile its code lives
 * in. A plugin may stand in for an official client package under its official name (dsh-runtime-tuning's chat fix
 * does); Desktop lets such a row replace its own official one only when it has an owner, so a row that is 'user' for
 * any other reason (an installation layout misread, as under pnpm in 0.1.4) never replaces Desktop's UI.
 */
export function snapshot(cm, root, ws, connection, disabled, plugins = []) {
  const graph = cm.graph()
  const origin = {}
  const owner = {}
  for (const row of graph.entries) {
    const path = cm.clientPath(row.id)
    origin[row.id] = isBuiltin(path, root) ? 'builtin' : 'user'
    if (origin[row.id] === 'user' && path !== undefined) {
      const file = real(path)
      const plugin = plugins.find((p) => file.startsWith(p.dir + sep))
      if (plugin) owner[row.id] = plugin.name
    }
  }
  return { graph, origin, owner, routes: ws ? routeTable(ws, connection) : undefined, disabled, distro: process.env.WSL_DISTRO_NAME }
}

export function apply(ctx) {
  registerPreview(ctx)
  const cm = ctx.clientModules
  const modulesClient = cm.clientPath(MODULES_ID)
  const root = builtinRoot(modulesClient)
  const clients = new Set()
  const connection = () => { try { return ctx.get('connection') } catch { return undefined } }
  // Official entries that WSL plugins' bundle patches switch off: Desktop drops their client rows from the page too.
  let parseYaml
  try {
    // DSH's own `!!js` expressions (a `disabled:` decided at run time) are kept as opaque values: they are not the literal
    // `disabled: true` looked for here, and leaving the tag unknown printed a YAML warning on every read.
    // Resolved from the client-modules package itself: under pnpm only a package's own folder sees its dependencies.
    let parse
    for (const base of [real(modulesClient), process.argv[1], join(root, 'wsl-agent.js')]) {
      if (typeof base !== 'string') continue
      try { ({ parse } = createRequire(base)('yaml')); break } catch {}
    }
    if (parse === undefined) throw new Error('yaml cannot be resolved from the DSH installation')
    const customTags = [{ tag: 'tag:yaml.org,2002:js', resolve: (source) => ({ $js: source }) }]
    parseYaml = (text) => parse(text, { customTags })
  } catch (error) { ctx.logger.warn('wsl-agent: no YAML parser: %s', error.message) }
  const disabled = () => {
    const dir = profileDir()
    if (!dir || !parseYaml) return []
    const names = new Map()
    try { for (const entry of ctx.get('loader').entries()) if (typeof entry.options?.id === 'string' && typeof entry.options?.name === 'string') names.set(entry.options.id, entry.options.name) } catch {}
    return disabledByPatches(bundlePatches(dir, parseYaml), names)
  }
  const frame = () => { const dir = profileDir(); return `data: ${JSON.stringify(snapshot(cm, root, ctx.webServer, connection(), disabled(), dir ? profilePlugins(dir) : []))}\n\n` }
  const push = () => { const f = frame(); for (const res of clients) res.write(f) }
  // Reuse mode (the daemon passes DSH_WSL_FOLLOW): which plugins follow the person's own profile, and the WSL tab's
  // changes applied to that profile too. GET → { from, names } | { from: null }; POST { action, name, spec }.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: FOLLOW,
    auth: 'required',
    async handler(req, res, peer) {
      if (!admitted(ctx, req, res, peer)) return
      const from = process.env.DSH_WSL_FOLLOW
      const i = process.argv.indexOf('--profile')
      const to = i >= 0 ? process.argv[i + 1] : undefined
      const reply = (value) => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
      if (!from || !to) return reply({ from: null })
      if (req.method === 'GET') return reply({ from, names: followState(to)?.names ?? [] })
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      let body = {}
      try { const chunks = []; for await (const c of req) chunks.push(c); body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
      const home = process.env.DSH_HOME || join(homedir(), '.dsh')
      // Install the same thing this Host's profile just installed (the WSL tab installs here first): its manifest's spec.
      let spec = body.spec
      if (body.action === 'install' || body.action === 'update') { try { spec = sourceInstallSpec(JSON.parse(readFileSync(join(home, 'profiles', to, 'package.json'), 'utf8')), body.name, spec) } catch {} }
      const result = changeSource({ home, from, action: body.action, name: body.name, spec, run: runDsh(process.argv[1], process.env) })
      if (result.ok) { try { noteFollowed(to, body) } catch {} }
      reply({ from, ...result })
    },
  }), 'wsl-agent: follow route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: EVENTS,
    auth: 'required',
    handler(req, res, peer) {
      if (!admitted(ctx, req, res, peer)) return
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      res.write(frame())
      clients.add(res)
      res.on('close', () => clients.delete(res))
    },
  }), 'wsl-agent: events route')
  ctx.effect(() => cm.onGraphChanged(push), 'wsl-agent: graph changes')
  // Routes change when plugins start or stop and the web server announces nothing, so compare every two seconds.
  ctx.effect(() => {
    let last = JSON.stringify(routeTable(ctx.webServer, connection()))
    const timer = setInterval(() => { const now = JSON.stringify(routeTable(ctx.webServer, connection())); if (now !== last) { last = now; push() } }, 2000)
    timer.unref()
    return () => clearInterval(timer)
  }, 'wsl-agent: route changes')
  ctx.effect(() => () => { for (const res of clients) res.destroy(); clients.clear() }, 'wsl-agent: close streams')
  ctx.logger.info('wsl-agent: builtin root %s', root)
  // Started by the bridge daemon (which sets DSH_WSL_RUN): credentials not set in WSL are asked of Desktop.
  const runDir = process.env.DSH_WSL_RUN
  if (runDir) ctx.inject(['credentials'], (c) => brokerCredentials(c.credentials, new BrokerClient(runDir), c.logger))
}
