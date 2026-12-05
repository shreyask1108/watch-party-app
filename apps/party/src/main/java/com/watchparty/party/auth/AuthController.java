package com.watchparty.party.auth;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.ports.IdentityPort;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Mock auth (003-party-service.md §1): email, no password, standing in for the identity service. */
@RestController
class AuthController {
  private final IdentityPort identity;

  AuthController(IdentityPort identity) {
    this.identity = identity;
  }

  record EmailRequest(@NotBlank @Email @Size(max = 254) String email) {}

  record RegisterRequest(@NotBlank @Email @Size(max = 254) String email, String displayName) {}

  static final int MAX_DISPLAY_NAME = 40;

  /** {@code displayName} is optional; without it the name is derived from the email. */
  @PostMapping("/v1/auth/register")
  @ResponseStatus(HttpStatus.CREATED)
  IdentityPort.Session register(@Valid @RequestBody RegisterRequest body) {
    String name = body.displayName() == null ? null : body.displayName().strip();
    if (name != null && (name.isEmpty() || name.codePointCount(0, name.length()) > MAX_DISPLAY_NAME)) {
      throw new ApiException(
          ErrorCode.VALIDATION_FAILED, "Names can be 1 to " + MAX_DISPLAY_NAME + " characters.");
    }
    return identity.register(body.email(), name);
  }

  @PostMapping("/v1/auth/login")
  IdentityPort.Session login(@Valid @RequestBody EmailRequest body) {
    return identity.login(body.email());
  }
}
