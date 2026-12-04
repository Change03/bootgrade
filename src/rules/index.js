/**
 * Free registry: the core rule pack only.
 */
import { coreRules } from './core.js';

export const allRules = coreRules;
export const rulesById = new Map(allRules.map((rule) => [rule.id, rule]));

export function ruleById(id) {
  return rulesById.get(String(id).toUpperCase()) ?? null;
}

export function coreRulesOnly() {
  return coreRules;
}
