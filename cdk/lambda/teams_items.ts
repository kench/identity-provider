/**
 * @fileoverview The layout of the teams table, `identity-provider-teams`:
 * one table for teams, their members and rules, the Twitch facts rules use,
 * and the team scopes setting. Its keys are `pk` and `sk`.
 *
 * | pk | sk | What |
 * | --- | --- | --- |
 * | `TEAM#<id>` | `META` | a team: `friendlyName`, `status`, `createdAt` |
 * | `TEAM#<id>` | `MEMBER#<iss>#<sub>` | an explicit member (GSI1) |
 * | `TEAM#<id>` | `RULE#<rule id>` | a membership rule, `rule` as JSON (GSI2 while enabled) |
 * | `TEAMNAME#<lowercase name>` | `NAME` | keeps friendly names unique |
 * | `USER#<Twitch iss>#<sub>` | `TWITCH#MODERATED` | the channels a Twitch user moderates (GSI1) |
 * | `SOURCE#twitch-team#<id>` | `META` | a Twitch team's last sync: `syncedAt`, `generation`, `count` |
 * | `SOURCE#twitch-team#<id>` | `TWITCH#<user ID>` | a member of that Twitch team (GSI1) |
 * | `CONFIG` | `TEAM_SCOPES` | whether tokens get team scopes: `mode`, `canary` |
 *
 * GSI1 (`gsi1pk` = `USER#<iss>#<sub>`) finds everything about one user in one
 * query. GSI2 (`gsi2pk` = `RULES`, sparse) finds every enabled rule.
 */

/** The teams table's name. */
export const TEAMS_TABLE_NAME = 'identity-provider-teams';

/** The index of everything about one user. */
export const USER_INDEX = 'gsi1';

/** The index of every enabled rule. */
export const RULES_INDEX = 'gsi2';

/** GSI2's one partition key value. */
export const RULES_PARTITION = 'RULES';

/**
 * How old a Twitch fact (a team sync, or a user's moderated channels) may be
 * and still count. 8 hours for V1 (owner, 2026-12-30); 1 hour later.
 */
export const MAX_FACT_AGE_MS = 8 * 60 * 60 * 1000;

/** The sort key of a team's own item, and of a Twitch team source's. */
export const META = 'META';

/** A team's partition key. */
export function teamKey(teamId: string): string {
  return `TEAM#${teamId}`;
}

/** A user's key in GSI1, and the partition key of their own items. */
export function userKey(issuer: string, sub: string): string {
  return `USER#${issuer}#${sub}`;
}

/** An explicit member's sort key. */
export function memberKey(issuer: string, sub: string): string {
  return `MEMBER#${issuer}#${sub}`;
}

/** A rule's sort key. */
export function ruleKey(ruleId: string): string {
  return `RULE#${ruleId}`;
}

/** The partition key that keeps a friendly name unique. */
export function teamNameKey(friendlyName: string): string {
  return `TEAMNAME#${friendlyName.toLowerCase()}`;
}

/** The sort key of a Twitch user's moderated channels. */
export const MODERATED = 'TWITCH#MODERATED';

/** A Twitch team source's partition key. */
export function twitchTeamSourceKey(twitchTeamId: string): string {
  return `SOURCE#twitch-team#${twitchTeamId}`;
}

/** The sort key of a Twitch user in a source. */
export function twitchUserKey(twitchUserId: string): string {
  return `TWITCH#${twitchUserId}`;
}

/** The team scopes setting's key. */
export const TEAM_SCOPES_KEY = {pk: 'CONFIG', sk: 'TEAM_SCOPES'} as const;

/**
 * Whether tokens get team scopes: `off` for nobody, `canary` only for the
 * users in `canary` (`<iss>#<sub>`), `on` for everyone.
 */
export interface TeamScopes {
  readonly mode: 'off' | 'canary' | 'on';
  readonly canary: readonly string[];
}

/** Team scopes when the setting is missing or unreadable. */
export const TEAM_SCOPES_OFF: TeamScopes = {mode: 'off', canary: []};

/** Whether `scopes` gives the user `(issuer, sub)` team scopes. */
export function teamScopesFor(
  scopes: TeamScopes,
  issuer: string,
  sub: string,
): boolean {
  return (
    scopes.mode === 'on' ||
    (scopes.mode === 'canary' && scopes.canary.includes(`${issuer}#${sub}`))
  );
}
