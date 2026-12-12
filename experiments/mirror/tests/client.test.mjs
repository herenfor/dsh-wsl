import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const client = readFileSync(new URL('../mirror/client.js', import.meta.url), 'utf8')
const primitives = '@deepseek-ai/dsh-client-ui-primitives'

for (const specifier of [primitives, `${primitives}/client`]) {
  test(`client registers the WSL tab and workspace slots with ${specifier}`, () => {
    let registration
    const document = { baseURI: 'http://localhost/', documentElement: { lang: 'en' }, createElement: () => ({ dataset: {} }), head: { appendChild() {} } }
    const window = { document, __ModuleLoader__: { load(row) { registration = row } }, fetch: async () => Response.json({}) }
    runInNewContext(client, { window, document, URL })
    const loaded = []
    const plugin = registration.factory(name => {
      if (name.startsWith(primitives) && name !== specifier) throw Error('missing package')
      loaded.push(name)
      return {}
    })
    assert.ok(loaded.includes(specifier))
    const slots = new Map()
    plugin.apply({
      effect: fn => fn(), inject(deps, fn) { fn(this) },
      locale: { register() {}, bind() {} },
      slots: { inject: (name, fn) => fn(), register: (row, component) => slots.set(row.name, { row, component }) },
    })
    assert.equal(slots.get('plugins.tab').row.id, 'wsl-plugins')
    assert.equal(slots.get('conversation.hero.options').row.id, 'wsl-run-target')
    for (const name of ['conversation.hero.workspace', 'sidebar.workspaces', 'workspace.picker']) {
      assert.equal(typeof slots.get(`${name}.directoryFlow`).component, 'function')
    }
  })
}
