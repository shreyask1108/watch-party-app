package com.watchparty.party.auth;

/** The verified caller of an authenticated request. */
public record AuthUser(String userId, Role role) {
  public boolean isAdmin() {
    return role == Role.ADMIN;
  }
}
