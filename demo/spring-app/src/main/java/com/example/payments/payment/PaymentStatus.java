package com.example.payments.payment;

public enum PaymentStatus {
    /** Created and waiting for manual review before funds are reserved. */
    PENDING,
    /** Funds reserved with the card issuer; waiting for capture. */
    AUTHORIZED,
    /** Funds captured. */
    COMPLETED,
    /** Declined or cancelled. */
    FAILED
}
