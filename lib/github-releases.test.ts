import { describe, expect, it } from 'vitest';
import { releaseRetryAt, selectDownloadableRelease, releaseDownloadUrl } from './github-releases';

const release = (tag_name: string, names: string[], extra = {}) => ({
  tag_name,
  draft: false,
  assets: names.map((name) => ({ name, state: 'uploaded' })),
  ...extra,
});

describe('selectDownloadableRelease', () => {
  it('selects the highest downloadable version, including public prereleases', () => {
    const tag = selectDownloadableRelease([
      release('v1.8.12', ['cebian-1.8.12-chrome.zip'], { draft: true }),
      release('v1.8.9', ['cebian-1.8.9-firefox.zip']),
      release('v1.8.3-spike.1', ['cebian-1.8.3-chrome.zip']),
      release('v1.8.4', ['cebian-1.8.4-chrome.zip'], { prerelease: true }),
    ], 'chrome');
    expect(tag).toBe('v1.8.4');
    expect(releaseDownloadUrl(tag!, 'chrome')).toBe(
      'https://github.com/obolicaca/Cebian/releases/download/v1.8.4/cebian-1.8.4-chrome.zip',
    );
  });

  it('uses the matching browser asset and ignores invalid tags and incomplete uploads', () => {
    expect(selectDownloadableRelease([
      release('notes', ['cebian-1.8.7-firefox.zip']),
      release('v1.8.8', [], { assets: [{ name: 'cebian-1.8.8-firefox.zip', state: 'new' }] }),
      release('v1.8.10', ['cebian-1.8.10-chrome.zip']),
      release('v1.8.9', ['cebian-1.8.9-firefox.zip']),
    ], 'firefox')).toBe('v1.8.9');
    expect(selectDownloadableRelease([], 'chrome')).toBeUndefined();
  });
});

describe('releaseRetryAt', () => {
  const now = 1_796_000_000_000;

  it('honors the reset time when GitHub returns 403 with no remaining requests', () => {
    const response = new Response(null, {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796005440' },
    });
    expect(releaseRetryAt(response, now)).toBe(1_796_005_440_000);
  });

  it('honors Retry-After on 429', () => {
    const response = new Response(null, { status: 429, headers: { 'retry-after': '120' } });
    expect(releaseRetryAt(response, now)).toBe(now + 120_000);
  });

  it('backs off for one minute when a 403 has no usable timing headers', () => {
    const response = new Response(null, { status: 403, headers: { 'retry-after': 'invalid' } });
    expect(releaseRetryAt(response, now)).toBe(now + 60_000);
  });

  it('leaves other HTTP statuses to the usual update check', () => {
    expect(releaseRetryAt(new Response(null, { status: 200 }), now)).toBeUndefined();
    expect(releaseRetryAt(new Response(null, { status: 503 }), now)).toBeUndefined();
  });
});
