export const agent = {
  id: 'ekko', name: 'Ekko Studio · Ekko',
  notice: '在 Ekko Studio 新建对话以使用所选模型。',
  config: '~/.ekko-studio/.ekko/config/config.json',
  model: 'model.defaultModel',
  merge: ['model.providers', 'model.providerCatalog'],
}

export function connect({ gateway, model, models }) {
  const provider = {
    label: 'Magpie', type: 'openai-compatible', apiMode: 'chat_completions',
    requestStyle: 'openai-chat', authType: 'api-key', baseUrl: gateway.v1,
    defaultModel: model.id, models: [model.id, ...models.filter(m => m.id !== model.id).map(m => m.id)],
  }
  return {
    'model.defaultProvider': 'magpie',
    'model.providers': { magpie: { ...provider, source: 'custom', apiKey: gateway.key } },
    'model.providerCatalog': { magpie: { ...provider, id: 'magpie', builtin: false } },
  }
}
