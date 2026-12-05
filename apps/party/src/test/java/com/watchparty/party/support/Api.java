package com.watchparty.party.support;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.Map;
import java.util.UUID;

/** Minimal real-HTTP client for black-box tests against the running service. */
public final class Api {
  private static final ObjectMapper JSON = new ObjectMapper();
  private final HttpClient http = HttpClient.newHttpClient();
  private final String base;

  public Api(int port) {
    this.base = "http://localhost:" + port;
  }

  public record Res(int status, JsonNode body) {
    public String code() {
      return body.path("code").asText(null);
    }

    @Override
    public String toString() {
      return status + " " + body;
    }
  }

  public Res get(String path, String token) {
    return send("GET", path, token, null, Map.of());
  }

  public Res post(String path, String token, Object body) {
    return send("POST", path, token, body, Map.of());
  }

  public Res post(String path, String token, Object body, Map<String, String> headers) {
    return send("POST", path, token, body, headers);
  }

  public Res delete(String path, String token) {
    return send("DELETE", path, token, null, Map.of());
  }

  public Res send(
      String method, String path, String token, Object body, Map<String, String> headers) {
    try {
      HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + path));
      if (token != null) {
        b.header("Authorization", "Bearer " + token);
      }
      headers.forEach(b::header);
      if (body != null) {
        b.header("Content-Type", "application/json");
        b.method(method, HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)));
      } else {
        b.method(method, HttpRequest.BodyPublishers.noBody());
      }
      HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
      JsonNode json =
          r.body().isEmpty() ? JSON.createObjectNode() : JSON.readTree(r.body());
      return new Res(r.statusCode(), json);
    } catch (IOException e) {
      throw new IllegalStateException(e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }

  // --- flows ---

  public String login(String email) {
    Res r = post("/v1/auth/login", null, Map.of("email", email));
    if (r.status() != 200) {
      throw new AssertionError("login " + email + ": " + r);
    }
    return r.body().get("token").asText();
  }

  /** A fresh non-subscriber USER account (region IN, age 18). */
  public String registerNew() {
    Res r =
        post("/v1/auth/register", null, Map.of("email", "u" + UUID.randomUUID() + "@example.test"));
    if (r.status() != 201) {
      throw new AssertionError("register: " + r);
    }
    return r.body().get("token").asText();
  }

  public record Party(long id, String inviteToken, JsonNode response) {}

  public Res createRaw(String token, Map<String, Object> body, String key) {
    return post("/v1/parties", token, body, Map.of("Idempotency-Key", key));
  }

  public Party create(String token, int capacity, String contentId) {
    Map<String, Object> body = new java.util.HashMap<>();
    body.put("capacity", capacity);
    body.put("contentId", contentId);
    body.put("title", "Friday night");
    Res r = createRaw(token, body, UUID.randomUUID().toString());
    if (r.status() != 201) {
      throw new AssertionError("create: " + r);
    }
    String url = r.body().get("inviteUrl").asText();
    return new Party(
        Long.parseLong(r.body().get("partyId").asText()),
        url.substring(url.lastIndexOf('/') + 1),
        r.body());
  }

  public Res join(String token, Party p, String deviceId) {
    return join(token, p.id(), p.inviteToken(), deviceId, null, false);
  }

  public Res join(
      String token, long partyId, String invite, String deviceId, String label, boolean force) {
    Map<String, Object> body = new java.util.HashMap<>();
    body.put("inviteToken", invite);
    body.put("deviceId", deviceId);
    body.put("deviceLabel", label);
    body.put("forceHandoff", force);
    return post("/v1/parties/" + partyId + "/join", token, body);
  }
}
