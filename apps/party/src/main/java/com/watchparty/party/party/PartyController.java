package com.watchparty.party.party;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Public and authenticated party endpoints (specs/technical/003-party-service.md §2). */
@RestController
class PartyController {
  private final CreatePartyService create;
  private final JoinService join;
  private final InviteService invites;
  private final LeaveService leave;
  private final FeedbackService feedback;
  private final MyPartiesService myParties;
  private final ClientIp clientIp;

  PartyController(
      CreatePartyService create,
      JoinService join,
      InviteService invites,
      LeaveService leave,
      FeedbackService feedback,
      MyPartiesService myParties,
      ClientIp clientIp) {
    this.create = create;
    this.join = join;
    this.invites = invites;
    this.leave = leave;
    this.feedback = feedback;
    this.myParties = myParties;
    this.clientIp = clientIp;
  }

  /** Capacity range is a business rule (422 INVALID_CAPACITY), not a shape check. */
  record CreateBody(
      @Size(max = 64) String contentId, @NotNull Integer capacity, @Size(max = 100) String title) {}

  @PostMapping("/v1/parties")
  ResponseEntity<CreatePartyService.Response> create(
      AuthUser caller,
      @RequestHeader(name = "Idempotency-Key", required = false) String key,
      @Valid @RequestBody CreateBody body) {
    if (key == null || key.isBlank()) {
      throw new ApiException(
          ErrorCode.IDEMPOTENCY_KEY_REQUIRED, "The Idempotency-Key header is required.");
    }
    if (key.length() > 128) {
      throw new ApiException(ErrorCode.VALIDATION_FAILED, "The request is invalid.");
    }
    String title = body.title() == null || body.title().isBlank() ? null : body.title().strip();
    return ResponseEntity.status(HttpStatus.CREATED)
        .body(
            create.create(
                caller, key, new CreatePartyService.Request(body.contentId(), body.capacity(), title)));
  }

  @GetMapping("/v1/invites/{token}")
  InviteService.Preview preview(@PathVariable String token, HttpServletRequest request) {
    return invites.preview(token, clientIp.of(request));
  }

  /** {@code deviceId} must not contain the ':' and '|' separators used in Redis values. */
  record JoinBody(
      @NotBlank String inviteToken,
      @NotBlank @Pattern(regexp = "[A-Za-z0-9_-]{1,64}") String deviceId,
      @Size(max = 40) @Pattern(regexp = "[^|]*") String deviceLabel,
      boolean forceHandoff) {}

  @PostMapping("/v1/parties/{id}/join")
  JoinService.Response join(
      AuthUser caller, @PathVariable long id, @Valid @RequestBody JoinBody body) {
    return join.join(
        caller,
        id,
        new JoinService.Request(
            body.inviteToken(), body.deviceId(), body.deviceLabel(), body.forceHandoff()));
  }

  record ReconnectBody(
      @NotBlank @Pattern(regexp = "[A-Za-z0-9_-]{1,64}") String deviceId,
      @Size(max = 40) @Pattern(regexp = "[^|]*") String deviceLabel,
      boolean forceHandoff) {}

  /** §5.3: no invite; the caller must already hold a seat. */
  @PostMapping("/v1/parties/{id}/reconnect")
  JoinService.Response reconnect(
      AuthUser caller, @PathVariable long id, @Valid @RequestBody ReconnectBody body) {
    return join.reconnect(
        caller,
        id,
        new JoinService.ReconnectRequest(body.deviceId(), body.deviceLabel(), body.forceHandoff()));
  }

  @PostMapping("/v1/parties/{id}/invite/rotate")
  InviteService.Rotated rotate(AuthUser caller, @PathVariable long id) {
    return invites.rotate(caller, id);
  }

  record FeedbackBody(@NotNull @Min(1) @Max(5) Integer rating, String comment) {}

  @PostMapping("/v1/parties/{id}/feedback")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  void feedback(AuthUser caller, @PathVariable long id, @Valid @RequestBody FeedbackBody body) {
    String comment = body.comment();
    if (comment != null && comment.codePointCount(0, comment.length()) > 1000) {
      throw new ApiException(ErrorCode.VALIDATION_FAILED, "Comments can be up to 1000 characters.");
    }
    feedback.submit(caller, id, body.rating(), comment);
  }

  @DeleteMapping("/v1/parties/{id}/participants/me")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  void leave(AuthUser caller, @PathVariable long id) {
    leave.leave(caller, id);
  }

  @GetMapping("/v1/me/parties")
  MyPartiesService.MyParties myParties(AuthUser caller) {
    return myParties.list(caller.userId());
  }
}
