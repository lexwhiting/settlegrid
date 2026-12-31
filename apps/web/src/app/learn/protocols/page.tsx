import Link from 'next/link'
import type { Metadata } from 'next'
import { SettleGridLogo } from '@/components/ui/logo'

/* -------------------------------------------------------------------------- */
/*  Metadata                                                                   */
/* -------------------------------------------------------------------------- */

export const metadata: Metadata = {
  title: 'Protocol Guides | SettleGrid',
  description:
    "Explore the agent payment protocols SettleGrid supports — MCP, x402, Stripe MPP, AP2, ACP, UCP, Visa TAP, Mastercard Verifiable Intent, Circle Nanopayments, L402 (Bitcoin Lightning), KYAPay, and the emerging ACTP (Alipay's Agentic Commerce Trust Protocol), EMVCo agent payments, and DRAIN. One SDK, multiple protocols.",
  alternates: { canonical: 'https://settlegrid.ai/learn/protocols' },
  keywords: [
    'AI payment protocols',
    'MCP monetization',
    'x402 protocol',
    'AP2 Google',
    'Visa TAP',
    'AI agent payments',
    'SettleGrid protocols',
    'machine payments',
  ],
}

/* -------------------------------------------------------------------------- */
/*  Protocol card data                                                         */
/* -------------------------------------------------------------------------- */

interface ProtocolCard {
  slug: string
  name: string
  fullName: string
  backer: string
  status: 'Production' | 'Ready' | 'Testnet' | 'Pending'
  oneLiner: string
  color: string
  borderColor: string
}

