"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    createHmac,
    createHash
} = require("node:crypto");

const s = require("../utils/paymentSignature");
const { PaymentError } =
    require("../utils/paymentValidation");

function rejects(operation, code, status) {
    assert.throws(operation, error => {
        assert.ok(error instanceof PaymentError);
        assert.equal(error.code, code);

        if (status !== undefined) {
            assert.equal(error.status, status);
        }

        return true;
    });
}

function cases(label, values, operation) {
    values.forEach((value, index) => {
        test(`${label} [${index + 1}]`, () => {
            operation(value);
        });
    });
}

const apiSecret = "synthetic_api_secret_for_tests";
const webhookSecret = "synthetic_webhook_secret_for_tests";

const orderId = "order_Test123";
const paymentId = "pay_Test123";

const signature = createHmac("sha256", apiSecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

const checkout = {
    storedOrderId: orderId,
    receivedOrderId: orderId,
    paymentId,
    signature,
    apiSecret
};

const rawBody = Buffer.from(
    '{"event":"payment.captured","test":true}'
);

const webhookSignature =
    createHmac("sha256", webhookSecret)
        .update(rawBody)
        .digest("hex");

const webhook = {
    rawBody,
    signature: webhookSignature,
    webhookSecret
};

// ================================================
// 1. SECRET VALIDATION
// ================================================

cases("Valid secret", [
    apiSecret,
    webhookSecret,
    "a".repeat(s.MAX_SECRET_BYTES)
], value => {
    assert.equal(s.validateSecret(value), value);
});

cases("Invalid secret", [
    undefined, null, true, false,
    123, {}, [], Buffer.from("secret"),
    "", " ", " secret", "secret ",
    "secret\n", "secret\r",
    "sec\u0000ret",
    "sec\tret",
    "sec\u007fret",
    "a".repeat(s.MAX_SECRET_BYTES + 1),
    "é".repeat(s.MAX_SECRET_BYTES)
], value => {
    rejects(
        () => s.validateSecret(value),
        "INVALID_SIGNATURE_SECRET",
        500
    );
});

// ================================================
// 2. TIMING-SAFE COMPARISON
// ================================================

test("Equal signatures match", () => {
    assert.equal(
        s.signaturesMatch(signature, signature),
        true
    );
});

test("Uppercase hexadecimal matches", () => {
    assert.equal(
        s.signaturesMatch(
            signature,
            signature.toUpperCase()
        ),
        true
    );
});

cases("Malformed signature comparison", [
    undefined, null, 123, {},
    [], "", "invalid",
    "a".repeat(63),
    "a".repeat(65),
    "g".repeat(64)
], value => {
    assert.equal(
        s.signaturesMatch(signature, value),
        false
    );

    assert.equal(
        s.signaturesMatch(value, signature),
        false
    );
});

// Modify every individual hexadecimal position.

for (let i = 0; i < 64; i++) {
    test(`Reject signature modification ${i}`, () => {
        const replacement =
            signature[i] === "a" ? "b" : "a";

        const modified =
            signature.slice(0, i) +
            replacement +
            signature.slice(i + 1);

        assert.equal(
            s.signaturesMatch(signature, modified),
            false
        );
    });
}

// ================================================
// 3. CHECKOUT SIGNATURE VERIFICATION
// ================================================

test("Checkout signature matches independent HMAC", () => {
    assert.equal(
        s.generateCheckoutSignature(
            orderId,
            paymentId,
            apiSecret
        ),
        signature
    );
});

test("Valid checkout signature", () => {
    assert.equal(
        s.verifyCheckoutSignature(checkout),
        true
    );
});

test("Valid checkout assertion", () => {
    assert.equal(
        s.assertCheckoutSignature(checkout),
        true
    );
});

cases("Checkout tampering rejected", [
    {
        ...checkout,
        receivedOrderId: "order_Other123"
    },
    {
        ...checkout,
        storedOrderId: "order_Other123",
        receivedOrderId: "order_Other123"
    },
    {
        ...checkout,
        paymentId: "pay_Other123"
    },
    {
        ...checkout,
        apiSecret: "incorrect_secret"
    },
    {
        ...checkout,
        signature: "invalid"
    },
    {
        ...checkout,
        signature: "0".repeat(64)
    },
    {
        ...checkout,
        receivedOrderId: null
    },
    {
        ...checkout,
        paymentId: null
    },
    {
        ...checkout,
        signature: undefined
    }
], value => {
    assert.equal(
        s.verifyCheckoutSignature(value),
        false
    );

    rejects(
        () => s.assertCheckoutSignature(value),
        "INVALID_CHECKOUT_SIGNATURE",
        400
    );
});

test("Invalid stored order is internal error", () => {
    rejects(
        () => s.verifyCheckoutSignature({
            ...checkout,
            storedOrderId: "invalid"
        }),
        "INVALID_STORED_PROVIDER_ORDER",
        500
    );
});

test("Invalid payment ID cannot be signed", () => {
    rejects(
        () => s.generateCheckoutSignature(
            orderId,
            "invalid",
            apiSecret
        ),
        "INVALID_PROVIDER_PAYMENT_ID",
        400
    );
});

test("Missing checkout secret rejected", () => {
    rejects(
        () => s.verifyCheckoutSignature({
            ...checkout,
            apiSecret: undefined
        }),
        "INVALID_SIGNATURE_SECRET",
        500
    );
});

// ================================================
// 4. RAW WEBHOOK BODY
// ================================================

test("Raw buffer accepted", () => {
    assert.equal(
        s.validateRawWebhookBody(rawBody),
        rawBody
    );
});

cases("Non-buffer webhook body rejected", [
    undefined, null, true, 123,
    {}, [], rawBody.toString(),
    JSON.parse(rawBody.toString()),
    new Uint8Array([1, 2, 3])
], value => {
    rejects(
        () => s.validateRawWebhookBody(value),
        "INVALID_RAW_WEBHOOK_BODY",
        400
    );
});

test("Empty webhook body rejected", () => {
    rejects(
        () => s.validateRawWebhookBody(
            Buffer.alloc(0)
        ),
        "EMPTY_WEBHOOK_BODY",
        400
    );
});

test("Maximum webhook body accepted", () => {
    const body = Buffer.alloc(
        s.MAX_WEBHOOK_BODY_BYTES
    );

    assert.equal(
        s.validateRawWebhookBody(body),
        body
    );
});

test("Oversized webhook body rejected", () => {
    rejects(
        () => s.validateRawWebhookBody(
            Buffer.alloc(
                s.MAX_WEBHOOK_BODY_BYTES + 1
            )
        ),
        "WEBHOOK_BODY_TOO_LARGE",
        413
    );
});

// ================================================
// 5. WEBHOOK HMAC VERIFICATION
// ================================================

test("Webhook HMAC matches independent calculation", () => {
    assert.equal(
        s.generateWebhookSignature(
            rawBody,
            webhookSecret
        ),
        webhookSignature
    );
});

test("Valid webhook signature", () => {
    assert.equal(
        s.verifyWebhookSignature(webhook),
        true
    );
});

test("Valid webhook assertion", () => {
    assert.equal(
        s.assertWebhookSignature(webhook),
        true
    );
});

cases("Webhook tampering rejected", [
    {
        ...webhook,
        rawBody: Buffer.from(
            '{"event":"payment.failed"}'
        )
    },
    {
        ...webhook,
        rawBody: Buffer.concat([
            rawBody,
            Buffer.from(" ")
        ])
    },
    {
        ...webhook,
        rawBody: Buffer.from(
            JSON.stringify(
                JSON.parse(rawBody.toString()),
                null,
                2
            )
        )
    },
    {
        ...webhook,
        webhookSecret: apiSecret
    },
    {
        ...webhook,
        signature: "invalid"
    },
    {
        ...webhook,
        signature: "0".repeat(64)
    }
], value => {
    assert.equal(
        s.verifyWebhookSignature(value),
        false
    );

    rejects(
        () => s.assertWebhookSignature(value),
        "INVALID_WEBHOOK_SIGNATURE",
        400
    );
});

test("Webhook uppercase signature accepted", () => {
    assert.equal(
        s.verifyWebhookSignature({
            ...webhook,
            signature: webhookSignature.toUpperCase()
        }),
        true
    );
});

test("Unicode webhook bytes preserved", () => {
    const body = Buffer.from(
        '{"message":"\\u20b9"}'
    );

    const expected =
        createHmac("sha256", webhookSecret)
            .update(body)
            .digest("hex");

    assert.equal(
        s.generateWebhookSignature(
            body,
            webhookSecret
        ),
        expected
    );
});

test("Actual UTF-8 webhook bytes preserved", () => {
    const body = Buffer.from(
        JSON.stringify({
            message: String.fromCodePoint(0x20b9)
        }),
        "utf8"
    );

    const expected =
        createHmac("sha256", webhookSecret)
            .update(body)
            .digest("hex");

    assert.equal(
        s.generateWebhookSignature(
            body,
            webhookSecret
        ),
        expected
    );
});

// ================================================
// 6. WEBHOOK PAYLOAD FINGERPRINT
// ================================================

test("Payload hash matches independent SHA256", () => {
    assert.equal(
        s.hashWebhookPayload(rawBody),
        createHash("sha256")
            .update(rawBody)
            .digest("hex")
    );
});

test("Identical payload has identical hash", () => {
    assert.equal(
        s.hashWebhookPayload(rawBody),
        s.hashWebhookPayload(Buffer.from(rawBody))
    );
});

test("Modified payload changes hash", () => {
    assert.notEqual(
        s.hashWebhookPayload(rawBody),
        s.hashWebhookPayload(
            Buffer.concat([
                rawBody,
                Buffer.from(" ")
            ])
        )
    );
});

// ================================================
// 7. WEBHOOK EVENT IDENTIFIERS
// ================================================

cases("Valid webhook event ID", [
    "a",
    "evt_Test123",
    "event-123",
    "a".repeat(255)
], value => {
    assert.equal(
        s.isValidWebhookEventId(value),
        true
    );

    assert.equal(
        s.validateWebhookEventId(value),
        value
    );
});

cases("Invalid webhook event ID", [
    undefined, null, 123, true,
    {}, [], "", " ",
    "evt 123", "evt.123",
    "evt/123", "evt\n",
    "evt\r", "evt\u0000",
    "evt\u2028", "evt\u2029",
    "a".repeat(256)
], value => {
    assert.equal(
        s.isValidWebhookEventId(value),
        false
    );

    rejects(
        () => s.validateWebhookEventId(value),
        "INVALID_WEBHOOK_EVENT_ID",
        400
    );
});

// ================================================
// 8. SECRET SEPARATION
// ================================================

test("Distinct secrets accepted", () => {
    assert.equal(
        s.validateSeparateSecrets(
            apiSecret,
            webhookSecret
        ),
        true
    );
});

test("Reused secret rejected", () => {
    rejects(
        () => s.validateSeparateSecrets(
            apiSecret,
            apiSecret
        ),
        "PAYMENT_SECRET_REUSE",
        500
    );
});

test("Missing webhook secret rejected", () => {
    rejects(
        () => s.validateSeparateSecrets(
            apiSecret,
            undefined
        ),
        "INVALID_SIGNATURE_SECRET",
        500
    );
});

// ================================================
// 9. STANDARD CRYPTOGRAPHIC TEST VECTOR
// ================================================

test("RFC 4231 HMAC-SHA256 test case 1", () => {
    const actual = createHmac(
        "sha256",
        Buffer.alloc(20, 0x0b)
    )
        .update("Hi There")
        .digest("hex");

    const expected =
        "b0344c61d8db38535ca8afceaf0bf12b" +
        "881dc200c9833da726e9376c2e32cff7";

    assert.equal(actual, expected);

    assert.equal(
        s.signaturesMatch(expected, actual),
        true
    );
});

test("RFC 4231 HMAC-SHA256 test case 2", () => {
    const body = Buffer.from(
        "what do ya want for nothing?"
    );

    const expected =
        "5bdcc146bf60754e6a042426089575c75" +
        "a003f089d2739839dec58b964ec3843";

    assert.equal(
        s.generateWebhookSignature(body, "Jefe"),
        expected
    );
});

// ================================================
// 10. MALFORMED FUNCTION ARGUMENTS
// ================================================

cases("Malformed checkout argument rejected", [
    undefined, null, {}, [], 123, ""
], value => {
    assert.throws(
        () => s.verifyCheckoutSignature(value)
    );
});

cases("Malformed webhook argument rejected", [
    undefined, null, {}, [], 123, ""
], value => {
    assert.throws(
        () => s.verifyWebhookSignature(value)
    );
});
