import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fetchPublicPage } from '../lib/web_fetch.js';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('mugi_fetch follows a cross-origin redirect and extracts page metadata', async () => {
  const final = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>Final page</title><meta name="description" content="A description"></head><body><script>ignored()</script><p>Hello <b>world</b></p></body></html>');
  });
  const redirector = http.createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${final.address().port}/final` });
    res.end();
  });
  await listen(final);
  await listen(redirector);
  try {
    const result = await fetchPublicPage(`http://127.0.0.1:${redirector.address().port}/short`, { allowPrivate: true });
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.match(result.final_url, /\/final$/);
    assert.equal(result.redirects.length, 1);
    assert.equal(result.title, 'Final page');
    assert.equal(result.description, 'A description');
    assert.match(result.text, /Hello world/);
    assert.doesNotMatch(result.text, /ignored/);
  } finally {
    await close(redirector);
    await close(final);
  }
});

test('mugi_fetch refuses local addresses by default', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('local');
  });
  await listen(server);
  try {
    await assert.rejects(
      () => fetchPublicPage(`http://127.0.0.1:${server.address().port}/`),
      /refusing (local|private) address/,
    );
  } finally {
    await close(server);
  }
});

test('mugi_fetch reports an HTTP error page without throwing', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><head><title>Not found</title></head><body>missing</body></html>');
  });
  await listen(server);
  try {
    const result = await fetchPublicPage(`http://127.0.0.1:${server.address().port}/missing`, { allowPrivate: true });
    assert.equal(result.ok, false);
    assert.equal(result.status, 404);
    assert.equal(result.title, 'Not found');
    assert.match(result.text, /missing/);
  } finally {
    await close(server);
  }
});

test('mugi_fetch stops after the redirect limit', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(302, { location: '/loop' });
    res.end();
  });
  await listen(server);
  try {
    await assert.rejects(
      () => fetchPublicPage(`http://127.0.0.1:${server.address().port}/loop`, { allowPrivate: true }),
      /maximum of 10 redirects/,
    );
  } finally {
    await close(server);
  }
});

test('mugi_fetch decodes a page whose charset is declared only in a meta tag', async () => {
  // Shift_JIS bytes for <title>日本語</title> and body text テスト.
  const shiftJis = Buffer.from([
    ...Buffer.from('<html><head><meta charset="shift_jis"><title>', 'ascii'),
    0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea,
    ...Buffer.from('</title></head><body>', 'ascii'),
    0x83, 0x65, 0x83, 0x58, 0x83, 0x67,
    ...Buffer.from('</body></html>', 'ascii'),
  ]);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(shiftJis);
  });
  await listen(server);
  try {
    const result = await fetchPublicPage(`http://127.0.0.1:${server.address().port}/`, { allowPrivate: true });
    assert.equal(result.ok, true);
    assert.equal(result.title, '日本語');
    assert.match(result.text, /テスト/);
  } finally {
    await close(server);
  }
});
