/**
 * @fileoverview The inbound federation trigger: runs at every federated
 * sign-in, before Cognito creates or updates the user, with the upstream
 * provider's token response (LLD 16, section 7.1).
 *
 * For a Twitch sign-in it asks Twitch which channels the user moderates (Get
 * Moderated Channels, with the user's own token) and stores those that
 * `twitchModerator` rules name, with the time it checked. The token itself is
 * never stored or logged.
 *
 * It never changes the user's attributes (`userAttributesToMap` is always
 * `{}`) and never fails: an exception here would break every federated
 * sign-in. A failure leaves the stored channels as they were, to age out.
 *
 * When Twitch answers 401, it asks Twitch about the token (Validate Token)
 * and logs the scopes it was granted and whether its client and user match
 * the ID token's, to tell a missing scope from a wrong client or user.
 *
 * `MODERATED_CHANNELS_MODE` is `log` (the first deploy: log only that it ran)
 * or `on`. `TWITCH_CLIENT_ID` is our Twitch app's client ID, which Twitch
 * needs with the user's token. The `aud` Cognito passes on from Twitch's ID
 * token isn't it: Twitch answers "Client ID and OAuth token do not match".
 */

import type {InboundFederationTriggerEvent} from 'aws-lambda';

import {TWITCH} from './sign_in_providers';
import {teamsTable} from './teams_table';
import type {Teams} from './teams_store';
import {TwitchError, moderatedChannels, tokenInfo} from './twitch';
import type {Fetch, ModeratedChannels} from './twitch';

/** The environment variable that turns the Twitch check on. */
export const MODERATED_CHANNELS_MODE_ENV = 'MODERATED_CHANNELS_MODE';

/** The environment variable that holds our Twitch app's client ID. */
export const TWITCH_CLIENT_ID_ENV = 'TWITCH_CLIENT_ID';

/** How long Twitch gets, in all, within Cognito's 5 seconds. */
export const TWITCH_BUDGET_MS = 3000;

/**
 * The trigger, with the teams table, the mode, `fetch` and our Twitch app's
 * client ID.
 */
export function inboundFederation(
  teams: () => Teams,
  mode: () => string | undefined,
  fetch: Fetch,
  clientId: () => string | undefined,
) {
  return async (event: InboundFederationTriggerEvent) => {
    try {
      await check(event, teams, mode() === 'on', fetch, clientId);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: 'moderated channels not checked',
          provider: event.request.providerName,
          error: String(error),
        }),
      );
    }
    event.response = {userAttributesToMap: {}};
    return event;
  };
}

async function check(
  event: InboundFederationTriggerEvent,
  teams: () => Teams,
  on: boolean,
  fetch: Fetch,
  twitchClientId: () => string | undefined,
): Promise<void> {
  const {providerName, attributes} = event.request;
  const token = attributes.tokenResponse?.['access_token'];
  console.log(
    JSON.stringify({
      message: 'inbound federation',
      provider: providerName,
      hasAccessToken: typeof token === 'string' && token !== '',
      mode: on ? 'on' : 'log',
    }),
  );
  if (!on || providerName !== TWITCH.name || !token) {
    return;
  }
  // Twitch's ID token: `sub` is the user's Twitch ID.
  const sub = attributes.idToken?.['sub'];
  if (!sub) {
    throw new Error("Twitch's ID token has no sub");
  }
  const clientId = twitchClientId();
  if (!clientId) {
    throw new Error(`${TWITCH_CLIENT_ID_ENV} is not set`);
  }
  const wanted = await teams().ruleChannels();
  if (wanted.size === 0) {
    return;
  }
  const signal = AbortSignal.timeout(TWITCH_BUDGET_MS);
  let found: ModeratedChannels;
  try {
    found = await moderatedChannels(fetch, {
      userToken: token,
      clientId,
      userId: sub,
      signal,
    });
  } catch (error) {
    if (error instanceof TwitchError && error.status === 401) {
      await logTokenInfo(fetch, token, clientId, sub, signal);
    }
    throw error;
  }
  const channels = [...found.channels].filter(channel => wanted.has(channel));
  await teams().putModeratedChannels(sub, channels);
  console.log(
    JSON.stringify({
      message: 'moderated channels stored',
      sub,
      channels: channels.length,
      truncated: found.truncated,
    }),
  );
}

/**
 * Logs what Twitch says about a token it refused: its scopes and whether its
 * client and user match, never the token or the IDs themselves.
 */
async function logTokenInfo(
  fetch: Fetch,
  token: string,
  clientId: string,
  sub: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    const info = await tokenInfo(fetch, token, signal);
    console.error(
      JSON.stringify({
        message: 'Twitch token refused',
        scopes: info.scopes,
        clientIdMatches: info.clientId === clientId,
        userIdMatches: info.userId === sub,
        expiresIn: info.expiresIn,
      }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        message: 'Twitch token refused',
        validateError: String(error),
      }),
    );
  }
}

/** The deployed trigger. */
export const handler = inboundFederation(
  teamsTable,
  () => process.env[MODERATED_CHANNELS_MODE_ENV],
  (url, init) => fetch(url, init),
  () => process.env[TWITCH_CLIENT_ID_ENV],
);
