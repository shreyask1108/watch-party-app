package com.watchparty.party.auth;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;

/** Validates the bearer JWT on every authenticated endpoint (003-party-service.md §1, §2). */
@Component
class AuthInterceptor implements HandlerInterceptor {
  static final String ATTRIBUTE = AuthUser.class.getName();

  private final JwtCodec jwt;

  AuthInterceptor(JwtCodec jwt) {
    this.jwt = jwt;
  }

  @Override
  public boolean preHandle(
      HttpServletRequest request, HttpServletResponse response, Object handler) {
    String header = request.getHeader("Authorization");
    if (header == null || !header.regionMatches(true, 0, "Bearer ", 0, 7)) {
      throw unauthorized();
    }
    AuthUser user = jwt.verify(header.substring(7).trim()).orElseThrow(AuthInterceptor::unauthorized);
    request.setAttribute(ATTRIBUTE, user);
    return true;
  }

  private static ApiException unauthorized() {
    return new ApiException(ErrorCode.UNAUTHORIZED, "Please sign in to continue.");
  }
}
