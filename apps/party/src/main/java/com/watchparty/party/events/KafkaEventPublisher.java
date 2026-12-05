package com.watchparty.party.events;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Clock;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.serialization.StringSerializer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Kafka producer kept off the request thread. {@code KafkaProducer.send} can block for up to
 * {@code max.block.ms} while metadata is unavailable, so sends run on one background thread fed
 * by a bounded queue; when the queue is full the event is dropped and counted. Events are keyed
 * by party id so one party's events stay ordered.
 */
public class KafkaEventPublisher implements EventPublisher, AutoCloseable {
  private static final Logger log = LoggerFactory.getLogger(KafkaEventPublisher.class);
  static final int QUEUE_CAPACITY = 10_000;

  private final Producer<String, String> producer;
  private final ObjectMapper json;
  private final Clock clock;
  private final ThreadPoolExecutor sender;
  private final AtomicLong dropped = new AtomicLong();

  public KafkaEventPublisher(String brokers, ObjectMapper json, Clock clock) {
    this(new KafkaProducer<>(config(brokers)), json, clock);
  }

  KafkaEventPublisher(Producer<String, String> producer, ObjectMapper json, Clock clock) {
    this.producer = producer;
    this.json = json;
    this.clock = clock;
    this.sender =
        new ThreadPoolExecutor(
            1,
            1,
            0,
            TimeUnit.MILLISECONDS,
            new ArrayBlockingQueue<>(QUEUE_CAPACITY),
            r -> {
              Thread t = new Thread(r, "kafka-events");
              t.setDaemon(true);
              return t;
            },
            new ThreadPoolExecutor.AbortPolicy());
  }

  static Properties config(String brokers) {
    Properties p = new Properties();
    p.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, brokers);
    p.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class.getName());
    p.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class.getName());
    p.put(ProducerConfig.ACKS_CONFIG, "1");
    p.put(ProducerConfig.LINGER_MS_CONFIG, 5);
    p.put(ProducerConfig.MAX_BLOCK_MS_CONFIG, 1_000);
    p.put(ProducerConfig.REQUEST_TIMEOUT_MS_CONFIG, 3_000);
    p.put(ProducerConfig.DELIVERY_TIMEOUT_MS_CONFIG, 10_000);
    return p;
  }

  @Override
  public void publish(Event event) {
    try {
      String key = event.partyId() == null ? null : event.partyId().toString();
      String value = json.writeValueAsString(envelope(event));
      sender.execute(() -> send(new ProducerRecord<>(event.topic(), key, value)));
    } catch (RejectedExecutionException e) {
      if (dropped.incrementAndGet() % 1_000 == 1) {
        log.warn("event queue full; dropped {} events so far", dropped.get());
      }
    } catch (JsonProcessingException | RuntimeException e) {
      log.warn("event {} not published: {}", event.type(), e.toString());
    }
  }

  private void send(ProducerRecord<String, String> record) {
    try {
      producer.send(
          record,
          (meta, err) -> {
            if (err != null) {
              log.debug("event to {} not delivered: {}", record.topic(), err.toString());
            }
          });
    } catch (RuntimeException e) {
      log.debug("event to {} not sent: {}", record.topic(), e.toString());
    }
  }

  /** 004-analytics.md §2. Party ids are strings: Snowflakes exceed JSON's safe integer range. */
  Map<String, Object> envelope(Event event) {
    Map<String, Object> e = new LinkedHashMap<>();
    e.put("event_id", UUID.randomUUID().toString());
    e.put("type", event.type());
    e.put("ts", clock.millis());
    e.put("party_id", event.partyId() == null ? null : event.partyId().toString());
    e.put("user_id", event.userId());
    e.put("props", event.props());
    return e;
  }

  long dropped() {
    return dropped.get();
  }

  @Override
  public void close() {
    sender.shutdown();
    try {
      sender.awaitTermination(2, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    producer.close(java.time.Duration.ofSeconds(2));
  }
}
