import type { JSCodeshift } from 'jscodeshift'
import { monetize } from './billing.js'
import { exportOf, traverse, type Export, type Path } from './routers.js'
import type { Codemod } from './runner.js'

/** The tool classes that a tool can extend. */
const TOOL_CLASSES = new Set(['StructuredTool', 'DynamicStructuredTool', 'DynamicTool', 'Tool'])

/** Where LangChain passes the call's config: `_call(input, runManager, config)`, `invoke(input, config)`. */
const CONFIG_ARGUMENT: Record<string, number> = { _call: 2, invoke: 1 }

/** Whether LangChain exports it. */
function isLangchain(found: Export | undefined): found is Export {
  return found !== undefined && /^(@langchain\/|langchain(\/|$))/.test(found.source)
}

/** The class in this file that `path`, an identifier, stands for. */
function localClass(path: Path): Path | undefined {
  const declared = path.isIdentifier() ? (path.scope.getBinding(path.node.name)?.path as Path | undefined) : undefined
  const value = declared?.isVariableDeclarator() ? (declared.get('init') as Path) : declared
  return value?.isClass() ? (value as Path) : undefined
}

/** The type `name<argument>`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const generic = (j: JSCodeshift, name: string, argument: any) => j.tsTypeReference(j.identifier(name), j.tsTypeParameterInstantiation([argument]))

/** The classes in this file that the class `path` extends, nearest first. */
function ancestors(path: Path): Path[] {
  const found: Path[] = []
  for (let at: Path | undefined = path; at?.node.superClass; ) {
    at = localClass(at.get('superClass') as Path)
    if (!at || [path, ...found].some(({ node }) => node === at?.node)) break
    found.push(at)
  }
  return found
}

/** The member that runs the tool. `invoke` ends up in `_call`: billing both would charge a call twice. */
function runMember(path: Path): Path | undefined {
  const members = path.get('body.body') as Path[]
  const named = (name: string) => members.find(({ node }) => !node.static && !node.computed && (node.key?.name ?? node.key?.value) === name && node.type !== 'TSDeclareMethod')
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
    const replaced: Path[] = []
    const notConverted: Array<{ line: number; what: string }> = []
    // `monetize` parses the file without its `#!` line.
    const report = ({ node }: Path, what: string) =>
      notConverted.push({ line: ((node.loc ?? node.superClass?.loc)?.start.line ?? 0) + (source.startsWith('#!') ? 1 : 0), what })
    traverse(root.get().node, {
      Class(path: Path) {
        if (path.node.superClass) classes.push(path)
      },
      AssignmentExpression(path: Path) {
        const { property } = path.node.left
        if (property && (property.name ?? property.value) === '_call') replaced.push(path)
      },
      'CallExpression|NewExpression'(path: Path) {
        const found = exportOf(path.get('callee') as Path)
        if (!isLangchain(found)) return
        const makesTool = path.isNewExpression() ? TOOL_CLASSES.has(found.name) : /^(tool|create\w*Tool)$/.test(found.name)
        if (makesTool) report(path, `${found.name}()`)
      },
    } as never)

    const tools = classes.map((path) => ({ path, member: runMember(path), above: ancestors(path) }))
    // A tool whose code runs it again, itself or through a class that overrides it, would be charged twice.
    const runsAgain = new Set<unknown>()
    for (const { path, member, above } of tools) {
      const overridden = above.filter(runMember)
      if (member && overridden.length > 0) [path, ...overridden].forEach(({ node }) => runsAgain.add(node))
      const below = tools.filter((other) => other.above.some(({ node }) => node === path.node)).map((other) => other.path)
      ;(path.get('body') as Path).traverse({
        MemberExpression({ node: { object, property } }: Path) {
          const name = property.name ?? property.value
          const isSelf = object.type === 'ThisExpression' && /^(call|invoke)$/.test(name)
          if (isSelf || (name === '_call' && object.type !== 'Super')) [path, ...above, ...below].forEach(({ node }) => runsAgain.add(node))
        },
      } as never)
    }

    let changed = false
    let hasTools = false
    for (const { path, member, above } of tools) {
      const top = above.at(-1) ?? path
      const parent = top.node.superClass && exportOf(top.get('superClass') as Path)
      const isTool = isLangchain(parent) && TOOL_CLASSES.has(parent.name)
      // A parent from another file can be a tool class. LangChain's other classes, such as `LLM`, have a `_call` too.
      const canBeTool = (member?.node.key.name ?? member?.node.key.value) === '_call' && top.node.superClass && (!isLangchain(parent) || /\/tools(\/|$)/.test(parent.source))
      // `super({ func })` in a constructor. An abstract class has nothing to bill.
      const isElsewhere = !member && isTool && !path.node.abstract && !above.some(runMember) && !tools.some((other) => other.above.some(({ node }) => node === path.node))
      if (!(member && (isTool || canBeTool)) && !isElsewhere) continue
      hasTools = true
      const fn = member?.node
      if (!isTool || runsAgain.has(path.node) || fn?.type !== 'ClassMethod' || fn.kind !== 'method' || fn.generator) {
        report(path, `class ${path.node.id?.name ?? '(no name)'}`)
        continue
      }

      const { key, returnType, body } = fn
      const wrapped = j(
        `function f() {
  return sg.wrap(async () => {}, { method: this.name })({}, {
    // The caller's API key: tool.invoke(input, { configurable: { settlegridKey } })
    headers: { 'x-api-key': arguments[${CONFIG_ARGUMENT[key.name ?? key.value]}]?.configurable?.settlegridKey },
  })
}`,
      )
      wrapped.find(j.ArrowFunctionExpression).forEach((p) => {
        p.node.body = body
        // TypeScript checks the `return` statements in it against the type.
        const type = returnType?.typeAnnotation
        const isPromise = type?.typeName?.name === 'Promise'
        // An async function needs a literal `Promise<…>`, not a name for one.
        if (type) p.node.returnType = isPromise ? returnType : j.tsTypeAnnotation(generic(j, 'Promise', generic(j, 'Awaited', type)))
      })
      fn.body = wrapped.find(j.FunctionDeclaration).get().node.body
      changed = true
    }

    if (hasTools) replaced.forEach((path) => report(path, 'a new _call'))
    if (notConverted.length > 0) {
      const list = notConverted.sort((a, b) => a.line - b.line).map(({ line, what }) => `${what} (line ${line})`)
      ctx.onSkip?.(`these look like tools but are not converted: ${list.join(', ')}`)
    }
    return changed ? [] : undefined
  })
