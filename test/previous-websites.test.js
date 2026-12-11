import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePreviousInput } from '../src/db.js';
import { classify, matchesPreviousWebsite } from '../src/compare/classify.js';

const previous = { addresses: [], phones: [], websites: ['bestfencepros.com'] };
const canonical = {
  name: { value: 'Best Fence Cincinnati' },
  address: { value: '9799F Princeton Glendale Rd, West Chester Township, OH 45246' },
  phone: { value: '(513) 960-3367' },
  website: { value: 'https://bestfencecincinnati.com/' },
};

test('parsePreviousInput sorts old domains from phones and addresses', () => {
  const p = parsePreviousInput('7552 Tepperwood Dr, West Chester, OH 45069\n(513) 643-1874\nhttps://www.BestFencePros.com/contact\n717.555.0100');
  assert.deepEqual(p.addresses, ['7552 Tepperwood Dr, West Chester, OH 45069']);
  assert.deepEqual(p.phones, ['(513) 643-1874', '717.555.0100']);
  assert.deepEqual(p.websites, ['bestfencepros.com']);
});

test('an old domain is recognized with or without www, path or subdomain', () => {
  assert.equal(matchesPreviousWebsite(previous, 'http://www.bestfencepros.com/'), true);
  assert.equal(matchesPreviousWebsite(previous, 'shop.bestfencepros.com'), true);
  assert.equal(matchesPreviousWebsite(previous, 'https://bestfencecincinnati.com'), false);
  assert.equal(matchesPreviousWebsite({ addresses: [], phones: [] }, 'bestfencepros.com'), false);
});

test('a listing that links to the old domain is reported as old info', () => {
  const extracted = { name: 'Best Fence', address: canonical.address.value, phone: '(513) 960-3367', website: 'https://bestfencepros.com' };
  const web = classify(canonical, extracted, { extractionConfidence: 0.6, previous }).find(f => f.field === 'website');
  assert.equal(web.status, 'conflict');
  assert.match(web.reason, /^Still shows the previous website/);
  assert.equal(web.needs_qa, 0);
});

