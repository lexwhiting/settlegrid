import { monetize } from './billing.js'
import type { Codemod } from './runner.js'

const LANGCHAIN_TOOL_SUPERCLASSES = new Set([
  'StructuredTool',
  'DynamicStructuredTool',
  'Tool',
])

/** Where LangChain passes the call's config: `_call(input, runManager, config)`, `invoke(input, config)`. */
const CONFIG_ARGUMENT: Record<string, number> = { _call: 2, invoke: 1 }

/**
 * Transform a file that defines a class extending StructuredTool /
 * DynamicStructuredTool / Tool by moving the body of its `_call` (or, in a class
 * without one, `invoke`) into `sg.wrap(async () => { … }, { method: this.name })`.
 * The caller's API key comes from `tool.invoke(input, { configurable: { settlegridKey } })`.
 *
 * Files without a matching class are returned unchanged.
 */
export const addLangchainTransform: Codemod = (source, ctx) =>
  monetize(source, ctx, (j, root) => {
    let changed = false
    root.find(j.ClassDeclaration).forEach((classPath) => {
      const { superClass, body } = classPath.node
      if (superClass?.type !== 'Identifier' || !LANGCHAIN_TOOL_SUPERCLASSES.has(superClass.name)) return

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const methods = (body.body as any[]).filter(
        (member) =>
          (member.type === 'MethodDefinition' || member.type === 'ClassMethod') &&
          member.key?.type === 'Identifier' &&
          Object.hasOwn(CONFIG_ARGUMENT, member.key.name) &&
          (member.value ?? member).body?.type === 'BlockStatement',
      )
      // `invoke` ends up in `_call`: billing both would charge a call twice.
      const method = methods.find((member) => member.key.name === '_call') ?? methods[0]
      if (!method) return

      const fn = method.value ?? method
      const wrapped = j(
        `function f() {
  return sg.wrap(async () => {}, { method: this.name })({}, {
    // The caller's API key: tool.invoke(input, { configurable: { settlegridKey } })
    headers: { 'x-api-key': arguments[${CONFIG_ARGUMENT[method.key.name]}]?.configurable?.settlegridKey },
  })
}`,
      )
      wrapped.find(j.ArrowFunctionExpression).forEach((p) => {
        p.node.body = fn.body
      })
      fn.body = wrapped.find(j.FunctionDeclaration).get().node.body
      changed = true
    })

    return changed ? [] : undefined
  })
