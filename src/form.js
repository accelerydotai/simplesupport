import { randomBytes } from 'node:crypto';
import { HttpError, prefix, readBody, reply } from './http.js';

const path = prefix + '/request';

export function formRoutes(worker) {
  async function forward(route, req, res) {
    const input = await readBody(req, 'application/json');
    try {
      reply(res, 200, await worker(route, input, 50_000));
    } catch (error) {
      const status = error instanceof HttpError && [400, 409, 410].includes(error.status) ? error.status : 503;
      reply(res, status, { error: 'request_unavailable' });
    }
  }
  return {
    [`GET ${path}`]: (_req, res) => {
      const nonce = randomBytes(18).toString('base64');
      res.setHeader('content-security-policy', `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; ` +
        `style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'`);
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('x-robots-tag', 'noindex, nofollow');
      reply(res, 200, page(nonce), 'text/html; charset=utf-8');
    },
    [`POST ${path}/open`]: (req, res) => forward('form', req, res),
    [`POST ${path}`]: (req, res) => forward('submit', req, res),
  };
}

function page(nonce) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Send a request · Accelery Support</title>
<style nonce="${nonce}">
*{box-sizing:border-box}
body{margin:0;background:#f3f6fc;color:#172746;font:16px/1.5 system-ui,sans-serif;min-height:100vh}
main{width:min(100% - 32px,664px);margin:0 auto;padding:clamp(20px,5vh,64px) 0 40px}
header,header span,footer,button{display:flex;align-items:center}
header,footer{justify-content:space-between;gap:18px}
header{margin:0 4px 22px;font-size:17px;font-weight:650;letter-spacing:-.4px}
header span{gap:9px}
header span+span,p,small{color:#526480;letter-spacing:normal;font-weight:400}
header span+span,small{font-size:13px}
article{background:white;border:1px solid #dce4f2;box-shadow:0 12px 34px #2039600a;border-radius:18px;padding:clamp(22px,5vw,40px)}
h1{margin:0;font-size:clamp(26px,6vw,32px);line-height:1.15;letter-spacing:-1px}
p{margin:10px 0 0;font-size:15px}
form{margin-top:26px}
label{display:block;margin:18px 0 7px;font-size:14px;font-weight:620}
label small{margin-left:4px}
select,input,textarea,button{border-radius:9px;padding:11px 13px;font:inherit;color:inherit}
select,input,textarea{display:block;border:1px solid #bdcbe0;background:white;width:100%}
textarea{resize:vertical;min-height:96px}
:focus-visible{outline:3px solid #82abf7;outline-offset:2px}
::placeholder{color:#637591}
footer{margin-top:24px;padding-top:22px;border-top:1px solid #e5ebf4}
footer small{max-width:330px}
button{background:#2156d6;border:0;color:white;font-size:15px;font-weight:600;gap:14px;padding:13px 20px;white-space:nowrap;cursor:pointer;justify-content:center}
button:hover{background:#1944b3}
button:disabled{opacity:.65;cursor:wait}
[role=alert]{color:#a83122}
@media(max-width:540px){footer{align-items:stretch;flex-direction:column}header{font-size:15px}header span{gap:6px}header span+span{font-size:12px}}
</style>
</head>
<body>
<main>
  <header>
    <span><svg width="29" height="29" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="10" fill="#2156d6"/><path fill="#fff" d="M5 24 15 7h4l-9 17zM15 24l6-11 6 11h-5l-1-3-2 3z"/>
    </svg>Accelery Support</span>
    <span><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
      <rect x="4" y="8" width="12" height="10" rx="2"/><path d="M6 8V6a4 4 0 0 1 8 0v2M10 12v2"/>
    </svg>Private link</span>
  </header>
  <article>
    <h1 id="heading">How can we help?</h1>
    <p id="status" role="status">Checking your support link…</p>
    <noscript>Please enable JavaScript to use this form, or reply to your support email.</noscript>
    <form hidden autocomplete="off">
      <label for="product">Product</label>
      <select name="productId" id="product" required><option value="" disabled selected>Choose a product</option></select>
      <label for="subject">Subject</label>
      <input name="subject" id="subject" required maxlength="150" placeholder="A short summary of your request">
      <label for="details">What happened?</label>
      <textarea name="details" id="details" rows="5" required maxlength="8000" placeholder="Tell us what you were trying to do and what you saw."></textarea>
      <label for="outcome">What would you like to happen? <small>Optional</small></label>
      <textarea name="outcome" id="outcome" rows="2" maxlength="1000"></textarea>
      <p role="alert" id="error" hidden></p>
      <footer>
        <small>Leave out passwords, verification codes and payment information.</small>
        <button type="submit">Send request <span aria-hidden="true">→</span></button>
      </footer>
    </form>
  </article>
</main>
<script nonce="${nonce}">
const find = (id) => document.getElementById(id);
const form = document.querySelector('form');
const button = document.querySelector('button');
const initialLink = location.hash;
const [threadId, token, extra] = initialLink.slice(1).split('.');
window.addEventListener('hashchange', () => location.reload());
function done(title, text) {
  form.hidden = true;
  find('heading').textContent = title;
  find('status').textContent = text;
  document.title = title + ' · Accelery Support';
}
async function send(fields) {
  const response = await fetch('/support/request' + (fields ? '' : '/open'), {
    method: 'POST', headers: {'content-type': 'application/json'}, credentials: 'omit', redirect: 'error',
    body: JSON.stringify({threadId, token, ...fields})
  });
  if (response.status === 410) throw new Error('expired');
  if (!response.ok) throw new Error('unavailable');
  const data = await response.json();
  if (data.submitted) {
    done('Request received', 'We’ll follow up by email. To add more details, reply to the same email thread.');
    form.reset();
  } else {
    for (const {id, name} of data.products) find('product').add(new Option(name, id));
    find('status').textContent = 'Choose a product and include the details we’ll need. We’ll reply by email.';
    form.hidden = false;
  }
}
function expired() {
  done('This link is unavailable', 'Open the full link in your support email. If it has expired, reply to that email for a new link.');
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (location.hash !== initialLink) return location.reload();
  if (button.disabled) return;
  const fields = Object.fromEntries(new FormData(form));
  const error = find('error');
  error.hidden = true;
  if (!fields.subject.trim() || !fields.details.trim()) {
    error.textContent = 'Enter a subject and details for your request.';
    error.hidden = false;
    return;
  }
  button.disabled = true;
  try { await send(fields); }
  catch (problem) {
    if (problem.message === 'expired') return expired();
    error.textContent = 'We couldn’t confirm your request. Try again with the same details, or reply to the support email.';
    error.hidden = false;
  } finally { button.disabled = false; }
});
if (!threadId || !token || extra !== undefined) expired();
else send().catch((problem) => problem.message === 'expired' ? expired() :
  done('We couldn’t open your request', 'Please reload this page in a moment, or reply to the support email.'));
</script>
</body>
</html>`;
}
