package com.watchparty.party.it;

import static org.assertj.core.api.Assertions.assertThat;

import com.watchparty.party.support.IntegrationTest;
import java.util.List;
import org.junit.jupiter.api.Test;

/** Spec 003 §12 "no PII": schema inspection. */
class SchemaIT extends IntegrationTest {
  @Test
  void noPiiColumns() {
    List<String> columns = jdbc.queryForList(
        "SELECT table_name || '.' || column_name FROM information_schema.columns"
            + " WHERE table_schema = 'public' AND table_name <> 'flyway_schema_history'",
        String.class);
    assertThat(columns).contains("parties.host_user_id", "participants.user_id", "feedback.user_id");
    assertThat(columns).noneMatch(c ->
        c.matches(".*\\.(.*email.*|.*phone.*|.*name.*|.*display.*|region|age|.*birth.*|dob|device.*|ip.*)"));
  }
}
