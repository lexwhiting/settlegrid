/** Behaviour that is switched off for now. The maintainer can switch it on again here, in a reviewed change. */
export const SWITCHES: Readonly<Record<'academicCredit' | 'referralCredit' | 'reroute', boolean>> = {
  /** New credit from the academic program. */
  academicCredit: false,
  /** New credit for inviting a buyer. Before this goes on, hold the earnings paid from it (held-earnings.ts). */
  referralCredit: false,
  /** When a tool fails, sending the buyer's request to another developer's tool. */
  reroute: false,
}
