package com.watchparty.party;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.util.Arrays;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.Resource;
import org.springframework.core.io.support.PathMatchingResourcePatternResolver;

class MigrationsTest {
  @Test
  void baselineMigrationIsOnFlywaysPath() throws IOException {
    Resource[] migrations =
        new PathMatchingResourcePatternResolver().getResources("classpath:db/migration/*.sql");
    assertThat(Arrays.stream(migrations).map(Resource::getFilename))
        .contains("V1__baseline.sql", "V2__party_schema.sql", "V3__identity_mock.sql",
            "V4__identity_mock_subscriptions.sql");
  }
}
