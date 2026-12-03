import { invoices, scenarios } from './pack-index.mjs';

const explorer = document.querySelector('#explorer');
const form = explorer.querySelector('form');
const scenario = document.querySelector('#scenario');
const search = document.querySelector('#invoice-id');
const invoiceSelect = document.querySelector('#invoice');
const results = document.querySelector('#match-count');
const content = document.querySelector('#example-content');
const empty = document.querySelector('#empty-state');
const currency = new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' });

for (const [value, label] of Object.entries(scenarios)) {
  scenario.add(new Option(label, value));
}

function showInvoice() {
  const invoice = invoices.find(entry => entry.id === invoiceSelect.value);
  content.hidden = !invoice;
  empty.hidden = Boolean(invoice);
  if (!invoice) {
    return;
  }

  const fields = {
    'selected-id': invoice.id,
    'selected-scenario': scenarios[invoice.scenario],
    'line-count': invoice.lines,
    'net-total': currency.format(Number(invoice.net)),
    'vat-total': currency.format(Number(invoice.vat)),
    'gross-total': currency.format(Number(invoice.gross)),
    'amount-due': currency.format(Number(invoice.due)),
    'fixture-digest': invoice.sha256,
    'sample-xml': [
      `<ram:TaxBasisTotalAmount>${invoice.net}</ram:TaxBasisTotalAmount>`,
      `<ram:TaxTotalAmount currencyID="EUR">${invoice.vat}</ram:TaxTotalAmount>`,
      `<ram:GrandTotalAmount>${invoice.gross}</ram:GrandTotalAmount>`,
      `<ram:DuePayableAmount>${invoice.due}</ram:DuePayableAmount>`,
    ].join('\n'),
  };

  for (const [id, value] of Object.entries(fields)) {
    document.getElementById(id).textContent = value;
  }
}

function filterInvoices() {
  const current = invoiceSelect.value;
  const query = search.value.trim().toUpperCase();
  const matches = invoices.filter(invoice =>
    (!scenario.value || invoice.scenario === scenario.value) && invoice.id.includes(query)
  );

  invoiceSelect.replaceChildren(...matches.map(invoice => new Option(invoice.id, invoice.id)));
  invoiceSelect.disabled = matches.length === 0;
  if (matches.some(invoice => invoice.id === current)) {
    invoiceSelect.value = current;
  }

  results.textContent = matches.length ? `${matches.length} of ${invoices.length} examples` : 'No examples match your filters.';
  showInvoice();
}

scenario.addEventListener('change', filterInvoices);
search.addEventListener('input', filterInvoices);
invoiceSelect.addEventListener('change', showInvoice);
form.addEventListener('submit', event => event.preventDefault());
form.addEventListener('reset', event => {
  event.preventDefault();
  scenario.value = '';
  search.value = '';
  invoiceSelect.value = '';
  filterInvoices();
});

filterInvoices();
explorer.hidden = false;
document.querySelector('#explorer-fallback').hidden = true;
