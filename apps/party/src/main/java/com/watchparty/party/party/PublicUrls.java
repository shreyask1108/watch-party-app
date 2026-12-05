package com.watchparty.party.party;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** Client-facing URLs: invite links, title pages, and the realtime WebSocket endpoint. */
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

  /** The regular player's page for a title, where holdout users are sent (§5 step 4a). */
  public String content(String contentId) {
    return webBase + "/content/" + contentId;
  }

  public String ws() {
    return wsUrl;
  }
}
