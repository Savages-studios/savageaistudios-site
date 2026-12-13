/**
 * Declared automated-fulfillment manifest.
 *
 * This is the single SKU -> deliverable mapping used by the automated
 * fulfillment engine. The coloring-book hashes and byte counts below are
 * copied from sa6ag9/glitch-books-private/SHA256-MANIFEST.json, whose PDFs
 * are independently checked by that repo's tools/verify_fulfillment.py.
 * The expansion-pack deliverables are declared here too (hash-verified,
 * same source) but are not manifest entries yet — see COLORING_PACK_FILES
 * for the recorded reason.
 * Paths are relative to the private goods directory configured at deploy
 * time; the PDFs are never copied into this public site repository.
 */

const pdf = (path, sha256, bytes) => Object.freeze({
  path,
  sha256,
  bytes,
  contentType: 'application/pdf',
  filename: path
});

export const COLORING_BOOK_FILES = Object.freeze({
  rain: pdf(
    'glitch-rain-book.pdf',
    '7e0467ab9817702dcdf5ce40ad5bc91d79261bf5c5eea13dedb6ffa4e437cf83',
    1613446
  ),
  honey: pdf(
    'glitch-honey-book.pdf',
    '388d18f7025c5c0c20c2d95a145b2febe4d7ecf7f7ea4083014eb7ed05eb1bd5',
    1823260
  ),
  moon: pdf(
    'glitch-moon-book.pdf',
    '6df5ef14507c050f7cbb2fc87efcea934bae631568a902f2cf981d8660d67bf4',
    1382248
  ),
  bridge: pdf(
    'glitch-bridge-book.pdf',
    '4fe03ca93211b6e32640cbe5a4f931a40ec4c129ed7723b1a6ce493b7eb7a5fb',
    1818279
  ),
  bird: pdf(
    'glitch-bird-book.pdf',
    '053912f9de346c7c50cde244ee29a3db332487c77ae87ea2fdebc91ab867a076',
    1475513
  )
});

/**
 * Expansion-pack deliverables, declared with the same hash discipline as
 * the books above (hashes and byte counts copied from
 * sa6ag9/glitch-books-private/SHA256-MANIFEST.json). They are deliberately
 * NOT entries in AUTOMATED_FULFILLMENT_MANIFEST yet: the Stripe dashboard
 * record carries no distinct commerce SKU per pack — all six pack payment
 * links share one metadata tag (`glitch-expansion-packs-1.0.0`,
 * distinguished only by an `expansion_pack` metadata field), while every
 * book link carries its own distinct SKU. A manifest entry keyed by an
 * invented SKU could never match a verified purchase, so the entries are
 * added only once distinct pack SKUs exist in that record (see the
 * go-live checklist in docs/AUTOMATED_FULFILLMENT.md). Until then a pack
 * purchase is not configured as automated and the engine refuses it as
 * `unknown_sku` rather than delivering the wrong file.
 */
export const COLORING_PACK_FILES = Object.freeze({
  rain: pdf(
    'glitch-rain-expansion-pack.pdf',
    '3e1f4ba88762d1e1337296b7f696c50abb56f5bfa1b9370b331b8f4a370e41f8',
    1599216
  ),
  honey: pdf(
    'glitch-honey-expansion-pack.pdf',
    'c9b02b2a09811822ce71d26c101b16d46789a55a923fc4a28512bda5d7594a84',
    1861323
  ),
  moon: pdf(
    'glitch-moon-expansion-pack.pdf',
    '3a782b4dfcd41264bebf15b25554a823081d0f02d103004ff038d3cd65835f14',
    1537169
  ),
  bridge: pdf(
    'glitch-bridge-expansion-pack.pdf',
    'ad15da2edde5aaf89735d57edfe7c3480651487b9ebe4bbaba48b4e80df5bde9',
    2179186
  ),
  bird: pdf(
    'glitch-bird-expansion-pack.pdf',
    '73e42bccba9e465fdb159cc6a3981c0d33edbbc24131dc270a63c52d72307a74',
    1690766
  )
});

/** All five pack PDFs, in book order — the all-five-packs bundle payload. */
export const COLORING_PACK_BUNDLE_FILES = Object.freeze([
  COLORING_PACK_FILES.rain,
  COLORING_PACK_FILES.honey,
  COLORING_PACK_FILES.moon,
  COLORING_PACK_FILES.bridge,
  COLORING_PACK_FILES.bird
]);

/**
 * SKUs that must refuse automated delivery even if a signed event and a
 * trusted offer row somehow reach the fulfillment engine. Their absence
 * from the automated manifest is deliberate; this explicit set makes the
 * refusal testable rather than merely implicit.
 */
export const HELD_FULFILLMENT_SKUS = Object.freeze(new Set([
  'COMM-20260908-MARKETPLACE-FACTURFORGE-PRO-PACK-49',
  'SIAV6-EA-CEROS-COCKPIT-UI-PACK-49'
]));

export const AUTOMATED_FULFILLMENT_MANIFEST = Object.freeze([
  Object.freeze({
    sku: 'COMM-20260908-MARKETPLACE-GLITCH-AND-THE-RAINY-DAY-COLORING-BOOK-9',
    productName: 'Glitch and the Rainy Day — Coloring Book',
    deliverables: Object.freeze([COLORING_BOOK_FILES.rain])
  }),
  Object.freeze({
    sku: 'COMM-20260908-MARKETPLACE-BASSO-AND-THE-HONEY-BEES-COLORING-BOOK-9',
    productName: 'Basso and the Honey Bees — Coloring Book',
    deliverables: Object.freeze([COLORING_BOOK_FILES.honey])
  }),
  Object.freeze({
    sku: 'COMM-20260908-MARKETPLACE-STELLA-AND-THE-CHANGING-MOON-COLORING-BOOK-9',
    productName: 'Stella and the Changing Moon — Coloring Book',
    deliverables: Object.freeze([COLORING_BOOK_FILES.moon])
  }),
  Object.freeze({
    sku: 'COMM-20260908-MARKETPLACE-FIXIT-AND-THE-BIG-BRIDGE-COLORING-BOOK-9',
    productName: 'Fixit and the Big Bridge — Coloring Book',
    deliverables: Object.freeze([COLORING_BOOK_FILES.bridge])
  }),
  Object.freeze({
    sku: 'COMM-20260908-MARKETPLACE-PIPPA-TEACHES-GLITCH-TO-FLY-COLORING-BOOK-9',
    productName: 'Pippa Teaches Glitch to Fly — Coloring Book',
    deliverables: Object.freeze([COLORING_BOOK_FILES.bird])
  }),
  Object.freeze({
    sku: 'COLORING-BOOKS-BUNDLE-29',
    productName: 'Glitch Coloring Books — All Five Bundle',
    deliverables: Object.freeze([
      COLORING_BOOK_FILES.rain,
      COLORING_BOOK_FILES.honey,
      COLORING_BOOK_FILES.moon,
      COLORING_BOOK_FILES.bridge,
      COLORING_BOOK_FILES.bird
    ])
  })
]);

export const AUTOMATED_FULFILLMENT_SKUS = Object.freeze(
  AUTOMATED_FULFILLMENT_MANIFEST.map((entry) => entry.sku)
);
