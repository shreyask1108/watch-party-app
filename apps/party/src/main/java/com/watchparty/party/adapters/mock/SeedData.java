package com.watchparty.party.adapters.mock;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.watchparty.party.auth.Role;
import com.watchparty.party.ports.Title;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Path;
import java.util.List;

/** Seed files in {@code adapters/mock/} (003-party-service.md §10). */
record SeedData(List<Title> catalog, List<SeedUser> users) {
  record SeedUser(
      String userId,
      String email,
      String displayName,
      boolean isSubscriber,
      Role role,
      boolean inHoldout,
      String region,
      int age) {}

  static SeedData load(Path dir) {
    ObjectMapper json =
        new ObjectMapper().configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, true);
    try {
      return new SeedData(
          json.readValue(dir.resolve("catalog.json").toFile(), new TypeReference<List<Title>>() {}),
          json.readValue(dir.resolve("users.json").toFile(), new TypeReference<List<SeedUser>>() {}));
    } catch (IOException e) {
      throw new UncheckedIOException("cannot read mock seed data from " + dir.toAbsolutePath(), e);
    }
  }
}
