package com.example.payments.payment;

import java.math.BigDecimal;
import java.time.Instant;

public record PaymentResponse(
        Long id,
        BigDecimal amount,
        String currency,
        String merchantId,
        String merchantReference,
        PaymentStatus status,
        Instant createdAt) {

    static PaymentResponse from(Payment payment) {
        return new PaymentResponse(
                payment.getId(),
                payment.getAmount(),
                payment.getCurrency(),
                payment.getMerchantId(),
                payment.getMerchantReference(),
                payment.getStatus(),
                payment.getCreatedAt());
    }
}
