/**
 * @fileoverview The Twitch API calls the identity provider makes. Tokens are
 * sent only to Twitch, never logged, and never part of an error message.
 */

/** The part of `fetch` these calls use. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const HELIX = 'https://api.twitch.tv/helix';
const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';

/** A Twitch API call that failed. */
export class TwitchError extends Error {
  constructor(
    readonly call: string,
    readonly status: number,
  ) {
    super(`Twitch ${call} answered ${status}`);
  }
}

/** The result of Get Moderated Channels. */
export interface ModeratedChannels {
  /** The broadcaster IDs of the channels the user moderates. */
  readonly channels: Set<string>;
  /** Whether the list stopped at the page limit. */
  readonly truncated: boolean;
}

/**
 * The channels a user moderates (Get Moderated Channels), with the user's own
 * token, which needs `user:read:moderated_channels`. At most `maxPages` pages
 * of 100.
 */
export async function moderatedChannels(
  fetch: Fetch,
  options: {
    readonly userToken: string;
    readonly clientId: string;
    readonly userId: string;
    readonly signal?: AbortSignal;
    readonly maxPages?: number;
  },
): Promise<ModeratedChannels> {
  const channels = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < (options.maxPages ?? 5); page++) {
    const query = new URLSearchParams({user_id: options.userId, first: '100'});
    if (cursor) {
      query.set('after', cursor);
    }
    const body = (await helix(
      fetch,
      'Get Moderated Channels',
      `${HELIX}/moderation/channels?${query}`,
      options.userToken,
      options.clientId,
      options.signal,
    )) as {
      data?: {broadcaster_id?: string}[];
      pagination?: {cursor?: string};
    };
    for (const item of body.data ?? []) {
      if (item.broadcaster_id) {
        channels.add(item.broadcaster_id);
      }
    }
    cursor = body.pagination?.cursor || undefined;
    if (!cursor) {
      return {channels, truncated: false};
    }
  }
  return {channels, truncated: true};
}

/** An app access token (client credentials grant). */
export async function appAccessToken(
  fetch: Fetch,
  clientId: string,
  clientSecret: string,
): Promise<string> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    }).toString(),
  });
  if (!response.ok) {
    throw new TwitchError('token', response.status);
  }
  const body = (await response.json()) as {access_token?: string};
  if (!body.access_token) {
    throw new TwitchError('token', response.status);
  }
  return body.access_token;
}

/**
 * The user IDs of a Twitch team's members (Get Teams), or `undefined` if
 * there's no such team.
 */
export async function teamMembers(
  fetch: Fetch,
  options: {
    readonly appToken: string;
    readonly clientId: string;
    readonly teamId: string;
  },
): Promise<Set<string> | undefined> {
  const body = (await helix(
    fetch,
    'Get Teams',
    `${HELIX}/teams?${new URLSearchParams({id: options.teamId})}`,
    options.appToken,
    options.clientId,
  )) as {data?: {users?: {user_id?: string}[]}[]};
  const team = body.data?.[0];
  if (team === undefined) {
    return undefined;
  }
  return new Set(
    (team.users ?? []).flatMap(user => (user.user_id ? [user.user_id] : [])),
  );
}

async function helix(
  fetch: Fetch,
  call: string,
  url: string,
  token: string,
  clientId: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetch(url, {
    headers: {Authorization: `Bearer ${token}`, 'Client-Id': clientId},
    signal,
  });
  if (!response.ok) {
    throw new TwitchError(call, response.status);
  }
  return response.json();
}
