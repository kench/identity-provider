import type {Fetch} from '../lambda/twitch';

/** A request the fake Twitch got. */
export interface TwitchRequest {
  readonly url: URL;
  readonly init: RequestInit;
}

/**
 * A fake Twitch: `routes` answers each request by its path, with a JSON body
 * and a status (200 by default). `requests` records them.
 */
export function fakeTwitch(
  routes: Record<string, (url: URL) => {status?: number; body?: unknown}>,
): Fetch & {requests: TwitchRequest[]} {
  const requests: TwitchRequest[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    requests.push({url: parsed, init});
    const route = routes[parsed.pathname];
    if (route === undefined) {
      return new Response('not found', {status: 404});
    }
    const {status = 200, body = {}} = route(parsed);
    return new Response(JSON.stringify(body), {status});
  };
  return Object.assign(fetch, {requests});
}
