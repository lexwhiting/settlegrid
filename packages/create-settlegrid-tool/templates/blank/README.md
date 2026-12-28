# {{TOOL_NAME}}

{{DESCRIPTION}}

## Quick Start

```bash
npm install
npm run dev
```

## Pricing

| Method | Cost |
| --- | --- |
| `query` | {{PRICE_CENTS}} cents per call |

Billing is handled automatically by [SettleGrid](https://settlegrid.ai). Users purchase credits and are billed per call. Pass the caller's request headers, or an MCP request's `_meta`, as the second argument of `query`: that is where SettleGrid finds the API key to charge.

## Development

```bash
npm run dev      # Start with hot reload
npm run build    # Compile TypeScript
npm start        # Run compiled output
```

## Deploy

Register your tool at [settlegrid.ai/dashboard/tools](https://settlegrid.ai/dashboard/tools) to start accepting payments.

## Documentation

- [SettleGrid Docs](https://settlegrid.ai/docs)
- [@settlegrid/mcp SDK](https://www.npmjs.com/package/@settlegrid/mcp)
