package com.watchparty.party.ports;

import com.watchparty.party.auth.Role;

/**
 * An identity record as the identity service sees it. {@code region} and {@code age} are read at
 * check time and never stored by this service (specs/technical/003-party-service.md §1).
 */
public record Identity(String userId, String displayName, Role role, String region, int age) {}
