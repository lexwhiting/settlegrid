import type { JSCodeshift } from 'jscodeshift'
import { monetize } from './billing.js'
import { exportOf, traverse, type Export, type Path } from './routers.js'
import type { Codemod } from './runner.js'

/** The tool classes that a tool can extend. */
const TOOL_CLASSES = new Set(['StructuredTool', 'DynamicStructuredTool', 'DynamicTool', 'Tool'])

/** Where LangChain passes the call's config: `_call(input, runManager, config)`, `invoke(input, config)`. */
const CONFIG_ARGUMENT: Record<string, number> = { _call: 2, invoke: 1 }

/** What runs a tool, in LangChain's classes: each of these ends in `invoke`, and that in `_call`, or gives a tool that does. */
const RUNS = new Set(['_call', 'call', 'invoke', 'batch', 'stream', 'streamEvents', 'streamLog', 'transform', 'pipe', 'bind', 'withConfig', 'withRetry', 'withFallbacks'])

/** The name in `object.name`, `object['name']` or `{ ['name']: … }`. Undefined if only running the code tells it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function nameOf(key: any, computed: boolean): string | undefined {
  if (key.type === 'PrivateName') return `#${key.id.name}`
  if (!computed) return String(key.name ?? key.value)
  return key.type === 'TemplateLiteral' && key.expressions.length === 0 ? key.quasis[0].value.cooked : /^(String|Numeric)Literal$/.test(key.type) ? String(key.value) : undefined
}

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

/**
 * The members that run the tool, `_call` first. Only a class with one of them can be billed: `invoke` ends up in `_call`, or takes its
 * place, so billing one of two charges a call twice or never. A member whose name isn't known, other than a symbol, may be one.
 */
function runMembers(path: Path): Path[] {
  const found = (path.get('body.body') as Path[]).filter((member) => {
    const { key, computed, static: isStatic, type } = member.node
    if (!key || isStatic || type === 'TSDeclareMethod') return false
    const name = nameOf(key, computed)
    return name === undefined ? !(key.type === 'MemberExpression' && key.object.name === 'Symbol') : RUNS.has(name)
  })
  return found.sort((a, b) => Number(memberName(b) === '_call') - Number(memberName(a) === '_call'))
}
const memberName = ({ node }: Path) => nameOf(node.key, node.computed)

/**
 * Bill the classes that extend one of LangChain's tool classes, also through another class
 * of the file: the body of `_call` (or, in a class without one, `invoke`) moves into
 * `sg.wrap(async () => { … }, { method: this.name })`. The caller's API key comes from
 * `tool.invoke(input, { configurable: { settlegridKey: () => key } })`. It's a function, since LangChain copies text in
 * `configurable` into the metadata of a run, and the settings of a tool into its description: both go to whoever traces it.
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
        const { property, computed } = path.node.left
        const name = property && nameOf(property, computed)
        if (name === '_call' || name === 'invoke') replaced.push(path)
      },
      'CallExpression|NewExpression'(path: Path) {
        const found = exportOf(path.get('callee') as Path)
        if (!isLangchain(found)) return
        const makesTool = path.isNewExpression() ? TOOL_CLASSES.has(found.name) : /^(tool|create\w*Tool)$/.test(found.name)
        if (makesTool) report(path, `${found.name}()`)
      },
    } as never)

    const tools = classes.map((path) => ({ path, members: runMembers(path), above: ancestors(path) }))
    // A tool whose code runs it again, itself or through a class that overrides it, would be charged twice.
    const runsAgain = new Set<unknown>()
    for (const { path, members, above } of tools) {
      const overridden = above.filter((other) => runMembers(other).length > 0)
      if (members.length > 1 || (members.length > 0 && overridden.length > 0)) [path, ...overridden].forEach(({ node }) => runsAgain.add(node))
      const below = tools.filter((other) => other.above.some(({ node }) => node === path.node)).map((other) => other.path)
      const runs = () => [path, ...above, ...below].forEach(({ node }) => runsAgain.add(node))
      ;(path.get('body') as Path).traverse({
        'MemberExpression|OptionalMemberExpression'({ node: { object, property, computed } }: Path) {
          const name = nameOf(property, computed)
          const isSelf = object.type === 'ThisExpression' || object.type === 'Super'
          if (name === '_call' || (isSelf && (name === undefined || RUNS.has(name)))) runs()
        },
        // The tool under another name, `(this as any).invoke()`, `run(this)` or `const { invoke } = this`, can be run as well.
        ThisExpression(self: Path) {
          const { node } = self
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const parent = self.parent as any
          const taken = parent.type === 'VariableDeclarator' && parent.id.type === 'ObjectPattern' ? parent.id.properties : undefined
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const isPlain = taken?.every((p: any) => p.key && !RUNS.has(nameOf(p.key, p.computed) ?? '_call'))
          if (parent.object !== node && !isPlain) runs()
        },
      } as never)
    }

    let changed = false
    let hasTools = false
    for (const { path, members: [member], above } of tools) {
      const top = above.at(-1) ?? path
      const parent = top.node.superClass && exportOf(top.get('superClass') as Path)
      const isTool = isLangchain(parent) && TOOL_CLASSES.has(parent.name)
      // A parent from another file can be a tool class. LangChain's other classes, such as `LLM`, have a `_call` too.
      const canBeTool = member && memberName(member) === '_call' && top.node.superClass && (!isLangchain(parent) || /\/tools(\/|$)/.test(parent.source))
      // `super({ func })` in a constructor. An abstract class has nothing to bill.
      const isElsewhere = !member && isTool && !path.node.abstract && !above.some((other) => runMembers(other).length > 0) && !tools.some((other) => other.above.some(({ node }) => node === path.node))
      if (!(member && (isTool || canBeTool)) && !isElsewhere) continue
      hasTools = true
      const fn = member?.node
      const config = member && CONFIG_ARGUMENT[memberName(member) ?? '']
      if (!isTool || config === undefined || runsAgain.has(path.node) || fn?.type !== 'ClassMethod' || fn.kind !== 'method' || fn.generator) {
        report(path, `class ${path.node.id?.name ?? '(no name)'}`)
        continue
      }

      const { returnType, body } = fn
      const wrapped = j(
        `function f() {
  return sg.wrap(async () => {}, { method: this.name })({}, {
    // The caller's API key: tool.invoke(input, { configurable: { settlegridKey: () => key } }). A function, so that no trace has it.
    headers: { 'x-api-key': arguments[${config}]?.configurable?.settlegridKey?.() },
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

    if (hasTools) replaced.forEach((path) => report(path, `a new ${nameOf(path.node.left.property, path.node.left.computed)}`))
    if (notConverted.length > 0) {
      const list = notConverted.sort((a, b) => a.line - b.line).map(({ line, what }) => `${what} (line ${line})`)
      ctx.onSkip?.(`these look like tools but are not converted: ${list.join(', ')}`)
    }
    return changed ? [] : undefined
  })
