package com.watchparty.party.party;

import com.watchparty.party.api.ApiException;
import com.watchparty.party.api.ErrorCode;
import com.watchparty.party.auth.AuthUser;
import com.watchparty.party.auth.Role;
import com.watchparty.party.ports.CatalogPort;
import com.watchparty.party.ports.EntitlementPort;
import com.watchparty.party.ports.Identity;
import com.watchparty.party.ports.IdentityPort;
import com.watchparty.party.ports.Title;
import java.util.List;
import java.util.Optional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** {@code GET /v1/me} and {@code GET /v1/catalog} (§2). */
@RestController
class AccountController {
  static final int CATALOG_PAGE = 20;

  private final IdentityPort identity;
  private final EntitlementPort entitlement;
  private final CatalogPort catalog;

  AccountController(IdentityPort identity, EntitlementPort entitlement, CatalogPort catalog) {
    this.identity = identity;
    this.entitlement = entitlement;
    this.catalog = catalog;
  }

  record Me(String userId, String displayName, boolean isSubscriber, Role role) {}

  @GetMapping("/v1/me")
  Me me(AuthUser caller) {
    Identity me = identity.find(caller.userId()).orElseThrow(PartyErrors::unauthorized);
    return new Me(me.userId(), me.displayName(), entitlement.isSubscriber(me.userId()), me.role());
  }

  record CatalogItem(String id, String title, long durationMs, String posterUrl) {}

  record CatalogPage(List<CatalogItem> items, String nextCursor) {}

  /**
   * Titles the caller could pick in the lobby: VOD, party-enabled, and viewable in their region
   * and at their age. The cursor is opaque to clients.
   */
  @GetMapping("/v1/catalog")
  CatalogPage catalog(AuthUser caller, @RequestParam Optional<String> cursor) {
    Identity me = identity.find(caller.userId()).orElseThrow(PartyErrors::unauthorized);
    List<Title> eligible =
        catalog.list().stream()
            .filter(t -> PartyRules.selectable(Optional.of(t), me).isEmpty())
            .toList();
    int from = cursor.map(AccountController::offset).orElse(0);
    int to = Math.min(from + CATALOG_PAGE, eligible.size());
    List<CatalogItem> items =
        eligible.subList(Math.min(from, to), to).stream()
            .map(t -> new CatalogItem(t.id(), t.title(), t.durationMs(), t.posterUrl()))
            .toList();
    return new CatalogPage(items, to < eligible.size() ? Integer.toString(to) : null);
  }

  private static int offset(String cursor) {
    try {
      int n = Integer.parseInt(cursor);
      if (n < 0) {
        throw new NumberFormatException();
      }
      return n;
    } catch (NumberFormatException e) {
      throw new ApiException(ErrorCode.VALIDATION_FAILED, "The request is invalid.");
    }
  }
}
