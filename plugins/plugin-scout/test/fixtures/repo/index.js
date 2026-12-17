import { Service } from '@deepseek-ai/cordis'

export const name = 'project-memory'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  ctx.tools.register({
    name: 'memory_recall',
    description: 'Recall project memory from earlier sessions.',
    parameters: { query: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
    async execute(args) {
      return { ok: true, query: args.query }
    },
  })
}
