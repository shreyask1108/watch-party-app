package com.watchparty.party.party;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import com.watchparty.party.events.Event;
import com.watchparty.party.events.EventPublisher;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import java.util.HashMap;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/**
 * {@code POST /v1/events/cta} (003-party-service.md §9f). The party service only stamps these:
 * their content is the client's report, so they carry {@code clientReported: true} and are never
 * counted as a conversion (004-analytics.md §1).
 */
@RestController
class CtaController {
  private final EventPublisher events;

  CtaController(EventPublisher events) {
    this.events = events;
  }

  record CtaBody(
      @NotNull @Pattern(regexp = "CONTENT_END|CREATE_BLOCKED") String surface,
      @NotNull @Pattern(regexp = "SHOWN|CLICKED") String action,
      @Pattern(regexp = "[0-9]{1,19}") String partyId) {}

  @PostMapping("/v1/events/cta")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  void cta(AuthUser caller, @Valid @RequestBody CtaBody body) {
    // Admins never see a subscribe CTA: they can't host or join (§11 ADMIN_ACCOUNT).
    if (caller.isAdmin()) {
      throw new ApiException(ErrorCode.ADMIN_ACCOUNT, "Admin accounts don't see these prompts.");
    }
    Long partyId = body.partyId() == null ? null : parsePartyId(body.partyId());
    Map<String, Object> props = new HashMap<>();
    props.put("surface", body.surface());
    props.put("clientReported", true);
    String type = "SHOWN".equals(body.action()) ? "cta_shown" : "cta_clicked";
    events.publish(new Event(Event.INTERACTION, type, partyId, caller.userId(), props));
  }

  private static long parsePartyId(String partyId) {
    try {
      return Long.parseLong(partyId); // 19 digits can still overflow a long
    } catch (NumberFormatException e) {
      throw new ApiException(ErrorCode.VALIDATION_FAILED, "The request is invalid.");
    }
  }
}
