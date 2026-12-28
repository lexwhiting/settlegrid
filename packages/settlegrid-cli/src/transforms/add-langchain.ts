import { monetize } from './billing.js'
import { exportOf, traverse, type Path } from './routers.js'
import type { Codemod } from './runner.js'

/** The tool classes that a tool can extend. */
const TOOL_CLASSES = new Set(['StructuredTool', 'DynamicStructuredTool', 'DynamicTool', 'Tool'])

/** Where LangChain passes the call's config: `_call(input, runManager, config)`, `invoke(input, config)`. */
const CONFIG_ARGUMENT: Record<string, number> = { _call: 2, invoke: 1 }

/** The name under which LangChain exports what `path` stands for. */
function langchainExport(path: Path): string | undefined {
  const found = exportOf(path)
  return found && /^(@langchain\/|langchain(\/|$))/.test(found.source) ? found.name : undefined
}

/** The class in this file that `path`, an identifier, stands for. */
function localClass(path: Path): Path | undefined {
  const declared = path.isIdentifier() ? (path.scope.getBinding(path.node.name)?.path as Path | undefined) : undefined
  const value = declared?.isVariableDeclarator() ? (declared.get('init') as Path) : declared
  return value?.isClass() ? (value as Path) : undefined
}

/** The member that runs the tool. `invoke` ends up in `_call`: billing both would charge a call twice. */
function runMember(path: Path): Path | undefined {
  const members = path.get('body.body') as Path[]
  const named = (name: string) => members.find(({ node }) => !node.static && !node.computed && node.key?.name === name && node.type !== 'TSDeclareMethod')
  return named('_call') ?? named('invoke')
}

/**
 * Bill the classes that extend one of LangChain's tool classes, also through another class
 * of the file: the body of `_call` (or, in a class without one, `invoke`) moves into
 * `sg.wrap(async () => { … }, { method: this.name })`. The caller's API key comes from
 * `tool.invoke(input, { configurable: { settlegridKey } })`.
 *
 * What looks like a tool, but isn't converted, is reported through `ctx.onSkip`.
 */
export const addLangchainTransform: Codemod = (source, ctx) =>
  monetize(source, ctx, (j, root) => {
    const classes: Path[] = []
    const notConverted: Array<{ line: number; what: string }> = []
    // `monetize` parses the file without its `#!` line.
    const report = ({ node }: Path, what: string) =>
      notConverted.push({ line: (node.loc?.start.line ?? 0) + (source.startsWith('#!') ? 1 : 0), what })
    traverse(root.get().node, {
      Class(path: Path) {
        if (path.node.superClass) classes.push(path)
      },
      'CallExpression|NewExpression'(path: Path) {
        const name = langchainExport(path.get('callee') as Path) ?? ''
        if (path.isNewExpression() ? TOOL_CLASSES.has(name) : name === 'tool') report(path, `${name}()`)
      },
    } as never)

    const parentOf = (path: Path) => localClass(path.get('superClass') as Path)
    // A class and one that overrides it can call each other, which would charge twice.
    const overridden = new Set<unknown>()
    for (const path of classes.filter(runMember)) {
      for (let parent = parentOf(path); parent && !overridden.has(parent.node); parent = parentOf(parent)) {
        if (runMember(parent)) overridden.add(parent.node).add(path.node)
        if (!parent.node.superClass) break
      }
    }

    let changed = false
    for (const path of classes) {
      let top = path
      for (let depth = 0; depth < 20 && top.node.superClass; depth++) top = parentOf(top) ?? top
      const member = runMember(path)
      const isTool = TOOL_CLASSES.has((top.node.superClass && langchainExport(top.get('superClass') as Path)) ?? '')
      // A parent from another file can be a tool class.
      const canBeTool = member?.node.key.name === '_call' && top.node.superClass
      if (!member || !(isTool || canBeTool)) continue
      const fn = member.node
      if (!isTool || overridden.has(path.node) || fn.type !== 'ClassMethod' || fn.kind !== 'method' || fn.generator) {
        report(path, `class ${path.node.id?.name ?? '(no name)'}`)
        continue
      }

      const wrapped = j(
        `function f() {
  return sg.wrap(async () => {}, { method: this.name })({}, {
    // The caller's API key: tool.invoke(input, { configurable: { settlegridKey } })
    headers: { 'x-api-key': arguments[${CONFIG_ARGUMENT[fn.key.name]}]?.configurable?.settlegridKey },
  })
}`,
      )
      wrapped.find(j.ArrowFunctionExpression).forEach((p) => {
        p.node.body = fn.body
        // TypeScript checks the `return` statements in it against the type.
        if (fn.returnType?.typeAnnotation.typeName?.name === 'Promise') p.node.returnType = fn.returnType
      })
      fn.body = wrapped.find(j.FunctionDeclaration).get().node.body
      changed = true
    }

    if (notConverted.length > 0) {
      const list = notConverted.sort((a, b) => a.line - b.line).map(({ line, what }) => `${what} (line ${line})`)
      ctx.onSkip?.(`these look like tools but are not converted: ${list.join(', ')}`)
    }
    return changed ? [] : undefined
  })
