# Teams

Teams are groups of people that Helios devices grant access to. The design, and why it works the
way it does, is in "Helios - LLD 16: Teams and Fine-Grained Access Control" in Notion. This page
covers running it.

How it works:

- A team has an ID, a UUIDv7 that never changes, and a friendly name that people see and that can
  change. Friendly names are unique, ignoring case.
- People are on a team because a rule matches them, or because they were added by hand.
- A token for the Helios Control API carries one scope per team the person is on,
  `https://helios-control.services.kenley.tv/team/<team ID>`. The ID token carries the same teams
  as `helios_teams`, `[{"id": …, "name": …}]`, for showing their names. Which devices a team can
  read or write is set on the devices, in helios-cloud, not here.
- A Twitch user may sign in if they're on the allowlist or on any team. Google (Workspace) users
  needn't be on a team to sign in.

Everything is in one DynamoDB table, `identity-provider-teams`. Change it with the command below,
not in the console: the command checks rules and keeps friendly names unique.

## Rules

A rule is JSON. A person is on the team if any of its enabled rules matches them.

| Rule | Matches |
| --- | --- |
| `{"claim": "idp_iss", "eq": "https://accounts.google.com"}` | everyone who signs in with Google |
| `{"claim": "email", "endsWith": "@kenley.tv"}` | verified emails in that domain (`eq`, `endsWith` or `in`; claims `idp_iss`, `idp_sub`, `email`) |
| `{"user": ["<iss>#<sub>", …]}` | the people listed |
| `{"twitchTeam": "3685"}` | members of the Twitch team with that ID |
| `{"twitchModerator": "12345", "includeBroadcaster": true}` | moderators of that channel, and the broadcaster |
| `{"all": [rule, …]}`, `{"any": [rule, …]}`, `{"not": rule}` | combinations |

Twitch teams and channels are by ID, never by name: names can change. Find an ID with the Twitch
API's Get Users (for a channel) or Get Teams (for a team).

Twitch facts are copied, not looked up at each sign-in, and count for at most 8 hours:

- **Twitch teams:** a Lambda function, `TwitchTeamSync`, copies the members of every Twitch team a
  rule names, every hour. If it fails for 8 hours, those teams lose their Twitch members until it
  works again. Its logs are in `/identity-provider/twitch-team-sync`.
- **Moderators:** when someone signs in with Twitch, the inbound federation trigger asks Twitch
  which channels they moderate and keeps the ones rules name. Someone made a moderator after they
  signed in is on the team after they sign in again. While `MODERATED_CHANNELS_MODE` in
  `cdk/lib/sign_in_triggers.ts` is `log`, the trigger only logs that it ran, in
  `/identity-provider/inbound-federation`, and asks Twitch nothing.

## The command

From `cdk/`, with AWS credentials for the account (us-west-2):

```sh
npx tsx scripts/teams.ts list
npx tsx scripts/teams.ts create --name "<friendly name>" [--description "<text>"]
npx tsx scripts/teams.ts rename --team <team ID> --name "<friendly name>"
npx tsx scripts/teams.ts disable --team <team ID>      # or enable
npx tsx scripts/teams.ts add-rule --team <team ID> --rule '<rule JSON>'
npx tsx scripts/teams.ts remove-rule --team <team ID> --rule-id <rule ID>
npx tsx scripts/teams.ts add-member --team <team ID> --user '<iss>#<sub>'
npx tsx scripts/teams.ts remove-member --team <team ID> --user '<iss>#<sub>'
npx tsx scripts/teams.ts team-scopes --mode off|canary|on [--canary '<iss>#<sub>']…
```

`create` and `add-rule` print the new ID. A disabled team is in no one's tokens. Changes reach
tokens within a minute, the longest the triggers keep them; people get them with their next token,
within an hour.

## Team scopes

Whether tokens get team scopes is a switch in the table, so it can be turned on for one person
first and off again without a deploy:

- `off`, the default: no team scopes for anyone. Sign-in by team membership still works.
- `canary`: team scopes only for the people listed with `--canary`.
- `on`: team scopes for everyone.

## The P0 teams

After the stack is deployed, the owner creates the three P0 teams. Keep the printed team IDs:
helios-cloud needs them.

1. **Kenley Workspace**, everyone in the Workspace, with access to every device:

   ```sh
   npx tsx scripts/teams.ts create --name "Kenley Workspace"
   npx tsx scripts/teams.ts add-rule --team <Kenley Workspace ID> \
     --rule '{"claim": "idp_iss", "eq": "https://accounts.google.com"}'
   ```

   Its ID is helios-cloud's `ADMIN_TEAM_ID`.

2. **Channel moderators**, the moderators and broadcasters of the channels the owner chose
   (their Twitch user IDs are kept out of this repository). helios-cloud gives it write access
   to the Orange Pi.

   ```sh
   npx tsx scripts/teams.ts create --name "Channel moderators"
   npx tsx scripts/teams.ts add-rule --team <Channel moderators ID> --rule '{"any": [
     {"twitchModerator": "<channel ID>", "includeBroadcaster": true},
     {"twitchModerator": "<other channel ID>", "includeBroadcaster": true}]}'
   ```

3. **SOBA**, the members of the Twitch team soba (3685), with no devices for now:

   ```sh
   npx tsx scripts/teams.ts create --name "SOBA"
   npx tsx scripts/teams.ts add-rule --team <SOBA ID> --rule '{"twitchTeam": "3685"}'
   ```

Then turn team scopes on for the owner alone, check a token, and only then for everyone:

```sh
npx tsx scripts/teams.ts team-scopes --mode canary --canary 'https://accounts.google.com#<owner Google sub>'
npx tsx scripts/teams.ts team-scopes --mode on
```

`MODERATED_CHANNELS_MODE` is `on`, so moderators join Channel moderators at their next Twitch
sign-in. Its first deploy was `log`, to show the trigger runs on Twitch sign-ins.
