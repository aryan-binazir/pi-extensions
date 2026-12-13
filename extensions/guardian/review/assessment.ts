// Ported from openai/codex codex-rs/ext/guardian-reviewer/src/assessment.rs @ ce0323f (Apache-2.0); see docs/licenses/README.md.

import { truncateText } from './context.ts';

export type GuardianRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type GuardianUserAuthorization = 'unknown' | 'low' | 'medium' | 'high';
export type GuardianAssessmentOutcome = 'allow' | 'deny';

export interface GuardianAssessment {
  riskLevel: GuardianRiskLevel;
  userAuthorization: GuardianUserAuthorization;
  outcome: GuardianAssessmentOutcome;
  rationale: string;
}

const RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;
const USER_AUTHORIZATIONS = ['unknown', 'low', 'medium', 'high'] as const;
const OUTCOMES = ['allow', 'deny'] as const;
/** The rationale goes into the agent's tool result, a notification and the audit entry. */
const MAX_RATIONALE_TOKENS = 500;

export const GUARDIAN_OUTPUT_CONTRACT_PROMPT = `You may use read-only tool checks to gather any additional context you need before deciding. When you are ready to answer, your final message must be strict JSON.

For low-risk actions, give the final answer directly: {"outcome":"allow"}.

For anything else, use this JSON schema:
{
  "risk_level": "low" | "medium" | "high" | "critical",
  "user_authorization": "unknown" | "low" | "medium" | "high",
  "outcome": "allow" | "deny",
  "rationale": string
}`;

function field<T extends string>(payload: Record<string, unknown>, name: string, allowed: readonly T[]): T | undefined {
  const value = payload[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`unknown variant for \`${name}\`: ${JSON.stringify(value)}, expected one of ${allowed.map(item => `\`${item}\``).join(', ')}`);
  }
  return value as T;
}

/**
 * The answer must be exactly one JSON object, optionally inside one Markdown code fence. Codex also accepts an
 * object embedded in prose; that lets text quoted from the reviewed action stand in for the verdict, so it is a
 * review failure here.
 */
export function parseGuardianAssessment(text: string): GuardianAssessment {
  const trimmed = text.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(/^```(?:json)?\s*\n([\s\S]*)```$/.exec(trimmed)?.[1] ?? trimmed);
  } catch {
    throw new Error('guardian assessment was not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('guardian assessment must be a JSON object');
  const payload = parsed as Record<string, unknown>;
  const outcome = field(payload, 'outcome', OUTCOMES);
  if (!outcome) throw new Error('missing field `outcome`');
  if (payload.rationale !== undefined && payload.rationale !== null && typeof payload.rationale !== 'string') {
    throw new Error(`invalid type for \`rationale\`: ${JSON.stringify(payload.rationale)}, expected a string`);
  }
  const rationale = typeof payload.rationale === 'string' && payload.rationale.trim() ? truncateText(payload.rationale, MAX_RATIONALE_TOKENS) : undefined;
  return {
    riskLevel: field(payload, 'risk_level', RISK_LEVELS) ?? (outcome === 'allow' ? 'low' : 'high'),
    userAuthorization: field(payload, 'user_authorization', USER_AUTHORIZATIONS) ?? 'unknown',
    outcome,
    rationale: rationale ?? (outcome === 'allow' ? 'Auto-review returned a low-risk allow decision.' : 'Auto-review returned a deny decision without a rationale.'),
  };
}
