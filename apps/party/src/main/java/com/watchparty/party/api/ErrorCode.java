package com.watchparty.party.api;

import org.springframework.http.HttpStatus;

/**
 * Stable error codes (specs/technical/003-party-service.md §11). Clients switch on the code, never
 * on the HTTP status or message. Codes whose status differs by endpoint take it at the throw site.
 */
public enum ErrorCode {
  VALIDATION_FAILED(HttpStatus.BAD_REQUEST),
  IDEMPOTENCY_KEY_REQUIRED(HttpStatus.BAD_REQUEST),
  UNAUTHORIZED(HttpStatus.UNAUTHORIZED),
  ADMIN_ACCOUNT(HttpStatus.FORBIDDEN),
  SUBSCRIPTION_REQUIRED(HttpStatus.FORBIDDEN),
  INVALID_INVITE(HttpStatus.FORBIDDEN),
  KICKED(HttpStatus.FORBIDDEN),
  NOT_HOST(HttpStatus.FORBIDDEN),
  HOLDOUT(HttpStatus.FORBIDDEN),
  NOT_PARTICIPANT(HttpStatus.FORBIDDEN),
  REGION_RESTRICTED(HttpStatus.UNPROCESSABLE_ENTITY),
  AGE_RESTRICTED(HttpStatus.UNPROCESSABLE_ENTITY),
  NOT_FOUND(HttpStatus.NOT_FOUND),
  ACCOUNT_NOT_FOUND(HttpStatus.NOT_FOUND),
  ACCOUNT_EXISTS(HttpStatus.CONFLICT),
  IDEMPOTENCY_IN_PROGRESS(HttpStatus.CONFLICT),
  PARTY_FULL(HttpStatus.CONFLICT),
  DEVICE_CONFLICT(HttpStatus.CONFLICT),
  HOST_CANNOT_LEAVE(HttpStatus.CONFLICT),
  FEEDBACK_CLOSED(HttpStatus.CONFLICT),
  PARTY_ENDED(HttpStatus.GONE),
  IDEMPOTENCY_KEY_REUSED(HttpStatus.UNPROCESSABLE_ENTITY),
  INVALID_CAPACITY(HttpStatus.UNPROCESSABLE_ENTITY),
  CONTENT_NOT_FOUND(HttpStatus.UNPROCESSABLE_ENTITY),
  CONTENT_NOT_VOD(HttpStatus.UNPROCESSABLE_ENTITY),
  CONTENT_NOT_PARTY_ENABLED(HttpStatus.UNPROCESSABLE_ENTITY),
  HOST_LIMIT(HttpStatus.TOO_MANY_REQUESTS),
  RATE_LIMITED(HttpStatus.TOO_MANY_REQUESTS),
  UNAVAILABLE(HttpStatus.SERVICE_UNAVAILABLE),
  INTERNAL(HttpStatus.INTERNAL_SERVER_ERROR);

  private final HttpStatus status;

  ErrorCode(HttpStatus status) {
    this.status = status;
  }

  public HttpStatus status() {
    return status;
  }
}
