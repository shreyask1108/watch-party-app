package com.watchparty.party.ports;

import java.util.List;
import java.util.Optional;

/** Catalog service boundary (000-architecture.md §9). */
public interface CatalogPort {
  Optional<Title> get(String contentId);

  /** All titles, in a stable order. */
  List<Title> list();
}
