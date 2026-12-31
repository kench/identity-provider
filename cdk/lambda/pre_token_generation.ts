/**
 * @fileoverview The pre token generation trigger (event version 2): runs
 * every time Cognito issues tokens, refreshes included, so removing someone
 * from the allowlist or a team stops their refresh token too. It decides who
 * may sign in:
 *
 * - Google (Workspace) users;
 * - Twitch users on the allowlist or on any team (P0, owner 2026-12-30);
 * - and, for a Google-only scope (the MCP server's), Google users only.
 *
 * It adds the upstream identity to the ID and access tokens:
 *
 * - `idp_iss`: the upstream provider's issuer.
 * - `idp_sub`: the user's `sub` at that provider.
 *
 * When the tokens are for the Helios Control API and the team scopes setting
 * covers the user, it also adds one scope per team to the access token
 * (`<Helios Control URL>/team/<team ID>`) and the teams' friendly names to
 * the ID token (`helios_teams`, for display only). If the teams can't be
 * read, the tokens carry no teams: access fails closed, sign-in doesn't.
 */

import type {PreTokenGenerationV2TriggerEvent} from 'aws-lambda';

import {allowlistTable} from './allowlist_table';
import {isHeliosControlScope, teamScope} from './helios_control';
import {allowedUpstream, DENIED_MESSAGE, logDenied} from './sign_in_policy';
import type {Allowlist, Upstream} from './sign_in_policy';
import {isTeamId} from './team_ids';
import {TEAM_SCOPES_OFF, teamScopesFor} from './teams_items';
import type {TeamScopes} from './teams_items';
import {teamsTable} from './teams_table';
import type {Team, Teams} from './teams_store';

/** Token claims, as the event's type knows them: strings only. */
type StringMap = Record<string, string>;

/** The trigger, with the allowlist and teams it checks. */
export function preTokenGeneration(
  allowlist: () => Allowlist,
  teams: () => Teams,
) {
  return async (event: PreTokenGenerationV2TriggerEvent) => {
    let userTeams: Promise<Team[]> | undefined;
    const teamsOf = (upstream: Upstream) =>
      (userTeams ??= readTeams(teams, event, upstream));
    const upstream = await allowedUpstream(
      event.userName,
      allowlist(),
      event.request.scopes,
      async user => (await teamsOf(user)).length > 0,
    );
    if (upstream === undefined) {
      logDenied(event.triggerSource, event.userName);
      throw new Error(DENIED_MESSAGE);
    }
    const claims = {idp_iss: upstream.provider.issuer, idp_sub: upstream.sub};
    const idClaims: Record<string, unknown> = {...claims};
    const access: {claimsToAddOrOverride: StringMap; scopesToAdd?: string[]} = {
      claimsToAddOrOverride: claims,
    };

    if (
      (event.request.scopes ?? []).some(isHeliosControlScope) &&
      teamScopesFor(
        await readTeamScopes(teams),
        upstream.provider.issuer,
        upstream.sub,
      )
    ) {
      const helios = (await teamsOf(upstream)).filter(team =>
        isTeamId(team.id),
      );
      access.scopesToAdd = helios.map(team => teamScope(team.id));
      idClaims['helios_teams'] = helios.map(({id, name}) => ({id, name}));
    }

    event.response = {
      claimsAndScopeOverrideDetails: {
        // Version 2 events take arrays and objects as claim values, which
        // the event's type (strings only) doesn't know.
        idTokenGeneration: {claimsToAddOrOverride: idClaims as StringMap},
        accessTokenGeneration: access,
      },
    };
    return event;
  };
}

/** The user's teams, or none if they can't be read. */
async function readTeams(
  teams: () => Teams,
  event: PreTokenGenerationV2TriggerEvent,
  upstream: Upstream,
): Promise<Team[]> {
  try {
    const attributes = event.request.userAttributes;
    return await teams().teamsOf({
      issuer: upstream.provider.issuer,
      sub: upstream.sub,
      email: attributes['email'],
      emailVerified: attributes['email_verified'] === 'true',
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        message: 'teams unreadable; issuing tokens without teams',
        issuer: upstream.provider.issuer,
        sub: upstream.sub,
        error: String(error),
      }),
    );
    return [];
  }
}

/** The team scopes setting, or off if it can't be read. */
async function readTeamScopes(teams: () => Teams): Promise<TeamScopes> {
  try {
    return await teams().teamScopes();
  } catch (error) {
    console.error(
      JSON.stringify({
        message: 'team scopes setting unreadable; treated as off',
        error: String(error),
      }),
    );
    return TEAM_SCOPES_OFF;
  }
}

/** The deployed trigger. */
export const handler = preTokenGeneration(allowlistTable, teamsTable);
