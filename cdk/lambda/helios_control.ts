/**
 * @fileoverview The Helios Control API's resource identifier and scopes,
 * shared by the CDK and the sign-in triggers so that the two can't disagree.
 */

/**
 * The Helios Control API's resource identifier, and the `aud` of the access
 * tokens issued for it. A stable name for the API, not where it's served:
 * nothing needs to answer at this URL. Changing it invalidates every token
 * issued for it.
 */
export const HELIOS_CONTROL_URL = 'https://helios-control.services.kenley.tv';

/** The Helios Control API's scopes: reading devices, and changing them. */
export const HELIOS_CONTROL_SCOPES = {
  read: 'View Helios devices, their streams and Wi-Fi networks',
  write: "Change Helios devices' streams and Wi-Fi networks",
} as const;

/** Whether `scope` is one of the Helios Control API's declared scopes. */
export function isHeliosControlScope(scope: string): boolean {
  return Object.keys(HELIOS_CONTROL_SCOPES).some(
    name => scope === `${HELIOS_CONTROL_URL}/${name}`,
  );
}

/**
 * The scope that says a token's user is in the team `teamId`:
 * `<Helios Control URL>/team/<team ID>`. Added by the pre token generation
 * trigger; helios-cloud decides what the team may do on each device.
 */
export function teamScope(teamId: string): string {
  return `${HELIOS_CONTROL_URL}/team/${teamId}`;
}
