import type { EndReason, ErrorCode } from '@watch-party/protocol';
import { describe, expect, it } from 'vitest';
import { ApiError, NetworkError } from '../../api/http';
import { END_REASON_COPY, endedToast, joinErrorCopy, wsErrorCopy } from '../errors';

describe('WS error copy (005 §9)', () => {
  const table: [ErrorCode, string | null][] = [
    ['NOT_HOST', 'Only the host can do that'],
    ['RATE_LIMITED', null],
    ['MUTED', "You're muted in this party"],
    ['INVALID_STATE', "That's not possible right now"],
    ['INVALID_COMMAND', 'That title can\'t be watched in a party.'],
    ['MESSAGE_TOO_LONG', 'Message is too long'],
    ['PARTY_ENDED', 'This party has ended'],
    ['UNAVAILABLE', 'Having trouble reaching the party — retrying'],
  ];
  it.each(table)('%s', (code, copy) => {
    expect(wsErrorCopy(code, "That title can't be watched in a party.")).toBe(copy);
  });
});

describe('REST error copy', () => {
  it('maps codes, falls back to the server message, and treats network errors as transient', () => {
    expect(joinErrorCopy(new ApiError(403, 'INVALID_INVITE', 'x'))).toBe("This invite isn't valid anymore");
    expect(joinErrorCopy(new ApiError(410, 'PARTY_ENDED', 'x'))).toBe('This party no longer exists');
    expect(joinErrorCopy(new ApiError(403, 'NOT_PARTICIPANT', 'x'))).toBe(
      "You're no longer in this party. Open the invite link to join again.",
    );
    expect(joinErrorCopy(new ApiError(403, 'AGE_RESTRICTED', 'This title is age-restricted.'))).toBe('This title is age-restricted.');
    expect(joinErrorCopy(new NetworkError(new Error()))).toBe('Having trouble reaching the party — retrying');
  });
});

describe('ended toast (005 §8.8): third person, seen by everyone in the room', () => {
  const table: [EndReason, string][] = [
    ['HOST_ENDED', 'This party has ended · The host ended it'],
    ['HOST_TIMEOUT', 'This party has ended · The host was away too long'],
    ['IDLE', 'This party has ended · It went idle after the film'],
    ['ABANDONED', 'This party has ended · Nobody joined, so it closed'],
  ];
  it.each(table)('%s', (reason, copy) => {
    expect(endedToast(reason)).toBe(copy);
  });
  it('no reason known', () => expect(endedToast(null)).toBe('This party has ended'));
  it('Home keeps the first-person history wording', () => {
    expect(END_REASON_COPY.HOST_ENDED).toBe('You ended it');
  });
});
