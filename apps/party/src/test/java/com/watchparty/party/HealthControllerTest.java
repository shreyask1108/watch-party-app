package com.watchparty.party;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import com.watchparty.party.auth.JwtCodec;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.test.web.servlet.MockMvc;

@WebMvcTest(HealthController.class)
@Import({JwtCodec.class, ClockConfig.class})
class HealthControllerTest {
  @Autowired private MockMvc mvc;

  @Test
  void healthzReturns200() throws Exception {
    mvc.perform(get("/healthz")).andExpect(status().isOk()).andExpect(content().string("ok\n"));
  }
}
