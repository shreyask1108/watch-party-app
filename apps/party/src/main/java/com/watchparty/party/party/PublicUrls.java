package com.watchparty.party.party;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** Client-facing URLs: invite links and the realtime WebSocket endpoint. */
@Component
public class PublicUrls {
  private final String webBase;
  private final String wsUrl;

  public PublicUrls(
      @Value("${party.public-web-url}") String webBase, @Value("${party.ws-url}") String wsUrl) {
    this.webBase = webBase.endsWith("/") ? webBase.substring(0, webBase.length() - 1) : webBase;
    this.wsUrl = wsUrl;
  }

  public String invite(String token) {
    return webBase + "/wp/" + token;
  }

  public String ws() {
    return wsUrl;
  }
}
