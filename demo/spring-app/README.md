# Payments service

A small Spring Boot service that creates and looks up card payments.

## API

`POST /api/payments` creates a payment:

```json
{ "amount": 49.99, "currency": "EUR", "merchantId": "merchant-42", "merchantReference": "order-1001" }
```

- `amount` must be positive with at most two decimals; `currency` is a three-letter code (stored upper-case).
- `merchantReference` is optional and unique per merchant.
- Responds `201 Created` with a `Location` header and the stored payment, including its `id` and `status`.
- Invalid input responds `400 Bad Request`.

`GET /api/payments/{id}` returns a payment, or `404 Not Found`.

## Payment lifecycle

| Status       | Meaning                                                   |
|--------------|-----------------------------------------------------------|
| `PENDING`    | Waiting for manual review before funds are reserved.      |
| `AUTHORIZED` | Funds reserved with the card issuer, waiting for capture. |
| `COMPLETED`  | Funds captured.                                           |
| `FAILED`     | Declined or cancelled.                                    |

Payments up to 1,000.00 are authorized immediately at creation. Larger payments start as `PENDING`.

## Running

Requires Java 21.

```bash
./mvnw spring-boot:run   # starts on http://localhost:8080 with an in-memory H2 database
./mvnw test              # runs the integration tests
```

The database schema is managed by Flyway (`src/main/resources/db/migration`); Hibernate validates the
entity mapping against it at startup (`ddl-auto: validate`).
