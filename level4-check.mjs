// Level 4 self-check: the written rules from PIGEON.md and BRIEF.md.
// Usage: start your server (npm run start:server), then in the repo root:
//   node level4-check.mjs            (default http://localhost:4000)
//   BASE=http://localhost:4001 node level4-check.mjs
import crypto from 'node:crypto';

const BASE = process.env.BASE || 'http://localhost:4000';
const SECRET = 'whsec_pigeon_dev';
const TOKEN = 'grader-dev-token';
const run = Date.now().toString(36);
let failed = 0;

const sign = (body, t = Math.floor(Date.now() / 1000)) =>
    `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex')}`;

async function hook(body, sigHeader) {
    const headers = { 'content-type': 'application/json' };
    if (sigHeader !== undefined) headers['x-pigeon-signature'] = sigHeader;
    const r = await fetch(BASE + '/webhooks/pigeon', { method: 'POST', headers, body });
    return r.status;
}
const api = async (path, body, token = TOKEN) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-grader-token'] = token;
    const r = await fetch(BASE + path, { method: 'POST', headers, body: JSON.stringify(body || {}) });
    return r.status;
};

function check(name, got, ok) {
    const pass = ok(got);
    if (!pass) failed++;
    console.log((pass ? 'PASS ' : 'FAIL ') + name.padEnd(58) + 'got ' + got);
}
const is = (n) => (g) => g === n;
const range2xx = (g) => g >= 200 && g < 300;

const inbound = (id, extra = {}) =>
    JSON.stringify({
        id: 'evt_l4_' + run + id, type: 'message.inbound', workspace: 'ws_acme',
        occurred_at: new Date().toISOString(),
        data: { message_id: 'pmsg_l4_' + run + id, from: '+14155550101', text: 'level4' },
        ...extra,
    });

// ---- webhook rules
let b = inbound('a');
check('no signature header -> 401', await hook(b, undefined), is(401));
check('garbage signature -> 401', await hook(b, 'nonsense'), is(401));
check('malformed signature (t only) -> 401', await hook(b, 't=123'), is(401));
check('wrong signature, valid json -> 401', await hook(b, `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`), is(401));
check('wrong signature, INVALID json -> 401 (not 5xx)', await hook('{not json', 'x=1'), is(401));
check('wrong-length hex signature -> 401 (not 5xx)', await hook(b, `t=${Math.floor(Date.now() / 1000)},v1=abc`), is(401));

let old = Math.floor(Date.now() / 1000) - 6 * 60;
check('valid signature, 6 minutes old -> 401', await hook(b, sign(b, old)), is(401));
let fresh = Math.floor(Date.now() / 1000) - 4 * 60;
b = inbound('b');
check('valid signature, 4 minutes old -> 2xx', await hook(b, sign(b, fresh)), range2xx);

b = inbound('c');
check('valid event stored -> 2xx', await hook(b, sign(b)), range2xx);
check('same event again (duplicate) -> 2xx', await hook(b, sign(b)), range2xx);

b = JSON.stringify({ id: 'evt_l4_' + run + 'u', type: 'brand.new.type', workspace: 'ws_acme', occurred_at: new Date().toISOString(), data: {} });
check('unknown event type -> 2xx', await hook(b, sign(b)), range2xx);

b = JSON.stringify({ id: 'evt_l4_' + run + 's', type: 'message.status', workspace: 'ws_acme', occurred_at: new Date().toISOString(), data: { message_id: 'pm_x', client_ref: 'never_sent_' + run, status: 'delivered' } });
check('status for a message never sent -> 2xx', await hook(b, sign(b)), range2xx);

b = '{this is not json';
check('valid signature, unparseable body -> 400', await hook(b, sign(b)), is(400));

b = inbound('w', { workspace: 'ws_nowhere' });
check('unknown workspace -> 2xx', await hook(b, sign(b)), range2xx);

// ---- grader endpoint rules
check('/__grader/snapshot without token -> 401', (await fetch(BASE + '/__grader/snapshot')).status, is(401));
check('/__grader/snapshot with wrong token -> 401', (await fetch(BASE + '/__grader/snapshot', { headers: { 'x-grader-token': 'wrong' } })).status, is(401));
check('/__grader/reset without token -> 401', await api('/__grader/reset', {}, null), is(401));
check('/__grader/reply without token -> 401', await api('/__grader/reply', { workspace: 'ws_acme', contact: '+19995550001', text: 'x', client_ref: 'n' + run }, null), is(401));
check('/__grader/claim wrong token -> 401', await api('/__grader/claim', { workspace: 'ws_acme', contact: '+19995550001', agent: 'a1' }, 'bad'), is(401));

check('reply to unknown workspace -> 4xx', await api('/__grader/reply', { workspace: 'ws_nowhere', contact: '+19995550001', text: 'x', client_ref: 'u' + run }), (g) => g >= 400 && g < 500);

const ref = 'l4ref_' + run;
const msg = { workspace: 'ws_acme', contact: '+19995550002', text: 'hello new contact', client_ref: ref };
check('reply to contact who never wrote -> 202', await api('/__grader/reply', msg), is(202));
const both = await Promise.all([api('/__grader/reply', msg), api('/__grader/reply', msg)]);
check('same client_ref twice at once -> both 202', both.join(','), (g) => g === '202,202');

check('claim on contact who never wrote -> 200', await api('/__grader/claim', { workspace: 'ws_acme', contact: '+19995550003', agent: 'agent_one' }), is(200));
check('same agent claims again -> 200', await api('/__grader/claim', { workspace: 'ws_acme', contact: '+19995550003', agent: 'agent_one' }), is(200));
check('another agent claims -> 409', await api('/__grader/claim', { workspace: 'ws_acme', contact: '+19995550003', agent: 'agent_two' }), is(409));

// ---- snapshot content
const snap = await (await fetch(BASE + '/__grader/snapshot', { headers: { 'x-grader-token': TOKEN } })).json();
const acme = (snap.workspaces || {}).ws_acme || {};
check('snapshot has the 4-minute-old message', JSON.stringify(acme).includes('pmsg_l4_' + run + 'b') ? 'found' : 'missing', is('found'));
check('snapshot has no message for unknown workspace', JSON.stringify(snap).includes('pmsg_l4_' + run + 'w') ? 'found' : 'absent', is('absent'));
check('snapshot lists the reply under outbound', ref in (acme.outbound || {}) ? 'found' : 'missing', is('found'));
check('snapshot assignee for claimed contact', (acme.contacts || {})['+19995550003']?.assignee ?? 'none', is('agent_one'));

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll level 4 checks passed');
process.exit(failed ? 1 : 0);