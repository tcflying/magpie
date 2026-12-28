export const agent = {
  id: 'bee', name: 'SuperHive · Bee',
  dir: '~/.superhive/bee',
  startup: {
    config: '~/.superhive/bee/settings.json', model: 'defaultModel',
    keys: { defaultProvider: 'magpie' },
  },
  notice: '在 SuperHive 新建 Bee 对话。设置页只检查 auth.json，可能仍提示缺少密钥。',
  config: '~/.superhive/bee/models.json',
  merge: ['providers'],
}

export function connect({ gateway, models }) {
  return { providers: { magpie: {
    baseUrl: gateway.v1, apiKey: gateway.key, api: 'openai-completions',
    models: models.map(m => ({
      id: m.id, name: m.name || m.id,
      input: m.images ? ['text', 'image'] : ['text'],
      reasoning: m.efforts.length > 0,
      ...(m.context > 0 ? { contextWindow: m.context } : {}),
      ...(m.output > 0 ? { maxTokens: m.output } : {}),
    })),
  } } }
}