const PROTOCOLS: ProtocolCard[] = [
  {
    slug: 'mcp',
    name: 'MCP',
    fullName: 'Model Context Protocol',
    backer: 'Anthropic',
    status: 'Production',
    oneLiner: 'The open standard for connecting AI assistants to external tools and data.',
    color: 'bg-orange-500/10 text-orange-400 hover:border-orange-500/40',
    borderColor: 'border-orange-800/30',
  },
  {
    slug: 'mpp',
    name: 'MPP',
    fullName: 'Machine Payments Protocol',
    backer: 'Stripe + Tempo',
    status: 'Pending',
    oneLiner: 'Autonomous machine-to-machine payments backed by Stripe infrastructure.',
    color: 'bg-violet-500/10 text-violet-400 hover:border-violet-500/40',
    borderColor: 'border-violet-800/30',
  },
  // Resolution A: the standalone x402 facilitator verifies + settles on Base
  // mainnet in production (see protocols/x402/facilitator/page.tsx:111). The
  // platform/proxy x402 settlement layer is still in development (overview prose).
  {
    slug: 'x402',
    name: 'x402',
    fullName: 'HTTP 402 Payment Required',
    backer: 'Coinbase',
    status: 'Production',
    oneLiner: 'On-chain USDC payments via HTTP 402 for trustless machine commerce.',
    color: 'bg-blue-500/10 text-blue-400 hover:border-blue-500/40',
    borderColor: 'border-blue-800/30',
  },
  {
    slug: 'ap2',
    name: 'AP2',
    fullName: 'Agent Payments Protocol',
    backer: 'Google',
    status: 'Pending',
    oneLiner: 'Budget-capped credentials for AI agents in Google\'s partner ecosystem.',
    color: 'bg-green-500/10 text-green-400 hover:border-green-500/40',
    borderColor: 'border-green-800/30',
  },
  {
    slug: 'visa-tap',
    name: 'Visa TAP',
    fullName: 'Token Agent Payments',
    backer: 'Visa',
    status: 'Pending',
    oneLiner: 'Tokenized agent payments backed by Visa\'s global payment network.',
    color: 'bg-yellow-500/10 text-yellow-400 hover:border-yellow-500/40',
    borderColor: 'border-yellow-800/30',
  },
  {
    slug: 'ucp',
    name: 'UCP',
    fullName: 'Universal Commerce Protocol',
    backer: 'Google + Shopify',
    status: 'Pending',
    oneLiner: 'Universal checkout for AI agents — discover, negotiate, and purchase services.',
    color: 'bg-amber-500/10 text-amber-400 hover:border-amber-500/40',
    borderColor: 'border-amber-800/30',
  },
  {
    slug: 'acp',
    name: 'ACP',
    fullName: 'Agentic Commerce Protocol',
    backer: 'OpenAI + Stripe',
    status: 'Pending',
    oneLiner: 'Seamless agent-to-service commerce powered by OpenAI and Stripe.',
    color: 'bg-teal-500/10 text-teal-400 hover:border-teal-500/40',
    borderColor: 'border-teal-800/30',
  },
  {
    // Slug preserved as 'mastercard-agent-pay' for URL compatibility with
    // existing external links; the display name has been updated to the
    // canonical "Mastercard Verifiable Intent" per P1.MKT1 honest framing.
    slug: 'mastercard-agent-pay',
    name: 'Mastercard Verifiable Intent',
    fullName: 'Mastercard Verifiable Intent',
    backer: 'Mastercard',
    status: 'Pending',
    oneLiner: 'Verified intent-based payments preventing unauthorized agent spending.',
    color: 'bg-red-500/10 text-red-400 hover:border-red-500/40',
    borderColor: 'border-red-800/30',
  },
  {
    slug: 'circle-nanopayments',
    name: 'Circle Nanopayments',
    fullName: 'Circle Nanopayments',
    backer: 'Circle (USDC)',
    status: 'Testnet',
    oneLiner: 'Sub-cent USDC micropayments via payment channels for AI workloads.',
    color: 'bg-sky-500/10 text-sky-400 hover:border-sky-500/40',
    borderColor: 'border-sky-800/30',
  },
  {
    slug: 'rest',
    name: 'REST',
    fullName: 'REST API (Any HTTP Service)',
    backer: 'Any HTTP API',
    status: 'Production',
    oneLiner: 'Per-call billing for any HTTP endpoint — Express, Next.js, Fastify, and more.',
    color: 'bg-gray-500/10 text-gray-400 hover:border-gray-500/40',
    borderColor: 'border-gray-700/50',
  },
  {
    slug: 'l402',
    name: 'L402',
    fullName: 'L402 Lightning Payments',
    backer: 'Lightning Labs',
    status: 'Testnet',
    oneLiner: 'Bitcoin Lightning micropayments with macaroon authentication — pseudonymous, per-request.',
    color: 'bg-yellow-500/10 text-yellow-400 hover:border-yellow-500/40',
    borderColor: 'border-yellow-800/30',
  },
  {
    // Slug preserved as 'alipay-trust' for URL compatibility; canonical
    // spec name is "Agentic Commerce Trust Protocol" / ACTP.
    slug: 'alipay-trust',
    name: 'ACTP',
    fullName: 'Agentic Commerce Trust Protocol (Alipay / Ant Group)',
    backer: 'Ant Group / Alipay',
    status: 'Pending',
    oneLiner: "Delegated authorization for agentic commerce across Alipay's user base.",
    color: 'bg-blue-500/10 text-blue-400 hover:border-blue-500/40',
    borderColor: 'border-blue-800/30',
  },
  {
    slug: 'kyapay',
    name: 'KYAPay',
    fullName: 'KYAPay Intelligent Commerce',
    backer: 'Skyfire + Visa',
    status: 'Ready',
    oneLiner: 'JWT-based verified agent identity + payment — the fastest protocol in the stack.',
    color: 'bg-indigo-500/10 text-indigo-400 hover:border-indigo-500/40',
    borderColor: 'border-indigo-800/30',
  },
  {
    slug: 'emvco',
    name: 'EMVCo',
    fullName: 'EMVCo Agent Payments',
    backer: 'Visa + MC + Amex + Discover + JCB + UnionPay',
    status: 'Pending',
    oneLiner: 'Global card-based agent payment standard with 3-D Secure and tokenisation.',
    color: 'bg-emerald-500/10 text-emerald-400 hover:border-emerald-500/40',
    borderColor: 'border-emerald-800/30',
  },
  {
    slug: 'drain',
    name: 'DRAIN',
    fullName: 'DRAIN Off-chain USDC Payments',
    backer: 'Bittensor / Handshake58',
    status: 'Testnet',
    oneLiner: 'Off-chain USDC micropayments via EIP-712 vouchers on Polygon — $0.0001 per request.',
    color: 'bg-purple-500/10 text-purple-400 hover:border-purple-500/40',
    borderColor: 'border-purple-800/30',
  },
]

/* -------------------------------------------------------------------------- */
/*  Status badge                                                               */
/* -------------------------------------------------------------------------- */

