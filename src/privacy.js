// The privacy notice. The text is the same on every site; the operator's
// details come from this site's server (server/operator.js), and are shown
// as text, never as markup.
const OPERATOR_PATH = '/api/operator';

const details = document.querySelector('#operator-details');
const missing = document.querySelector('#operator-missing');
const accessLogNote = document.querySelector('#access-log-note');
const supportNodeStorageNote = document.querySelector('#support-node-storage-note');
const supportNodeRelayNote = document.querySelector('#support-node-relay-note');

document.querySelector('#deleted-notice').hidden = window.location.hash !== '#deleted';

function isText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200;
}

// Only mailto: and https: links, whatever the server sent.
function contactLink(contact) {
  let url;
  try {
    url = new URL(contact);
  } catch {
    return null;
  }
  if (url.protocol !== 'mailto:' && url.protocol !== 'https:') return null;
  const link = document.createElement('a');
  link.href = url.href;
  link.textContent = url.protocol === 'mailto:' ? decodeURIComponent(url.pathname) : url.href;
  if (url.protocol === 'https:') link.rel = 'noopener noreferrer';
  return link;
}

function addDetail(term, value) {
  const dt = document.createElement('dt');
  dt.textContent = term;
  const dd = document.createElement('dd');
  dd.append(value);
  details.append(dt, dd);
}

function showOperator(operator) {
  if (isText(operator.name)) addDetail('Operator', operator.name);
  const link = isText(operator.contact) ? contactLink(operator.contact) : null;
  if (link) addDetail('Contact', link);
  if (isText(operator.hosting)) addDetail('Server location', operator.hosting);
  if (isText(operator.representative_eu)) addDetail('Representative in the EU', operator.representative_eu);
  if (isText(operator.representative_br)) addDetail('Legal representative in Brazil', operator.representative_br);
  details.hidden = details.childElementCount === 0;
  missing.hidden = !link;
  if (!link) missing.textContent = 'The operator of this site has not published a contact. Ask the person who gave you this address, or use another Vanilla site.';

  const days = operator.access_log_days;
  if (Number.isSafeInteger(days) && days >= 0) {
    accessLogNote.textContent = days === 0
      ? 'The operator states that the web server in front of it keeps no access logs.'
      : `The web server in front of it keeps access logs, which include IP addresses, for up to ${days} ${days === 1 ? 'day' : 'days'}.`;
  }
  supportNodeStorageNote.hidden = operator.support_node !== 'storage';
  supportNodeRelayNote.hidden = operator.support_node !== 'relay';
}

async function loadOperator() {
  try {
    const response = await fetch(OPERATOR_PATH, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error('No operator details');
    const { operator } = await response.json();
    if (operator && typeof operator === 'object' && !Array.isArray(operator)) {
      showOperator(operator);
      return;
    }
  } catch {
    // Served without a Vanilla site, as in development, or not set.
  }
  missing.hidden = false;
}

void loadOperator();
