import test from 'node:test';
import assert from 'node:assert/strict';

const {
  REDACTED_CREDENTIAL_VALUE,
  isSecretLeafKey,
  containsCredential,
  redactCredentialHeaders,
  redactCredentialPayload,
  redactCredentialUrl,
  redactCredentialValue,
} = await import('../dist/gate/credential-secrets.js');

test('credential leaf detection normalizes structural field names', () => {
  assert.equal(isSecretLeafKey('newPassword'), true);
  assert.equal(isSecretLeafKey('csrf_token'), true);
  assert.equal(isSecretLeafKey('api-key'), true);
  assert.equal(isSecretLeafKey('display_name'), false);
  // Text split into tokens is content, not a credential.
  assert.equal(isSecretLeafKey('tokenized_body'), false);
  assert.equal(isSecretLeafKey('access_token'), true);
});

test('nested JSON redaction masks encrypted secrets and preserves unrelated fields', () => {
  const input = {
    name: 'keep-me',
    variables: {
      newPassword: 'ciphertext-that-is-still-a-credential',
      profile: { access_token: 'token-secret', city: 'Stockholm' },
    },
  };
  const result = redactCredentialValue(input);
  assert.deepEqual(result, {
    name: 'keep-me',
    variables: {
      newPassword: REDACTED_CREDENTIAL_VALUE,
      profile: { access_token: REDACTED_CREDENTIAL_VALUE, city: 'Stockholm' },
    },
  });
});

test('JSON strings and URL-encoded forms are redacted by field name', () => {
  const json = redactCredentialPayload(
    '{"password":"encrypted","label":"keep"}',
    'application/json',
  );
  assert.deepEqual(JSON.parse(json), {
    password: REDACTED_CREDENTIAL_VALUE,
    label: 'keep',
  });
  const form = redactCredentialPayload(
    'username=alice&new_password=encrypted&return_to=%2Fhome',
    'application/x-www-form-urlencoded',
  );
  const params = new URLSearchParams(form);
  assert.equal(params.get('username'), 'alice');
  assert.equal(params.get('new_password'), REDACTED_CREDENTIAL_VALUE);
  assert.equal(params.get('return_to'), '/home');
});

test('multipart forms redact password controls and preserve ordinary fields', () => {
  const body =
    '--bound\r\nContent-Disposition: form-data; name="email"\r\n\r\nalice@example.test\r\n' +
    '--bound\r\nContent-Disposition: form-data; name="password"\r\n\r\nencrypted-value\r\n' +
    '--bound--\r\n';
  const result = redactCredentialPayload(body, 'multipart/form-data; boundary=bound');
  assert.match(result, /alice@example\.test/);
  assert.doesNotMatch(result, /encrypted-value/);
  assert.match(result, /\[REDACTED\]/);
});

test('URLs and headers redact secrets but preserve non-sensitive routing metadata', () => {
  const url = redactCredentialUrl('https://user:pass@example.test/search?api_key=secret&q=book');
  assert.doesNotMatch(url, /user|pass|secret/);
  assert.match(url, /q=book/);
  const headers = redactCredentialHeaders({
    Authorization: 'Bearer secret',
    Cookie: 'sid=private',
    Referer: 'https://example.test/?token=private&tab=books',
    'content-type': 'application/json',
  });
  assert.equal(headers.Authorization, REDACTED_CREDENTIAL_VALUE);
  assert.equal(headers.Cookie, REDACTED_CREDENTIAL_VALUE);
  assert.doesNotMatch(headers.Referer, /private/);
  assert.equal(headers['content-type'], 'application/json');
});

test('API subscription credentials are masked in headers, URLs and embedded public documents', () => {
  const value = 'fixture-not-an-access-key';
  for (const key of ['Ocp-Apim-Subscription-Key','productApiSubscriptionKey','x_api_key']) {
    assert.equal(isSecretLeafKey(key),true);
    assert.equal(redactCredentialHeaders({[key]:value})[key],REDACTED_CREDENTIAL_VALUE);
    assert.equal(redactCredentialValue({[key]:value})[key],REDACTED_CREDENTIAL_VALUE);
    assert.doesNotMatch(redactCredentialUrl('https://example.test/?'+key+'='+value),/fixture-not-an-access-key/);
  }
  const html = '<script>window.config={"catalogApiSubscriptionKey":"'+value+'", publicTitle:"Library"}; window.x_api_key = \''+value+'\';</script>';
  const masked = redactCredentialValue(html);
  assert.doesNotMatch(masked,/fixture-not-an-access-key/);
  assert.match(masked,/publicTitle:"Library"/);
  assert.equal(masked.split(REDACTED_CREDENTIAL_VALUE).length-1,2);
  assert.equal(redactCredentialValue(masked),masked);
});


test('public read evidence detects expiring download grants with short signature keys', () => {
  assert.equal(containsCredential({ link: 'https://media.example/cc?expire=1234567890&sig=signed' }), true);
  assert.equal(containsCredential('https://media.example/cc?X-Amz-Signature=signed&X-Amz-Expires=60'), true);
  assert.equal(containsCredential('https://media.example/list?sig=music'), false);
});

test('a secret the runtime resolved is masked by value, whatever field carries it', async () => {
  const { rememberResolvedSecret, forgetResolvedSecrets } = await import('../dist/gate/credential-secrets.js');
  const secret = 'S3cr3t Value!"9&=';
  const bodies = [
    [JSON.stringify({ benutzer: 'a', kennwort: secret }), 'application/json'],
    [JSON.stringify({ epost: 'a', 'lösenord': secret }), 'application/json'],
    [JSON.stringify({ a: 'a@b.example', b: secret }), 'application/json'],
    ['log=a&user_pass=' + encodeURIComponent(secret), 'application/x-www-form-urlencoded'],
    [new URLSearchParams({ log: 'a', user_pass: secret }).toString(), 'application/x-www-form-urlencoded'],
    ['opaque|' + secret + '|blob', 'text/plain'],
  ];
  const leaks = text => [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1),
    new URLSearchParams({ v: secret }).toString().slice(2)].some(spelling => String(text).includes(spelling));
  forgetResolvedSecrets();
  try {
    // Before the runtime resolves it, these field names are not recognised.
    assert.ok(bodies.every(([body, type]) => leaks(redactCredentialPayload(body, type))));
    rememberResolvedSecret(secret);
    for (const [body, type] of bodies) {
      const masked = redactCredentialPayload(body, type);
      assert.equal(leaks(masked), false, type);
      assert.match(String(masked), /REDACTED/);
    }
    assert.equal(leaks(redactCredentialUrl('https://shop.example.test/in?next=/&k=' + encodeURIComponent(secret))), false);
    assert.equal(leaks(JSON.stringify(redactCredentialValue({ frames: [{ payload: 'auth ' + secret }] }))), false);
    // Unrelated text is left alone, and a very short secret is not recorded.
    assert.equal(redactCredentialPayload('{"query":"winter boots"}', 'application/json'), '{"query":"winter boots"}');
    rememberResolvedSecret('ab');
    assert.equal(redactCredentialValue('abacus cabin'), 'abacus cabin');
  } finally { forgetResolvedSecrets(); }
});
