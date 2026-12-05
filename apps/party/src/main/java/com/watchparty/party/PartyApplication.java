package com.watchparty.party;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

/** Party service: REST API, Postgres owner (specs/technical/003-party-service.md). */
@SpringBootApplication
public class PartyApplication {
  public static void main(String[] args) {
    SpringApplication.run(PartyApplication.class, args);
  }
}
