package com.watchparty.party.ports;

import java.util.List;

/** A catalog title, as the catalog service describes it. */
public record Title(
    String id,
    String title,
    String type,
    long durationMs,
    String posterUrl,
    String playbackUrl,
    boolean partyEnabled,
    int minAge,
    List<String> regions) {
  public boolean isVod() {
    return "VOD".equals(type);
  }
}
