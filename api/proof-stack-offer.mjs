/**
 * Proof Stack trusted offer record (R-003).
 *
 * This is the versioned, server-controlled binding for the one Proof Stack
 * offer the delivery service may fulfill. Every value here was confirmed by
 * fresh canonical Stripe reads on 2026-12-05 (price, product and payment
 * link GETs against acct_1UDhFvCA21F1OObS) and by the sealed packaging
 * record for the archive. Nothing a buyer, a browser or a webhook payload
 * reports can widen this record: reconciliation requires the provider's
 * own objects to match it exactly.
 */
import { createHash } from 'node:crypto';

const ID = {
  account: /^acct_[A-Za-z0-9_]+$/,
  paymentLink: /^plink_[A-Za-z0-9_]+$/,
  product: /^prod_[A-Za-z0-9_]+$/,
  price: /^price_[A-Za-z0-9_]+$/,
  sku: /^[A-Za-z0-9_.-]{3,180}$/,
  sha256: /^[a-f0-9]{64}$/
};

export const PROOF_STACK_OFFER = Object.freeze({
  accountId: 'acct_1UDhFvCA21F1OObS',
  livemode: true,
  paymentLinkId: 'plink_1UigH4CA21F1OObSnHU9s6CA',
  productId: 'prod_VkAc062vwUX9m1',
  priceId: 'price_1UigH2CA21F1OObScBEMXPL3',
  sku: 'proof-stack-1.0.0',
  productName: 'Proof Stack',
  merchant: 'Savage AI Studios, a sole proprietorship',
  amountTotal: 14900,
  currency: 'usd',
  cadence: 'one_time',
  archive: Object.freeze({
    version: '1.0.0',
    filename: 'proof-stack-1.0.0.zip',
    sha256: 'd63e80ce29d4010c83bbdd7962d737ef3952e809e822f56bb8349640fca77588',
    bytes: 22715830,
    fileCount: 263
  })
});

/**
 * The honest scope statement for the unsigned archive. Design §4 fixes
 * this wording across the offer, delivery, receipt and verifier surfaces.
 */
export const VERIFIED_UNSIGNED_WORDING =
  'VERIFIED_UNSIGNED means the integrity check passed. Compare the download ' +
  'with the published SHA-256. The archive is unsigned, and this result does ' +
  'not authenticate who published it.';

export function validateProofStackOffer(offer) {
  const bad = (why) => { throw new Error(`invalid Proof Stack offer record: ${why}`); };
  if (!offer || typeof offer !== 'object') bad('missing');
  if (!ID.account.test(offer.accountId ?? '')) bad('accountId');
  if (typeof offer.livemode !== 'boolean') bad('livemode');
  if (!ID.paymentLink.test(offer.paymentLinkId ?? '')) bad('paymentLinkId');
  if (!ID.product.test(offer.productId ?? '')) bad('productId');
  if (!ID.price.test(offer.priceId ?? '')) bad('priceId');
  if (!ID.sku.test(offer.sku ?? '')) bad('sku');
  if (!Number.isSafeInteger(offer.amountTotal) || offer.amountTotal <= 0) bad('amountTotal');
  if (!/^[a-z]{3}$/.test(offer.currency ?? '')) bad('currency');
  if (offer.cadence !== 'one_time') bad('cadence');
  const archive = offer.archive;
  if (!archive || typeof archive.version !== 'string' || archive.version.length === 0) bad('archive.version');
  if (typeof archive.filename !== 'string' || archive.filename.includes('/') || archive.filename.includes('\\'))
    bad('archive.filename');
  if (!ID.sha256.test(archive.sha256 ?? '')) bad('archive.sha256');
  if (!Number.isSafeInteger(archive.bytes) || archive.bytes <= 0) bad('archive.bytes');
  if (!Number.isSafeInteger(archive.fileCount) || archive.fileCount <= 0) bad('archive.fileCount');
  return offer;
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}
