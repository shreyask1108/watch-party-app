package com.watchparty.party.auth;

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

/** Mock auth (003-party-service.md §1): email only, standing in for the identity service. */
@RestController
class AuthController {
  private final IdentityPort identity;

  AuthController(IdentityPort identity) {
    this.identity = identity;
  }

  record EmailRequest(@NotBlank @Email @Size(max = 254) String email) {}

  @PostMapping("/v1/auth/register")
  @ResponseStatus(HttpStatus.CREATED)
  IdentityPort.Session register(@Valid @RequestBody EmailRequest body) {
    return identity.register(body.email());
  }

  @PostMapping("/v1/auth/login")
  IdentityPort.Session login(@Valid @RequestBody EmailRequest body) {
    return identity.login(body.email());
  }
}
