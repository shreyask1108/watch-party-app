package com.watchparty.party;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/** Liveness probe. */
@RestController
class HealthController {
  @GetMapping(value = "/healthz", produces = "text/plain")
  String healthz() {
    return "ok\n";
  }
}
