import { mergeConfig } from 'vitest/config'
import base from './vitest.config'

/** Tests against a real Supabase Auth server, run by hand: see second-step.real-auth.ts. */
const config = mergeConfig(base, {})
config.test!.include = ['src/**/*.real-auth.ts']
export default config
