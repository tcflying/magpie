import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

async function load(name) {
  const file = new URL(`./${name}.agent.js`, import.meta.url)
  return import(`data:text/javascript;base64,${(await readFile(file)).toString('base64')}`)
}

const gateway = { v1: 'http://127.0.0.1:35978/v1', key: 'fixture' }
const models = [
  { id: 'group/a.b', images: true, efforts: ['high'], context: 8192, output: 512 },
  { id: 'probe/b', images: false, efforts: [], context: 0, output: 0 },
]

test('Ekko keeps the selected ID first and secrets out of the catalog', async () => {
  const { agent, connect } = await load('ekko')
  assert.equal(agent.model, 'model.defaultModel')
  for (const model of models) {
    const result = connect({ gateway, models, model })
    const provider = result['model.providers'].magpie
    assert.equal(provider.apiKey, gateway.key)
    assert.equal(provider.baseUrl, gateway.v1)
    assert.equal(provider.defaultModel, model.id)
    assert.equal(provider.models[0], model.id)
    assert.equal(provider.models.length, models.length)
    assert.ok(!('apiKey' in result['model.providerCatalog'].magpie))
  }
})

test('Bee registers a provider without replacing user models or inventing limits', async () => {
  const { agent, connect } = await load('bee')
  assert.deepEqual(agent.merge, ['providers'])
  assert.equal(agent.dir, '~/.superhive/bee')
  assert.equal(agent.startup.model, 'defaultModel')
  assert.equal(agent.startup.keys.defaultProvider, 'magpie')
  const { magpie } = connect({ gateway, models }).providers
  assert.equal(magpie.apiKey, gateway.key)
  assert.equal(magpie.baseUrl, gateway.v1)
  assert.deepEqual(magpie.models.map(m => m.id), models.map(m => m.id))
  assert.deepEqual(magpie.models[0].input, ['text', 'image'])
  assert.equal(magpie.models[0].contextWindow, 8192)
  assert.equal(magpie.models[0].maxTokens, 512)
  assert.ok(!('contextWindow' in magpie.models[1]))
  assert.ok(!('maxTokens' in magpie.models[1]))
})
