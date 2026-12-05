package com.watchparty.party.api;

import java.util.Map;
import org.springframework.http.HttpStatus;

/** A failure with a stable {@link ErrorCode}, rendered as the §11 error envelope. */
public class ApiException extends RuntimeException {
  private static final long serialVersionUID = 1L;

  private final ErrorCode code;
  private final HttpStatus status;
  private final transient Map<String, Object> extra;

  public ApiException(ErrorCode code, String message) {
    this(code, code.status(), message, Map.of());
  }

  public ApiException(ErrorCode code, HttpStatus status, String message) {
    this(code, status, message, Map.of());
  }

  public ApiException(ErrorCode code, String message, Map<String, Object> extra) {
    this(code, code.status(), message, extra);
  }

  private ApiException(
      ErrorCode code, HttpStatus status, String message, Map<String, Object> extra) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }

  public ErrorCode code() {
    return code;
  }

  public HttpStatus status() {
    return status;
  }

  /** Extra body fields alongside {@code code} and {@code message}, e.g. {@code deviceLabel}. */
  public Map<String, Object> extra() {
    return extra;
  }
}