function StatusBadge({ status }: { status: ProtocolCard['status'] }) {
  const styles: Record<ProtocolCard['status'], string> = {
    Production: 'bg-amber-500/10 text-amber-400 border-amber-500/20',
    Ready: 'bg-blue-500/10 text-blue-400 border-blue-500/20',
    Testnet: 'bg-amber-500/10 text-amber-400 border-amber-500/20',
    Pending: 'bg-gray-500/10 text-gray-400 border-gray-500/20',
  }
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold ${styles[status]}`}>
      {status}
    </span>
  )
}

/* -------------------------------------------------------------------------- */
/*  Page component                                                             */
/* -------------------------------------------------------------------------- */

export default function ProtocolIndexPage() {
  return (
    <div className="dark min-h-screen flex flex-col bg-[#0C0E14] text-gray-100">
      {/* ---- Header ---- */}
      <header className="border-b border-[#2A2D3E] px-6 py-4 bg-[#161822]">
        <nav className="max-w-5xl mx-auto flex items-center justify-between">
          <Link href="/">
            <SettleGridLogo variant="horizontal" size={28} />
          </Link>
          <div className="flex items-center gap-4">
            <Link href="/learn" className="text-sm font-medium text-gray-400 hover:text-gray-100 transition-colors">
              Learn
            </Link>
            <Link href="/docs" className="text-sm font-medium text-gray-400 hover:text-gray-100 transition-colors">
              Docs
            </Link>
            <Link href="/register" className="text-sm font-medium bg-brand text-white px-4 py-2 rounded-lg hover:bg-brand-dark transition-colors">
              Get Started
            </Link>
          </div>
        </nav>
      </header>

      {/* ---- Main content ---- */}
      <main className="flex-1 px-6 py-16">
        <div className="max-w-5xl mx-auto">
          {/* Breadcrumb */}
          <div className="mb-8">
            <Link href="/learn" className="text-sm text-gray-400 hover:text-amber-400 transition-colors">
              &larr; Learn Hub
            </Link>
          </div>

          {/* Title */}
          <div className="text-center mb-12">
            <p className="text-sm font-semibold text-amber-400 tracking-wide uppercase mb-2">Protocol Guides</p>
            <h1 className="text-3xl sm:text-4xl font-bold text-gray-100 mb-4">
              One SDK. Multiple Protocols. Zero Vendor Lock-in.
            </h1>
            <p className="text-gray-400 max-w-2xl mx-auto">
              SettleGrid integrates the major AI agent payment protocols. Wrap your tool once to reach
              agents across the Anthropic, Google, Stripe, Visa, Mastercard, Coinbase, OpenAI, Circle,
              Shopify, Lightning Labs, Ant Group, and Skyfire ecosystems.
            </p>
          </div>

          {/* Protocol grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {PROTOCOLS.map((proto) => (
              <Link
                key={proto.slug}
                href={`/learn/protocols/${proto.slug}`}
                className={`group rounded-xl border ${proto.borderColor} ${proto.color} p-5 transition-all hover:scale-[1.02]`}
              >
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-lg font-bold">{proto.name}</h2>
                  <StatusBadge status={proto.status} />
                </div>
                <p className="text-xs font-semibold opacity-70 mb-2">{proto.backer}</p>
                <p className="text-sm text-gray-400 leading-relaxed">{proto.oneLiner}</p>
                <div className="mt-4 text-xs font-medium opacity-0 group-hover:opacity-100 transition-opacity text-amber-400">
                  Read guide &rarr;
                </div>
              </Link>
            ))}
          </div>

          {/* Bottom CTA */}
          <div className="text-center mt-16">
            <p className="text-gray-500 mb-4">
              All protocols use the same <code className="text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded text-sm">sg.wrap()</code> interface.
              No protocol-specific code required.
            </p>
            <Link
              href="/register"
              className="inline-flex items-center gap-2 bg-brand text-white px-6 py-3 rounded-lg font-semibold hover:bg-brand-dark transition-colors"
            >
              Start Building Free
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
              </svg>
            </Link>
          </div>
        </div>
      </main>

      {/* ---- Footer ---- */}
      <footer className="border-t border-[#2A2D3E] px-6 py-6">
        <div className="max-w-5xl mx-auto flex items-center justify-between text-sm text-gray-500">
          <Link href="/" className="hover:text-gray-300 transition-colors">
            <SettleGridLogo variant="compact" size={32} />
          </Link>
          <div className="flex items-center gap-4">
            <Link href="/docs" className="hover:text-gray-300 transition-colors">Docs</Link>
            <Link href="/learn" className="hover:text-gray-300 transition-colors">Learn</Link>
            <Link href="/privacy" className="hover:text-gray-300 transition-colors">Privacy</Link>
          </div>
        </div>
      </footer>
    </div>
  )
}
