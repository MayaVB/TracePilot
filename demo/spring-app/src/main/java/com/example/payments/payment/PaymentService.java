package com.example.payments.payment;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.Locale;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PaymentService {

    /** Payments up to this amount are authorized immediately; larger payments wait for manual review. */
    static final BigDecimal AUTO_AUTHORIZATION_LIMIT = new BigDecimal("1000.00");

    private final PaymentRepository payments;

    public PaymentService(PaymentRepository payments) {
        this.payments = payments;
    }

    @Transactional
    public Payment createPayment(CreatePaymentRequest request) {
        Payment payment = new Payment(
                request.amount(),
                request.currency().toUpperCase(Locale.ROOT),
                request.merchantId(),
                request.merchantReference(),
                Instant.now());
        payment.setStatus(initialStatus(request.amount()));
        return payments.save(payment);
    }

    @Transactional(readOnly = true)
    public Payment getPayment(long id) {
        return payments.findById(id).orElseThrow(() -> new PaymentNotFoundException(id));
    }

    private PaymentStatus initialStatus(BigDecimal amount) {
        return amount.compareTo(AUTO_AUTHORIZATION_LIMIT) <= 0 ? PaymentStatus.AUTHORIZED : PaymentStatus.PENDING;
    }
}
