/**
 * Shared jscodeshift helpers used across all three codemods
 * (add-mcp, add-langchain, add-rest). Kept in one module so the three
 * transforms stay small and focused on their own pattern matching.
 *
 * NOTE ON THE SDK API: P2.3 spec prescribes `sg.wrap('<method>', handler)`
 * and `settlegrid.init({ apiKey })`, but the real @settlegrid/mcp API is:
 *   - settlegrid.init({ toolSlug, pricing: { defaultCostCents } })
 *   - sg.wrap(handler, { method })
 * Emitting real-API code per step 1 of the prompt ("confirm the exact
 * signatures; cite line numbers"). The generated code compiles + runs
 * against the actually-published @settlegrid/mcp@0.5.0.
 */
import type { JSCodeshift } from 'jscodeshift'

export const SETTLEGRID_MCP_IMPORT = '@settlegrid/mcp'

/**
 * Build an AST for `const sg = settlegrid.init({ toolSlug, pricing: {...} })`.
 * Used by MCP / LangChain / REST codemods to insert the SDK init call.
 */
export function buildSettlegridInitStatement(
  j: JSCodeshift,
  toolSlug: string,
): ReturnType<JSCodeshift['variableDeclaration']> {
  return j.variableDeclaration('const', [
    j.variableDeclarator(
      j.identifier('sg'),
      j.callExpression(
        j.memberExpression(j.identifier('settlegrid'), j.identifier('init')),
        [
          j.objectExpression([
            j.property(
              'init',
              j.identifier('toolSlug'),
              j.literal(toolSlug),
            ),
            j.property(
              'init',
              j.identifier('pricing'),
              j.objectExpression([
                j.property(
                  'init',
                  j.identifier('defaultCostCents'),
                  j.literal(1),
                ),
              ]),
            ),
          ]),
        ],
      ),
    ),
  ])
}

/**
 * True if `node` could plausibly be a route / request handler function
 * at runtime. Used to avoid wrapping non-function arguments that merely
 * share a method name with our route verbs (e.g. `someMap.get(key)`,
 * `list.get(idx)`, `app.get('/health')` with no handler arg).
 *
 * Conservative allowlist: function/arrow literals, bare identifiers
 * (likely variables holding functions), member-access (obj.method),
 * and call expressions (factory returning a function). Everything
 * else — literals, numbers, strings, objects, arrays — is excluded.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function looksLikeFunction(node: any): boolean {
  if (!node || typeof node.type !== 'string') return false
  return (
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'Identifier' ||
    node.type === 'MemberExpression' ||
    node.type === 'CallExpression'
  )
}

