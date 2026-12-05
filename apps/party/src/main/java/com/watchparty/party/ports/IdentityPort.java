package com.watchparty.party.ports;

import java.util.Optional;

/** Identity service boundary: accounts and token issuance (000-architecture.md §9). */
public interface IdentityPort {
  /**
   * Creates a {@code USER} account named {@code displayName}, or a name derived from the email if
   * null. Throws {@code ACCOUNT_EXISTS} if the email is taken.
   */
  Session register(String email, String displayName);

  /** Throws {@code ACCOUNT_NOT_FOUND} if no account has this email. */
  Session login(String email);

  Optional<Identity> find(String userId);

  /** An issued token for a signed-in account. */
  record Session(String token, String userId, String displayName) {}
}
