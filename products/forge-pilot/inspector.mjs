const MAX_RECEIPT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 128 * 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;
const FORGE_BUNDLE = '606cfc69e2dca0d7da7dc55f755e66975c698ca50de2d863765505f19e48a3dc';
const FORGE_TAU = 0.35;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDigest(value) {
  return typeof value === 'string' && SHA256.test(value);
}

export async function sha256(bytes) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('SHA-256 requires a secure browser context. Open this page on HTTPS or localhost.');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), octet => octet.toString(16).padStart(2, '0')).join('');
}

export function parseForgeReceipt(text) {
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    throw new Error('The receipt is not valid JSON. Choose a Forge receipt JSON file.');
  }

  if (!isObject(receipt) || typeof receipt.job_id !== 'string' || !receipt.job_id
      || !isObject(receipt.input_hashes) || !isDigest(receipt.bundle_sha256)
      || !isDigest(receipt.output_sha256) || !isDigest(receipt.receipt_sha256)) {
    throw new Error('The file is missing the Forge receipt fields or valid SHA-256 digests.');
  }
  if (receipt.status !== 'completed') {
    throw new Error('The receipt does not record a completed Forge job.');
  }
  if (receipt.bundle_sha256 !== FORGE_BUNDLE || receipt.tau !== FORGE_TAU) {
    throw new Error('This receipt uses a Forge bundle or threshold outside this pilot’s supported profile.');
  }

  const inputKeys = Object.keys(receipt.input_hashes).sort();
  const inputShape = inputKeys.join(',');
  if ((inputShape !== 'input' && inputShape !== 'genome,permission,scene')
      || inputKeys.some(key => !isDigest(receipt.input_hashes[key]))) {
    throw new Error('The receipt input hashes do not match a supported Forge job shape.');
  }

  return receipt;
}

export async function inspectForgeFiles(receiptFile, outputFile) {
  if (!receiptFile || !outputFile) {
    throw new Error('Choose both the receipt and output file.');
  }
  if (receiptFile.size > MAX_RECEIPT_BYTES) {
    throw new Error('The receipt exceeds 64 KiB. Choose a smaller receipt file.');
  }
  if (outputFile.size > MAX_OUTPUT_BYTES) {
    throw new Error('The output exceeds 128 MiB. Use a smaller file in this inspector.');
  }

  const receipt = parseForgeReceipt(await receiptFile.text());

  // Forge serving/serve.py receipt_hash uses sorted keys, compact UTF-8 JSON
  // and exactly these six core fields. Supported input keys are ASCII I/O fields.
  const core = {
    bundle_sha256: receipt.bundle_sha256,
    input_hashes: Object.fromEntries(Object.keys(receipt.input_hashes).sort()
      .map(key => [key, receipt.input_hashes[key]])),
    job_id: receipt.job_id,
    output_sha256: receipt.output_sha256,
    status: receipt.status,
    tau: receipt.tau,
  };
  const receiptDigest = await sha256(new TextEncoder().encode(JSON.stringify(core)));
  if (receiptDigest !== receipt.receipt_sha256) {
    throw new Error('Receipt checksum mismatch. Obtain a fresh receipt from the sender.');
  }

  const outputDigest = await sha256(await outputFile.arrayBuffer());
  if (outputDigest !== receipt.output_sha256) {
    throw new Error('Output checksum mismatch. Choose the file associated with this receipt.');
  }
  return {
    job: receipt.job_id,
    receiptDigest,
    outputDigest,
    signature: receipt.signature == null ? 'No signature provided' : 'Signature present, not checked',
  };
}

async function readSample() {
  const sampleNames = ['sample-receipt.json', 'sample-output.txt'];
  const responses = await Promise.all(sampleNames.map(name => fetch(new URL(name, import.meta.url))));
  if (responses.some(response => !response.ok)) {
    throw new Error('The bundled sample could not be loaded. Refresh the page or choose your own files.');
  }
  return Promise.all(responses.map(response => response.blob()));
}

function initializeInspector() {
  const form = document.getElementById('receipt-form');
  const receipt = document.getElementById('receipt');
  const output = document.getElementById('output');
  const result = document.getElementById('result-status');
  const details = document.getElementById('result-detail');
  const sampleButton = document.getElementById('check-sample');
  const filesButton = document.getElementById('check-files');
  let request = 0;
  let running = false;

  function setStatus(message, state) {
    result.textContent = message;
    result.dataset.state = state;
  }

  async function runCheck(loadFiles, source) {
    if (running) return;
    running = true;
    const current = ++request;
    filesButton.setAttribute('aria-disabled', 'true');
    sampleButton.setAttribute('aria-disabled', 'true');
    details.hidden = true;
    setStatus(`Checking ${source}…`, 'pending');
    try {
      const files = await loadFiles();
      const receiptResult = await inspectForgeFiles(...files);
      if (current !== request) return;
      document.getElementById('result-job').textContent = receiptResult.job;
      document.getElementById('result-receipt').textContent = receiptResult.receiptDigest;
      document.getElementById('result-output').textContent = receiptResult.outputDigest;
      document.getElementById('result-signature').textContent = receiptResult.signature;
      details.hidden = false;
      setStatus(`Integrity check passed for ${source}. Both SHA-256 digests match.`, 'success');
    } catch (error) {
      if (current !== request) return;
      setStatus(`Check failed for ${source}. ${error.message}`, 'error');
    } finally {
      running = false;
      filesButton.removeAttribute('aria-disabled');
      sampleButton.removeAttribute('aria-disabled');
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    runCheck(() => [receipt.files[0], output.files[0]], 'your files');
  });
  form.addEventListener('change', () => {
    request++;
    details.hidden = true;
    setStatus('File selection changed. Verify files to check the new pair.', 'idle');
  });
  sampleButton.addEventListener('click', () => runCheck(readSample, 'the sample'));
  setStatus('Choose a pair of files or verify the sample.', 'idle');
  filesButton.disabled = false;
  sampleButton.disabled = false;
}

if (typeof document !== 'undefined') initializeInspector();
