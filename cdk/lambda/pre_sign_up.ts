/**
 * @fileoverview The pre sign-up trigger: runs on a person's first sign-in,
 * before Cognito creates their user. It refuses local users (self sign-up or
 * created by an admin) and users who aren't from one of our providers.
 *
 * Whether a federated user may sign in is decided by the pre token generation
 * trigger, which runs after this one and after the inbound federation trigger
 * whatever their order, so it sees the Twitch facts that trigger stores (LLD
 * 16, section 7.5). A Twitch user who isn't allowed gets a Cognito user but no
 * tokens.
 */

import type {PreSignUpTriggerEvent} from 'aws-lambda';

import {DENIED_MESSAGE, logDenied, upstreamOf} from './sign_in_policy';

/** The deployed trigger. */
export async function handler(
  event: PreSignUpTriggerEvent,
): Promise<PreSignUpTriggerEvent> {
  if (
    event.triggerSource !== 'PreSignUp_ExternalProvider' ||
    upstreamOf(event.userName) === undefined
  ) {
    logDenied(event.triggerSource, event.userName);
    throw new Error(DENIED_MESSAGE);
  }
  return event;
}
