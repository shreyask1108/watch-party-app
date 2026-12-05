package com.watchparty.party.api;

import java.util.LinkedHashMap;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingRequestHeaderException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.HandlerMethodValidationException;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.servlet.resource.NoResourceFoundException;

/** Renders every failure as {@code { code, message }} (specs/technical/003-party-service.md §11). */
@RestControllerAdvice
public class ApiErrorHandler {
  private static final Logger log = LoggerFactory.getLogger(ApiErrorHandler.class);

  public static Map<String, Object> body(ErrorCode code, String message, Map<String, Object> extra) {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("code", code.name());
    body.put("message", message);
    body.putAll(extra);
    return body;
  }

  private static ResponseEntity<Map<String, Object>> respond(
      ErrorCode code, HttpStatus status, String message) {
    return ResponseEntity.status(status).body(body(code, message, Map.of()));
  }

  @ExceptionHandler(ApiException.class)
  ResponseEntity<Map<String, Object>> api(ApiException e) {
    return ResponseEntity.status(e.status()).body(body(e.code(), e.getMessage(), e.extra()));
  }

  @ExceptionHandler({
    MethodArgumentNotValidException.class,
    HandlerMethodValidationException.class,
    HttpMessageNotReadableException.class,
    MethodArgumentTypeMismatchException.class,
    MissingRequestHeaderException.class
  })
  ResponseEntity<Map<String, Object>> invalid(Exception e) {
    return respond(
        ErrorCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, "The request is invalid.");
  }

  @ExceptionHandler(NoResourceFoundException.class)
  ResponseEntity<Map<String, Object>> noRoute(NoResourceFoundException e) {
    return respond(ErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND, "Not found.");
  }

  @ExceptionHandler(HttpRequestMethodNotSupportedException.class)
  ResponseEntity<Map<String, Object>> method(HttpRequestMethodNotSupportedException e) {
    return respond(ErrorCode.NOT_FOUND, HttpStatus.METHOD_NOT_ALLOWED, "Not found.");
  }

  @ExceptionHandler({DataAccessResourceFailureException.class, QueryTimeoutException.class})
  ResponseEntity<Map<String, Object>> unavailable(Exception e) {
    log.warn("dependency unavailable: {}", e.toString());
    return respond(
        ErrorCode.UNAVAILABLE,
        HttpStatus.SERVICE_UNAVAILABLE,
        "Something went wrong on our side. Please try again.");
  }

  @ExceptionHandler(Exception.class)
  ResponseEntity<Map<String, Object>> internal(Exception e) {
    log.error("unhandled error", e);
    return respond(
        ErrorCode.INTERNAL, HttpStatus.INTERNAL_SERVER_ERROR, "Something went wrong. Please try again.");
  }
}
