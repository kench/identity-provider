import {isTeamId, newTeamId} from '../lambda/team_ids';

describe('newTeamId', () => {
  it('makes UUIDv7s that start with the time', () => {
    const id = newTeamId(0x0194a3b27c1d, () => new Uint8Array(10).fill(0xff));
    expect(id).toBe('0194a3b2-7c1d-7fff-bfff-ffffffffffff');
    expect(isTeamId(id)).toBe(true);
  });

  it('sets the version and variant whatever the random bits', () => {
    const id = newTeamId(0, () => new Uint8Array(10));
    expect(id).toBe('00000000-0000-7000-8000-000000000000');
  });

  it('makes a different ID each time', () => {
    expect(newTeamId()).not.toBe(newTeamId());
    expect(isTeamId(newTeamId())).toBe(true);
  });
});

describe('isTeamId', () => {
  it.each([
    '3f2b8c1e-9a4d-4e7f-b2c1-5d6e7f8a9b0c',
    '0194a3b2-7c1d-7e2f-8a3b-4c5d6e7f8a9b',
  ])('accepts version 4 and 7: %s', id => {
    expect(isTeamId(id)).toBe(true);
  });

  it.each([
    '3F2B8C1E-9A4D-4E7F-B2C1-5D6E7F8A9B0C',
    '3f2b8c1e-9a4d-1e7f-b2c1-5d6e7f8a9b0c',
    '3f2b8c1e-9a4d-4e7f-72c1-5d6e7f8a9b0c',
    '3f2b8c1e9a4d4e7fb2c15d6e7f8a9b0c',
    '3f2b8c1e-9a4d-4e7f-b2c1-5d6e7f8a9b0c/write',
    '',
  ])('refuses anything else: %s', id => {
    expect(isTeamId(id)).toBe(false);
  });
});
