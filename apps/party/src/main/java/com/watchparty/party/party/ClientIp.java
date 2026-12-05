package com.watchparty.party.party;

import jakarta.servlet.http.HttpServletRequest;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.Arrays;
import java.util.List;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * The client's IP for rate limiting (003 §4). {@code X-Forwarded-For} is honoured only when the
 * request's peer is a configured trusted proxy (e.g. the nginx container); anyone else's header is
 * ignored, so a client can't spoof it to dodge the limit.
 */
@Component
public class ClientIp {
  private final List<String> trustedProxies;

  public ClientIp(@Value("${party.trusted-proxies:}") String trustedProxies) {
    this.trustedProxies =
        Arrays.stream(trustedProxies.split(",")).map(String::strip).filter(s -> !s.isEmpty()).toList();
  }

  public String of(HttpServletRequest request) {
    String peer = request.getRemoteAddr();
    String forwarded = request.getHeader("X-Forwarded-For");
    if (forwarded == null || forwarded.isBlank() || !trusted(peer)) {
      return peer;
    }
    // Rightmost entry: the address the trusted proxy itself saw.
    String[] hops = forwarded.split(",");
    String last = hops[hops.length - 1].strip();
    return last.isEmpty() ? peer : last;
  }

  /**
   * Entries may be IPs or hostnames (compose service names); hostnames resolve per check, so a
   * restarted proxy with a new address stays trusted. The JVM caches lookups.
   */
  private boolean trusted(String peer) {
    for (String proxy : trustedProxies) {
      try {
        for (InetAddress addr : InetAddress.getAllByName(proxy)) {
          if (addr.getHostAddress().equals(peer)) {
            return true;
          }
        }
      } catch (UnknownHostException e) {
        // An unresolvable entry trusts nothing.
      }
    }
    return false;
  }
}
