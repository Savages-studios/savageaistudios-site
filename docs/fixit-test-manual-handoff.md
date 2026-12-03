# Fixit manual handoff in a private test environment

This operator command is for a single local POSIX staging host and a dedicated Stripe test-mode ledger. It reads purchases recorded by the signed webhook under the configured $9 USD Fixit manual offer. The record must bind the same test account, link, price and payment intent that the webhook verified. Older rows without that binding need a newly verified test checkout. Keep the ledger and goods directories outside any served tree, owned by the operator and mode `0700`. Keep the PDF mode `0600`.

For Stripe-connected staging, use a dedicated receiver with a single manual Fixit offer from the canonical account `acct_1UDhFvCA21F1OObS` in test mode. The receiver retains signed unmatched test refunds so it can stop a later handoff. Give the staging webhook and operator the same trusted offer catalog through `SAVAGE_STRIPE_PRODUCTS_JSON`. Set `SAVAGE_PURCHASE_LEDGER_DIR` and `SAVAGE_FULFILLMENT_GOODS_DIR` to the two private absolute directories. Put the manifest-pinned `glitch-bridge-book.pdf` in the goods directory. The command uses local storage only.

```sh
node scripts/manual-fixit-handoff.mjs inspect
node scripts/manual-fixit-handoff.mjs package <order-reference-from-inspect>
```

`inspect` reads the ledger and returns opaque order references and their states. `package` verifies the PDF's exact size, SHA-256 and PDF header and publishes it with `receipt.json` under `<ledger>/manual-fixit-test-inbox/<order-reference>/`. The directory and files become visible together. Repeating the command returns the same checked receipt with `duplicate: true`. A recorded refund for the order blocks packaging, including a signed refund that arrived before its checkout. A refund after a local package preserves that past receipt and blocks another package. The filesystem receipt records a local package. A staged inbox readback and actual buyer delivery are separate evidence.

If an existing package cannot be verified, `inspect` marks that order `package_recovery_required` and still lists the other orders. `package` refuses to replace the affected package. Preserve it and reconcile the order's delivery and refund evidence before recovering it from a verified backup.

## Recovering a test lock after a process exits

The staging webhook and operator share a per-payment-intent lock while recording refunds or publishing an inbox package. A contested handoff reports busy. A contested refund returns 503 so the staging webhook sender can retry. The lock has no timed expiry because elapsed time does not establish that its writer has stopped.

1. Stop the staging webhook and operator processes using that ledger. Confirm their exit and exclusive custody of the ledger. Recovery is scoped to that quiesced single host.
2. Use the private fixture or verified staging record to identify the exact payment intent. Its lock is the empty directory named `<SHA-256-of-payment-intent>.fixit-test-lock` under the ledger. Confirm that exact directory and inspect any already-published package and receipt. Preserve the ledger, refund records, and published packages.
3. Remove only the known empty lock directory with `rmdir`. If it contains anything or the owner cannot establish which writer exited, leave it in place and investigate the private state. Interrupted temporary inbox directories have a `.writing-` prefix and never count as a published package.
4. Restart the staging webhook and replay any waiting signed refund before attempting the handoff. Run `inspect` again. Only an eligible pending test order may be packaged. A prior complete package must return the same receipt.

The local handoff reads refund evidence received by this staging ledger. It cannot observe a provider refund that has yet to reach the ledger. The single-host test evidence does not qualify the workflow for production delivery.
