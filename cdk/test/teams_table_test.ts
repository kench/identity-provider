const ENV = 'TEAMS_TABLE';

describe('teamsTable', () => {
  afterEach(() => {
    delete process.env[ENV];
  });

  function freshModule(): typeof import('../lambda/teams_table') {
    let module: typeof import('../lambda/teams_table') | undefined;
    jest.isolateModules(() => {
      module = require('../lambda/teams_table');
    });
    return module!;
  }

  it('reads the table named by TEAMS_TABLE, once', () => {
    process.env[ENV] = 'identity-provider-teams';
    const {TEAMS_TABLE_ENV, teamsTable} = freshModule();
    expect(TEAMS_TABLE_ENV).toBe(ENV);
    const teams = teamsTable();
    // A class from the isolated module registry, so compared by name.
    expect(teams.constructor.name).toBe('TableTeams');
    expect(teamsTable()).toBe(teams);
  });

  it('fails without TEAMS_TABLE', () => {
    expect(() => freshModule().teamsTable()).toThrow("TEAMS_TABLE isn't set");
  });
});
