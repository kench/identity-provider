/**
 * @fileoverview The Twitch API calls the identity provider makes. Tokens are
 * sent only to Twitch, never logged, and never part of an error message. A
 * failed call's error carries the status and Twitch's own error message.
 */

/** The part of `fetch` these calls use. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const HELIX = 'https://api.twitch.tv/helix';
const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const VALIDATE_URL = 'https://id.twitch.tv/oauth2/validate';

/** The longest part of Twitch's error message an error keeps. */
const MAX_DETAIL = 200;

/**
 * A Twitch API call that failed, with the `message` of Twitch's error body
 * when it had one.
 */
export class TwitchError extends Error {
  constructor(
    readonly call: string,
    readonly status: number,
    readonly detail?: string,
  ) {
    super(`Twitch ${call} answered ${status}${detail ? `: ${detail}` : ''}`);
  }
}

/** What Twitch says about a user access token (Validate Token). */
export interface TokenInfo {
  /** The client ID the token was issued to. */
  readonly clientId?: string;
  /** The user the token is for. */
  readonly userId?: string;
  /** The scopes the token was granted. */
  readonly scopes: string[];
  /** Seconds until the token expires. */
  readonly expiresIn?: number;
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

/**
 * What Twitch says about a user access token (Validate Token): the client,
 * the user and the scopes it was granted. The token is sent only to Twitch.
 */
export async function tokenInfo(
  fetch: Fetch,
  token: string,
  signal?: AbortSignal,
): Promise<TokenInfo> {
  const response = await fetch(VALIDATE_URL, {
    headers: {Authorization: `OAuth ${token}`},
    signal,
  });
  if (!response.ok) {
    throw await failure('Validate Token', response, token);
  }
  const body = (await response.json()) as {
    client_id?: unknown;
    user_id?: unknown;
    scopes?: unknown;
    expires_in?: unknown;
  };
  return {
    clientId: typeof body.client_id === 'string' ? body.client_id : undefined,
    userId: typeof body.user_id === 'string' ? body.user_id : undefined,
    scopes: Array.isArray(body.scopes)
      ? body.scopes.filter(
          (scope): scope is string => typeof scope === 'string',
        )
      : [],
    expiresIn:
      typeof body.expires_in === 'number' ? body.expires_in : undefined,
  };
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
    throw await failure(call, response, token);
  }
  return response.json();
}

/**
 * The error for a failed call, with the `message` of Twitch's JSON error body
 * (cut to `MAX_DETAIL` characters), unless it's missing, unreadable or holds
 * the token.
 */
async function failure(
  call: string,
  response: Response,
  token: string,
): Promise<TwitchError> {
  let detail: string | undefined;
  try {
    const body = (await response.json()) as {message?: unknown};
    if (typeof body.message === 'string' && !body.message.includes(token)) {
      detail = body.message.slice(0, MAX_DETAIL);
    }
  } catch {
    // Not JSON: the status alone.
  }
  return new TwitchError(call, response.status, detail);
}
