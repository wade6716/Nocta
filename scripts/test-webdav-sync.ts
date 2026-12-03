// scripts/test-webdav-sync.ts
// 运行方式: pnpm exec tsx --test scripts/test-webdav-sync.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import { WebDavSyncDriver } from '../src/api/sync/webdav';

function withMockFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<void>
): Promise<void> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { fetch: handler };
  return fn().finally(() => {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
}

test('WebDavSyncDriver preserves original HTTP error when HTTPS probe also fails', async () => {
  const requestedUrls: string[] = [];
  const upgradedUrls: string[] = [];

  await withMockFetch(
    async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith('http://')) {
        throw 'error sending request for url (http://192.0.2.10:5005/nocta/nocta-sync.json)';
      }
      throw 'error sending request for url (https://192.0.2.10:5005/nocta/nocta-sync.json)';
    },
    async () => {
      const driver = new WebDavSyncDriver(
        {
          url: 'http://192.0.2.10:5005/nocta',
          username: 'demo-user',
          password: 'demo-password',
        },
        {
          onUrlUpgraded: (nextUrl) => upgradedUrls.push(nextUrl),
        }
      );

      const res = await driver.testConnection();
      assert.equal(res.ok, false);
      assert.equal(
        res.error,
        'error sending request for url (http://192.0.2.10:5005/nocta/nocta-sync.json)'
      );
      assert.deepEqual(requestedUrls, [
        'http://192.0.2.10:5005/nocta/nocta-sync.json',
        'https://192.0.2.10:5005/nocta/nocta-sync.json',
      ]);
      assert.deepEqual(upgradedUrls, []);
    }
  );
});

test('WebDavSyncDriver upgrades http:// to https:// when HTTPS probe succeeds after HTTP failure', async () => {
  const upgradedUrls: string[] = [];

  await withMockFetch(
    async (input) => {
      const url = String(input);
      if (url.startsWith('http://')) {
        throw new Error('http connection reset');
      }
      return new Response(null, { status: 200, statusText: 'OK' });
    },
    async () => {
      const driver = new WebDavSyncDriver(
        {
          url: 'http://192.0.2.10:5006/nocta',
          username: 'demo-user',
          password: 'demo-password',
        },
        {
          onUrlUpgraded: (nextUrl) => upgradedUrls.push(nextUrl),
        }
      );

      const res = await driver.testConnection();
      assert.equal(res.ok, true);
      assert.equal(res.fileExists, true);
      assert.equal(res.upgradedUrl, 'https://192.0.2.10:5006/nocta');
      assert.deepEqual(upgradedUrls, ['https://192.0.2.10:5006/nocta']);
    }
  );
});

test('WebDavSyncDriver upgrades on HTTP 400 HTTPS hint and preserves 400 when HTTPS retry fails', async () => {
  const upgradedUrls: string[] = [];

  await withMockFetch(
    async (input) => {
      const url = String(input);
      if (url.startsWith('http://')) {
        return new Response('400 The plain HTTP request was sent to HTTPS port', {
          status: 400,
          statusText: 'Bad Request',
        });
      }
      return new Response(null, { status: 404, statusText: 'Not Found' });
    },
    async () => {
      const driver = new WebDavSyncDriver(
        {
          url: 'http://192.0.2.10:5006/nocta',
          username: 'demo-user',
          password: 'demo-password',
        },
        {
          onUrlUpgraded: (nextUrl) => upgradedUrls.push(nextUrl),
        }
      );

      const res = await driver.testConnection();
      assert.equal(res.ok, true);
      assert.equal(res.fileExists, false);
      assert.equal(res.upgradedUrl, 'https://192.0.2.10:5006/nocta');
      assert.deepEqual(upgradedUrls, ['https://192.0.2.10:5006/nocta']);
    }
  );

  await withMockFetch(
    async (input) => {
      const url = String(input);
      if (url.startsWith('http://')) {
        return new Response('400 plain HTTP rejected', {
          status: 400,
          statusText: 'Bad Request',
        });
      }
      throw 'tls handshake failed';
    },
    async () => {
      const driver = new WebDavSyncDriver({
        url: 'http://192.0.2.10:5005/nocta',
        username: 'demo-user',
        password: 'demo-password',
      });

      const res = await driver.testConnection();
      assert.equal(res.ok, false);
      assert.match(res.error || '', /HTTP 400/);
    }
  );
});
