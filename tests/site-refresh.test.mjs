/* Source-level homepage regression checks.
 * Run: node --test tests/site-refresh.test.mjs
 * No network access or third-party dependencies required.
 * Static checks are NOT a substitute for visual, accessibility or payment E2E audits.
 */
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync, existsSync} from "node:fs";
import {resolve, dirname} from "node:path";
import {fileURLToPath} from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const homepage = readFileSync(resolve(root,"index.html"),"utf8");
const stylesheet = readFileSync(resolve(root,"site-refresh.css"),"utf8");
const pageLinks = [...homepage.matchAll(/href=["']([^"']+)["']/g)].map(match=>match[1]);
const count = (needle) => (homepage.match(needle)||[]).length;

test("accessible HTML language and one H1",() => {
  assert.match(homepage,/<html lang="en">/);
  assert.equal(count(/<h1\b/g),1);
  assert.equal(count(/<main\b/g),1);
  assert.equal(count(/<\/main>/g),1);
  assert.match(homepage,/class="skip-link" href="#main"/);
  assert.match(homepage,/id="main"/);
});

test("mobile keyboard navigation is semantic",() => {
  assert.match(homepage,/<details class="mobile-menu">/);
  assert.match(homepage,/<summary aria-label="Toggle website navigation">/);
  assert.match(homepage,/aria-label="Mobile navigation"/);
  assert.match(homepage,/aria-label="Primary navigation"/);
});

test("homepage has a unique on-page target for every hash-only CTA",() => {
  for(const href of pageLinks.filter(href=>href.startsWith("#"))) {
    const target=href.slice(1);
    assert.match(homepage,new RegExp('id=["\\\']'+target+'["\\\']'),href);
  }
});

