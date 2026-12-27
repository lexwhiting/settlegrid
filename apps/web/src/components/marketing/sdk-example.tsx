/** The example that the marketing pages show and copy. `sdk-examples.test.ts` runs it against the SDK. */
export const SDK_EXAMPLE = `import { settlegrid } from '@settlegrid/mcp'

const sg = settlegrid.init({
  toolSlug: 'my-tool',
  pricing: { defaultCostCents: 5 },
})
const tool = sg.wrap(myFunction)`

const COLORS: [RegExp, string][] = [
  [/^'/, 'text-[#98c379]'],
  [/^\d/, 'text-[#d19a66]'],
  [/^(import|from|const)$/, 'text-[#c678dd]'],
  [/^(init|wrap)$/, 'text-[#61afef]'],
  [/^settlegrid$/, 'text-[#e5c07b]'],
  [/^\w/, 'text-[#e06c75]'],
]

/** Shows `SDK_EXAMPLE` with syntax colors, so the shown code is always the copied code. */
export function SdkExample() {
  return (
    <pre className="whitespace-pre-wrap font-mono">
      <code>
        {SDK_EXAMPLE.split(/('[^']*'|\w+)/).map((token, i) => (
          <span key={i} className={COLORS.find(([pattern]) => pattern.test(token))?.[1] ?? 'text-foreground'}>
            {token}
          </span>
        ))}
      </code>
    </pre>
  )
}
