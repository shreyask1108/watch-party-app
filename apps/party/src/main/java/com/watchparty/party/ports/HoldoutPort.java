package com.watchparty.party.ports;

/**
 * Experiment assignment for the conversion holdout {@code party_invite_holdout}
 * (004-analytics.md §5). Deterministic: a user keeps one arm across visits and devices. Callers
 * decide eligibility (first join, non-subscriber, before the end date); this only picks the arm.
 */
public interface HoldoutPort {
  /** True if the user is in the {@code HOLDOUT} arm, false for {@code PARTY}. */
  boolean inHoldout(String userId);
}
