// Who runs a site, for its privacy notice (/privacy). Each site is run by a
// different person, who answers for the data that reaches its server under
// the law of their own country, so these details come from the operator's
// settings and are served as given; nothing here is verified.
export const OPERATOR_PATH = '/api/operator';

const MAX_TEXT_LENGTH = 200;
const MAX_LOG_DAYS = 3650;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/u;

function readText(value, name) {
  const text = value?.trim();
  if (!text) return undefined;
  if (text.length > MAX_TEXT_LENGTH || /\p{Cc}/u.test(text)) {
    throw new RangeError(`${name} must be text of at most ${MAX_TEXT_LENGTH} characters.`);
  }
  return text;
}

// An email address becomes a mailto: link; any other contact must be an
// https:// address, so that the page never links to a script.
function readContact(value) {
  const text = readText(value, 'VANILLA_OPERATOR_CONTACT');
  if (text === undefined) return undefined;
  if (EMAIL.test(text)) return `mailto:${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    url = null;
  }
  if (url?.protocol !== 'https:' || url.username || url.password) {
    throw new RangeError('VANILLA_OPERATOR_CONTACT must be an email address or an https:// address.');
  }
  return url.href;
}

function readLogDays(value) {
  if (value === undefined || value.trim() === '') return undefined;
  const days = Number(value);
  if (!(Number.isSafeInteger(days) && days >= 0 && days <= MAX_LOG_DAYS)) {
    throw new RangeError(`VANILLA_OPERATOR_LOG_DAYS must be a whole number of days from 0 to ${MAX_LOG_DAYS}.`);
  }
  return days;
}

// Whether the operator also runs a support node, and whether it keeps posts
// (storage) or only passes them on (relay).
const SUPPORT_NODE_MODES = new Set(['none', 'relay', 'storage']);

function readSupportNode(value) {
  if (value === undefined || value.trim() === '') return undefined;
  if (!SUPPORT_NODE_MODES.has(value)) throw new RangeError('VANILLA_OPERATOR_SUPPORT_NODE must be none, relay, or storage.');
  return value;
}

// Returns the operator details set in the environment, or null when none
// is. Throws a RangeError for a malformed value, so the server does not
// start with a notice that says something else than intended.
export function readOperatorSettings(env = process.env) {
  const operator = {
    name: readText(env.VANILLA_OPERATOR_NAME, 'VANILLA_OPERATOR_NAME'),
    contact: readContact(env.VANILLA_OPERATOR_CONTACT),
    hosting: readText(env.VANILLA_OPERATOR_HOSTING, 'VANILLA_OPERATOR_HOSTING'),
    access_log_days: readLogDays(env.VANILLA_OPERATOR_LOG_DAYS),
    support_node: readSupportNode(env.VANILLA_OPERATOR_SUPPORT_NODE),
    // Legal representatives, for operators outside a jurisdiction who serve
    // people in it: GDPR Article 27 and DSA Article 13 in the European
    // Union, ECA Digital Article 40 in Brazil. A name and how to reach
    // them, as text.
    representative_eu: readText(env.VANILLA_OPERATOR_REPRESENTATIVE_EU, 'VANILLA_OPERATOR_REPRESENTATIVE_EU'),
    representative_br: readText(env.VANILLA_OPERATOR_REPRESENTATIVE_BR, 'VANILLA_OPERATOR_REPRESENTATIVE_BR'),
  };
  const present = Object.entries(operator).filter(([, value]) => value !== undefined);
  return present.length ? Object.fromEntries(present) : null;
}
