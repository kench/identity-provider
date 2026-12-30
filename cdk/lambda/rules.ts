/**
 * @fileoverview Team membership rules: declarative predicates over who a user
 * is and what we know about them from Twitch. A rule is data, never code.
 *
 * ```json
 * {"any": [
 *   {"twitchModerator": "86052737", "includeBroadcaster": true},
 *   {"twitchTeam": "3685"}
 * ]}
 * ```
 *
 * Twitch channels and teams are named by their numeric IDs, never by login or
 * name, which can change.
 */

import {TWITCH} from './sign_in_providers';

/** A claim a rule can compare. */
export type RuleClaim = 'idp_iss' | 'idp_sub' | 'email';

/** A membership rule. */
export type Rule =
  | {readonly all: readonly Rule[]}
  | {readonly any: readonly Rule[]}
  | {readonly not: Rule}
  | {
      readonly claim: RuleClaim;
      readonly eq?: string;
      readonly endsWith?: string;
      readonly in?: readonly string[];
    }
  | {readonly user: readonly string[]}
  | {readonly twitchTeam: string}
  | {readonly twitchModerator: string; readonly includeBroadcaster?: boolean};

/** What a rule is evaluated against. */
export interface Facts {
  /** The upstream issuer (`idp_iss`). */
  readonly issuer: string;
  /** The user's `sub` at the upstream issuer (`idp_sub`). */
  readonly sub: string;
  /** The user's email, if any. */
  readonly email?: string;
  /** Whether the provider verified the email. */
  readonly emailVerified: boolean;
  /** The Twitch teams the user is in, as of a fresh sync. */
  readonly twitchTeams: ReadonlySet<string>;
  /** The channels the user moderates, as of a fresh check. */
  readonly moderatedChannels: ReadonlySet<string>;
}

/** A rule that doesn't parse. */
export class RuleError extends Error {}

const CLAIMS: readonly RuleClaim[] = ['idp_iss', 'idp_sub', 'email'];
const TWITCH_ID = /^[0-9]{1,20}$/;
const MAX_DEPTH = 8;

/** Parses a rule, refusing anything outside the grammar. */
export function parseRule(value: unknown, depth = 0): Rule {
  if (depth > MAX_DEPTH) {
    throw new RuleError(`rules nest at most ${MAX_DEPTH} deep`);
  }
  const rule = object(value);
  const keys = Object.keys(rule);
  const only = (...allowed: string[]) => {
    const extra = keys.filter(key => !allowed.includes(key));
    if (extra.length > 0) {
      throw new RuleError(`unexpected keys: ${extra.join(', ')}`);
    }
  };
  if ('all' in rule || 'any' in rule) {
    const op = 'all' in rule ? 'all' : 'any';
    only(op);
    const children = rule[op];
    if (!Array.isArray(children) || children.length === 0) {
      throw new RuleError(`${op} needs a non-empty list of rules`);
    }
    const parsed = children.map(child => parseRule(child, depth + 1));
    return op === 'all' ? {all: parsed} : {any: parsed};
  }
  if ('not' in rule) {
    only('not');
    return {not: parseRule(rule['not'], depth + 1)};
  }
  if ('claim' in rule) {
    only('claim', 'eq', 'endsWith', 'in');
    const claim = rule['claim'];
    if (!CLAIMS.includes(claim as RuleClaim)) {
      throw new RuleError(`claim must be one of ${CLAIMS.join(', ')}`);
    }
    const tests = keys.filter(key => key !== 'claim');
    if (tests.length !== 1) {
      throw new RuleError('claim needs exactly one of eq, endsWith, in');
    }
    if (tests[0] === 'in') {
      return {claim: claim as RuleClaim, in: strings(rule['in'], 'in')};
    }
    const test = tests[0] as 'eq' | 'endsWith';
    return {claim: claim as RuleClaim, [test]: string(rule[test], test)};
  }
  if ('user' in rule) {
    only('user');
    const users = strings(rule['user'], 'user');
    for (const user of users) {
      if (user.lastIndexOf('#') <= 0 || user.endsWith('#')) {
        throw new RuleError(`users are <iss>#<sub>: ${user}`);
      }
    }
    return {user: users};
  }
  if ('twitchTeam' in rule) {
    only('twitchTeam');
    return {twitchTeam: twitchId(rule['twitchTeam'], 'twitchTeam')};
  }
  if ('twitchModerator' in rule) {
    only('twitchModerator', 'includeBroadcaster');
    const channel = twitchId(rule['twitchModerator'], 'twitchModerator');
    const include = rule['includeBroadcaster'];
    if (include === undefined) {
      return {twitchModerator: channel};
    }
    if (typeof include !== 'boolean') {
      throw new RuleError('includeBroadcaster must be true or false');
    }
    return {twitchModerator: channel, includeBroadcaster: include};
  }
  throw new RuleError(`not a rule: ${JSON.stringify(value)}`);
}

/** Whether the user described by `facts` matches `rule`. */
export function matches(rule: Rule, facts: Facts): boolean {
  if ('all' in rule) {
    return rule.all.every(child => matches(child, facts));
  }
  if ('any' in rule) {
    return rule.any.some(child => matches(child, facts));
  }
  if ('not' in rule) {
    return !matches(rule.not, facts);
  }
  if ('claim' in rule) {
    const value = claimValue(rule.claim, facts);
    if (value === undefined) {
      return false;
    }
    if (rule.eq !== undefined) {
      return value === rule.eq;
    }
    if (rule.endsWith !== undefined) {
      return value.endsWith(rule.endsWith);
    }
    return rule.in!.includes(value);
  }
  if ('user' in rule) {
    return rule.user.includes(`${facts.issuer}#${facts.sub}`);
  }
  if (facts.issuer !== TWITCH.issuer) {
    // Twitch facts are about Twitch users only.
    return false;
  }
  if ('twitchTeam' in rule) {
    return facts.twitchTeams.has(rule.twitchTeam);
  }
  return (
    facts.moderatedChannels.has(rule.twitchModerator) ||
    (rule.includeBroadcaster === true && facts.sub === rule.twitchModerator)
  );
}

/** The Twitch channels whose moderators `rule` asks about. */
export function moderatedChannelsIn(rule: Rule): string[] {
  return leaves(rule).flatMap(leaf =>
    'twitchModerator' in leaf ? [leaf.twitchModerator] : [],
  );
}

/** The Twitch teams `rule` asks about. */
export function twitchTeamsIn(rule: Rule): string[] {
  return leaves(rule).flatMap(leaf =>
    'twitchTeam' in leaf ? [leaf.twitchTeam] : [],
  );
}

function leaves(rule: Rule): Rule[] {
  if ('all' in rule) {
    return rule.all.flatMap(leaves);
  }
  if ('any' in rule) {
    return rule.any.flatMap(leaves);
  }
  if ('not' in rule) {
    return leaves(rule.not);
  }
  return [rule];
}

function claimValue(claim: RuleClaim, facts: Facts): string | undefined {
  switch (claim) {
    case 'idp_iss':
      return facts.issuer;
    case 'idp_sub':
      return facts.sub;
    case 'email':
      // An unverified email proves nothing.
      return facts.emailVerified ? facts.email : undefined;
  }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RuleError(`not a rule: ${JSON.stringify(value)}`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new RuleError(`${name} must be a non-empty string`);
  }
  return value;
}

function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new RuleError(`${name} needs a non-empty list of strings`);
  }
  return value.map(item => string(item, name));
}

function twitchId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !TWITCH_ID.test(value)) {
    throw new RuleError(`${name} must be a numeric Twitch ID, as a string`);
  }
  return value;
}
