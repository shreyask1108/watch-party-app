package com.watchparty.party.support;

import com.watchparty.party.events.Event;
import com.watchparty.party.events.EventPublisher;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/** Captures published events in memory for assertions. */
public class RecordingEventPublisher implements EventPublisher {
  private final List<Event> events = new CopyOnWriteArrayList<>();

  @Override
  public void publish(Event event) {
    events.add(event);
  }

  public List<Event> ofType(String type) {
    return events.stream().filter(e -> e.type().equals(type)).toList();
  }

  public List<Event> all() {
    return List.copyOf(events);
  }

  public void clear() {
    events.clear();
  }
}
