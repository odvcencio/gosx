import test from 'node:test';
import assert from 'node:assert/strict';
import { auditProfile } from './hardware-profile.mts';

const ua = {
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 13_5) Version/17.0 Safari/605.1.15',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/124.0 Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Mobile Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 14) Chrome/123.0 Mobile Safari/537.36',
};
const profile = (target, os, browser, gpu) => ({ target, os, browser, gpu, driver: 'driver version', device: 'device label' });
const capture = (userAgent, vendor, architecture, backend='webgpu', extra={}) => ({
  userAgent, backend, selectedBackend: backend, software: false,
  adapter: { vendor, architecture, description: '', renderer: '', ...extra },
});

test('audits explicit Windows NVIDIA D3D and integrated Intel profiles', () => {
  const nvidia = profile('NVIDIA-high Windows', 'Windows', 'Chrome', 'NVIDIA RTX');
  assert.deepEqual(auditProfile(nvidia, capture(ua.windows, '0x10de', 'NVIDIA GeForce RTX 4090', 'webgpu', { description: 'Direct3D12' })), nvidia);
  const intel = profile('Intel integrated', 'Windows', 'Chrome', 'Intel UHD integrated');
  assert.deepEqual(auditProfile(intel, capture(ua.windows, 'Intel', 'Intel UHD Graphics', 'webgl2')), intel);
});

test('audits AMD Linux, Apple Safari and mobile capture evidence', () => {
  assert.ok(auditProfile(profile('AMD Linux', 'Linux', 'Chrome', 'AMD Radeon'), capture(ua.linux, 'AMD', 'Radeon RX 7900')));
  assert.ok(auditProfile(profile('Apple Silicon Safari', 'macOS', 'Safari', 'Apple M2'), capture(ua.mac, 'Apple', 'Apple M2')));
  assert.ok(auditProfile(profile('iPhone Safari', 'iOS', 'Safari', 'Apple A17'), capture(ua.iphone, 'Apple', 'Apple A17', 'webgl2')));
  assert.ok(auditProfile(profile('Adreno Chrome', 'Android', 'Chrome', 'Qualcomm Adreno'), capture(ua.android, 'Qualcomm', 'Adreno 740')));
});

test('returns null when absent and rejects software and conflicting profiles', () => {
  assert.equal(auditProfile(null, {}), null);
  assert.throws(() => auditProfile(profile('Apple Silicon Chrome', 'macOS', 'Safari', 'Apple M2'), capture(ua.mac, 'Apple', 'Apple M2')), /browser/);
  assert.throws(() => auditProfile(profile('AMD Windows', 'Windows', 'Chrome', 'AMD'), { ...capture(ua.windows, 'AMD', 'Radeon'), software: true }), /software/);
  assert.throws(() => auditProfile(profile('AMD Windows', 'Windows', 'Chrome', 'AMD'), capture(ua.windows, 'NVIDIA', 'GeForce RTX')), /GPU vendor/);
  assert.throws(() => auditProfile(profile('AMD Linux', 'Linux', 'Chrome', 'AMD'), capture(ua.windows, 'AMD', 'Radeon')), /operating system/);
  assert.throws(() => auditProfile(profile('made-up tier', 'Windows', 'Chrome', 'NVIDIA'), capture(ua.windows, 'NVIDIA', 'RTX')), /target/);
  assert.throws(() => auditProfile(profile('AMD Windows', 'Linux', 'Chrome', 'AMD'), capture(ua.linux, 'AMD', 'Radeon')), /operating system/);
  assert.throws(() => auditProfile(profile('Apple Silicon Safari', 'macOS', 'Chrome', 'Apple'), capture(ua.mac, 'Apple', 'Apple M2')), /browser/);
  assert.throws(() => auditProfile(profile('Apple Silicon Safari', 'macOS', 'Safari', 'Apple M2'), { ...capture(ua.mac, 'Apple', 'Apple M2'), selectedBackend: 'webgl2' }), /selected API/);
  assert.throws(() => auditProfile(profile('Apple Silicon Safari', 'macOS', 'Safari', 'Apple M2'), capture(ua.mac.replace('Version/17.0 Safari/605.1.15', 'Chrome/124.0 Safari/537.36'), 'Apple', 'Apple M2')), /browser/);
  assert.throws(() => auditProfile(profile('Apple Silicon Chrome', 'macOS', 'Chrome', 'Apple M2'), capture(ua.mac, 'Apple', 'Apple M2')), /browser/);
  assert.throws(() => auditProfile(profile('Apple Silicon Chrome', 'macOS', 'Chrome', 'Apple M2'), capture(ua.mac.replace('Version/17.0 Safari/605.1.15', 'Chrome/124.0 Safari/537.36'), 'NVIDIA', 'GeForce')), /GPU vendor/);
  assert.throws(() => auditProfile(profile('AMD Linux', 'Linux', 'Chrome', 'AMD'), { ...capture(ua.linux, 'AMD', 'Radeon'), selectedBackend: '' }), /selected API/);
});

test('sanitized profile retains only approved profile fields, never capture identifiers', () => {
  const result = auditProfile(profile('AMD Linux', 'Linux', 'Chrome', 'AMD Radeon'), capture(ua.linux, 'AMD', 'Radeon Secret Serial 123'));
  assert.deepEqual(Object.keys(result).sort(), ['browser', 'device', 'driver', 'gpu', 'os', 'target']);
  assert.equal(JSON.stringify(result).includes('Secret Serial'), false);
});
