package com.watchparty.party.party;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;

/** Error constructors shared across endpoints. */
final class PartyErrors {
  private PartyErrors() {}

  /** A valid token for an account the identity service no longer knows. */
  static ApiException unauthorized() {
    return new ApiException(ErrorCode.UNAUTHORIZED, "Please sign in to continue.");
  }

  static ApiException notFound() {
    return new ApiException(ErrorCode.NOT_FOUND, "Not found.");
  }

  static ApiException invalidInvite() {
    return new ApiException(ErrorCode.INVALID_INVITE, "This invite link isn't valid any more.");
  }

  static ApiException ended() {
    return new ApiException(ErrorCode.PARTY_ENDED, "This party has ended.");
  }
}