test("local linked content files exist",() => {
  for(const href of pageLinks) {
    if(/^(https?:|mailto:|tel:|#)/.test(href)) continue;
    const path = href.split("#")[0].split("?")[0];
    if(!path) continue;
    const file=path.endsWith("/")?path+"index.html":path;
    assert.ok(existsSync(resolve(root,file)), "Local link missing: "+href);
    if(href.includes("#")) {
      const fragment=href.split("#")[1];
      if(fragment) assert.match(readFileSync(resolve(root,file),"utf8"),new RegExp('id=["\\\']'+fragment+'["\\\']'),"Broken hash: "+href);
    }
  }
});

test("all five Bubble destinations remain reachable through page links",() => {
  for(const name of ["reviewloop","bookshield-barbers","chairconfirm","balloonboard","jobsaver"]) {
    assert.ok(pageLinks.includes("https://"+name+".bubbleapps.io"),name+" removed");
  }
});

test("contact, external Overmind, catalog and audits paths stay present",() => {
  for(const href of ["contact.html","mailto:savagnic@gmail.com","https://ovmtruth.com","work.html","work.html#audits","products/","coloring-books/","coding-blind.html"]) {
    assert.ok(pageLinks.includes(href),href);
  }
});

test("source design does not claim stale unsupported counts",() => {
  assert.doesNotMatch(homepage,/\b33 GitHub repositories\b|\b14 products with live checkout\b|\b84 AI actors\b/);
  assert.doesNotMatch(homepage,/data-count=/);
});

test("search metadata points at the public studio domain",() => {
  assert.match(homepage,/<link rel="canonical" href="https:\/\/savageaistudios.com\/">/);
  assert.match(homepage,/<meta property="og:description"/);
  assert.match(homepage,/<meta name="description"/);
});

test("refreshed layouts load after and inherit the locked studio palette",() => {
  const sharedStyle=homepage.indexOf('href="style.css"');
  const refreshStyle=homepage.indexOf('href="site-refresh.css"');
  assert.ok(sharedStyle>=0&&refreshStyle>sharedStyle);
  const base=readFileSync(resolve(root,"style.css"),"utf8");
  const motion=readFileSync(resolve(root,"motion-universal.css"),"utf8");
  for(const [name,hex] of Object.entries({
    bg:"101417",seafoam:"67ffd6",lavender:"c9a4ff",pink:"ff70c8"
  })) {
    assert.match(base,new RegExp(`--${name}:\\s*#${hex}\\s*;`,"i"));
    assert.doesNotMatch(stylesheet+motion,new RegExp(`--${name}\\s*:`),
      `Page-family styles must inherit --${name}`);
  }
  assert.match(homepage,/class="refresh-v3"/);
  assert.match(stylesheet,/\.refresh-v3 \.hero-grid/);
});

test("small screens, keyboard focus and reduced motion covered",() => {
  assert.match(stylesheet,/@media\(max-width:550px\)/);
  assert.match(stylesheet,/@media\(max-width:850px\)/);
  assert.match(stylesheet,/prefers-reduced-motion:reduce/);
  assert.match(stylesheet,/:focus-visible/);
  assert.equal((stylesheet.match(/\{/g)||[]).length,(stylesheet.match(/\}/g)||[]).length);
});

test("motion engine is unchanged and still available",() => {
  assert.match(homepage,/<script src="motion.js" defer><\/script>/);
  assert.ok(existsSync(resolve(root,"motion.js")));
  assert.match(homepage,/<canvas class="hero-canvas" aria-hidden="true"><\/canvas>/);
});

test("catalog category navigation and purchase URLs stay stable",() => {
  const catalog=readFileSync(resolve(root,"work.html"),"utf8");
  assert.match(catalog,/class="refresh-v3 catalog-refresh"/);
  assert.match(catalog,/<details class="mobile-menu">/);
  for(const section of ["software","audits","applications","sia-v6"]) {
    assert.ok(catalog.includes('id="'+section+'"'),"Missing catalog section: "+section);
  }
  const stripeLinks=[...catalog.matchAll(/href="(https:\/\/buy\.stripe\.com\/[^"]+)"/g)].map(m=>m[1]);
  assert.deepEqual(stripeLinks,["https://buy.stripe.com/cNicN4gW8ewUav8ftS4Ni02","https://buy.stripe.com/7sYaEWdJW9cAeLogxW4Ni01","https://buy.stripe.com/bJeaEWcFSgF21YC0yY4Ni08","https://buy.stripe.com/4gM6oG0Xa3Sg7iW95u4Ni0d","https://buy.stripe.com/bJe14m49mgF29r481q4Ni06","https://buy.stripe.com/eVq28qbBO2OccDg2H64Ni07","https://buy.stripe.com/5kQaEW0XaewUav83La4Ni0a","https://buy.stripe.com/eVq14m35idsQ0UychG4Ni09","https://buy.stripe.com/8x214m6hudsQ1YC95u4Ni1j","https://buy.stripe.com/5kQdR8fS4ewUcDggxW4Ni1k"]);
  assert.equal((catalog.match(/class="buy-btn" href=/g)||[]).length,15);
  assert.equal((catalog.match(/class="buy-btn" href="[^"]+" aria-label="/g)||[]).length,15);
  assert.doesNotMatch(catalog,/81 actors built|33 repositories|Eleven product families, every one/);
});

test("all 63 discovered HTML pages load the correct accessible motion engine",() => {
  const rootPages=["about.html","coding-blind.html","contact-thanks.html","contact.html","faultline.html","index.html","legal.html","overmind.html","studio.html","work.html"];
  const nestedPages=["catalog/index.html","coloring-books/index.html","coloring-books/thanks-bird.html","coloring-books/thanks-bridge.html","coloring-books/thanks-honey.html","coloring-books/thanks-moon.html","coloring-books/thanks-rain.html","products/agent-protocol-settlement/index.html","products/ai-action-adjudication-api/index.html","products/anomaly-detection-api/index.html","products/benchmark-robustness-audit/index.html","products/causalswarm-consensus-assessment/index.html","products/ceros-cockpit-ui/index.html","products/ceros-report-999/index.html","products/coloring-books-bundle-29/index.html","products/competitive-dominance-audit-149/index.html","products/computation-proof-certificate/index.html","products/conservation-sentinel-monitor/index.html","products/constitutional-governance-api/index.html","products/constitutional-triadic-scorer/index.html","products/domain-vertical-audit/index.html","products/dual-anchor-provenance-audit/index.html","products/durak-sca-engine/index.html","products/faultline-audit-499/index.html","products/faultline-audit-999/index.html","products/fr-invoice-bridge-49/index.html","products/fusion-pre-shot-certification/index.html","products/gateway-credits-10/index.html","products/gateway-credits-100/index.html","products/gateway-credits-25/index.html","products/index.html","products/mcp-bridge/index.html","products/mcp-conformance-audit-99/index.html","products/mission-control-whitelabel/index.html","products/monetized-mcp-server/index.html","products/moneyengine-79/index.html","products/organism-watchdog/index.html","products/phase-space-navigator/index.html","products/post-quantum-signing-cli/index.html","products/powers-engine-api/index.html","products/quantum-verification-receipts/index.html","products/regulatory-delta-report-149/index.html","products/repo-reality-audit/index.html","products/reversal-studio-49/index.html","products/reversal-studio-session-299/index.html","products/sdee-api/index.html","products/spec-ad-tier-249/index.html","products/spec-ad-tier-500/index.html","products/spec-ad-tier-750/index.html","products/starr-signature-genome-299/index.html","products/sub-regulatory-change-monitor-99/index.html","products/symplectic-wasm-sdk/index.html","products/tollbooth-blackbox-api/index.html"];
  assert.equal(rootPages.length+nestedPages.length,63);
  const sharedCss=readFileSync(resolve(root,"motion-universal.css"),"utf8");
  const sharedJs=readFileSync(resolve(root,"motion-universal.js"),"utf8");
  assert.match(sharedCss,/prefers-reduced-motion:reduce/);
  assert.match(sharedJs,/prefers-reduced-motion: reduce/);
  assert.match(sharedJs,/IntersectionObserver/);
  assert.match(sharedJs,/document.hidden/);
  assert.match(sharedJs,/saveData/);
  for(const file of rootPages) {
    const html=readFileSync(resolve(root,file),"utf8");
    assert.match(html,/src="motion.js"/,"Existing root motion missing: "+file);
  }
  for(const file of nestedPages) {
    const html=readFileSync(resolve(root,file),"utf8");
    const prefix="../".repeat(file.split("/").length-1);
    assert.ok(html.includes('href="'+prefix+'motion-universal.css"'),"Missing CSS on "+file);
    assert.ok(html.includes('src="'+prefix+'motion-universal.js"'),"Missing JS on "+file);
    assert.ok(html.includes('href="'+prefix+'style.css"'),"Base styles changed on "+file);
    assert.equal((html.match(/src="[^"]*motion-universal.js"/g)||[]).length,1,"Duplicate JS on "+file);
    assert.equal((html.match(/href="[^"]*motion-universal.css"/g)||[]).length,1,"Duplicate CSS on "+file);
  }
});

test("nested page motion is visual-only and never blocks product checkout",() => {
  const js=readFileSync(resolve(root,"motion-universal.js"),"utf8");
  const css=readFileSync(resolve(root,"motion-universal.css"),"utf8");
  assert.match(js,/aria-hidden/);
  assert.match(js,/role","presentation/);
  assert.match(css,/pointer-events:none/);
  assert.match(js,/reduced.matches/);
  assert.match(js,/cancelAnimationFrame/);
  assert.match(css,/motion-enter\.motion-visible/);
  assert.equal((css.match(/\{/g)||[]).length,(css.match(/\}/g)||[]).length);
});
