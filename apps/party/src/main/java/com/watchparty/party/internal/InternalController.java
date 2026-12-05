package com.watchparty.party.internal;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.party.InternalPartyService;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/**
 * Realtime → party calls (§2 "Internal"). Network-restricted: not exposed through the public load
 * balancer, so no end-user token is involved.
 */
@RestController
class InternalController {
  private final InternalPartyService service;

  InternalController(InternalPartyService service) {
    this.service = service;
  }

  record ValidateBody(@NotBlank String partyId, @NotBlank String contentId, @NotBlank String hostUserId) {}

  @PostMapping("/internal/content/validate")
  InternalPartyService.Validation validate(@Valid @RequestBody ValidateBody body) {
    return service.validate(parse(body.partyId()), body.contentId(), body.hostUserId());
  }

  record WatchedBody(@NotBlank String userId, @Min(0) long watchedMs) {}

  record FinalizeBody(
      @NotNull @Pattern(regexp = "HOST_ENDED|HOST_TIMEOUT|IDLE|ABANDONED") String reason,
      @NotNull @Min(0) Integer peakParticipants,
      @NotNull List<@Valid WatchedBody> participants) {}

  @PostMapping("/internal/parties/{id}/finalize")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  void finalizeParty(@PathVariable long id, @Valid @RequestBody FinalizeBody body) {
    service.finalizeParty(
        id,
        body.reason(),
        body.peakParticipants(),
        body.participants().stream()
            .map(p -> new InternalPartyService.Watched(p.userId(), p.watchedMs()))
            .toList());
  }

  /** §6b: after a host KICK. */
  @PostMapping("/internal/parties/{id}/participants/{userId}/removed")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  void removed(@PathVariable long id, @PathVariable String userId) {
    service.removed(id, userId);
  }

  private static long parse(String partyId) {
    try {
      return Long.parseLong(partyId);
    } catch (NumberFormatException e) {
      throw new ApiException(ErrorCode.VALIDATION_FAILED, "The request is invalid.");
    }
  }
}
