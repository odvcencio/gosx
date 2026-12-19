import { classifyDevice } from './check-device.mts';

const required = ['target', 'os', 'browser', 'driver', 'gpu', 'device'];
const text = value => typeof value === 'string' ? value.trim() : '';
const targets = {
  'NVIDIA-high Windows': ['Windows', 'NVIDIA'], 'NVIDIA-mid Windows': ['Windows', 'NVIDIA'],
  'AMD Windows': ['Windows', 'AMD'], 'AMD Linux': ['Linux', 'AMD'],
  'Intel integrated': ['Windows', 'Intel'], 'Apple Silicon Chrome': ['macOS', 'Apple'],
  'Apple Silicon Safari': ['macOS', 'Apple'], 'iPhone Safari': ['iOS', 'Apple'],
  'Adreno Chrome': ['Android', 'Adreno'], 'Mali Chrome': ['Android', 'Mali'],
};

export function auditProfile(raw, observed = {}) {
  if (raw == null) return null;
  const fail = message => { throw new Error(`Invalid hardwareProfile: ${message}`); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('expected an object');
  for (const key of required) if (!text(raw[key])) fail(`missing ${key}`);
  const evidence = observed && typeof observed === 'object' ? observed : {};
  if (!text(evidence.userAgent)) fail('missing browser user agent evidence');
  if (!text(evidence.selectedBackend) || !text(evidence.backend) ||
      text(evidence.selectedBackend).toLowerCase() !== text(evidence.backend).toLowerCase() ||
      !['webgpu', 'webgl2', 'webgl'].includes(text(evidence.backend).toLowerCase())) fail('missing or unsupported selected API/backend');
  if (!evidence.adapter || typeof evidence.adapter !== 'object') fail('missing adapter evidence');
  const result = classifyDevice({ ...evidence.adapter, userAgent: evidence.userAgent, backend: evidence.backend, fallback: evidence.software === true });
  if (evidence.software === true || result.software) fail('software rendering is not a hardware profile');
  const wanted = targets[text(raw.target)];
  if (!wanted) fail('target is not an explicit supported matrix target');
  if (text(raw.os) !== wanted[0] || result.platform !== wanted[0]) fail('operating system does not match target and capture evidence');
  const browser = text(raw.browser);
  if ((raw.target.endsWith('Safari') && browser !== 'Safari') ||
      (raw.target.endsWith('Chrome') && !['Chrome','Chromium'].includes(browser))) fail('browser does not match target');
  const browserMatches = result.browser === 'Chromium' ? ['Chrome', 'Chromium'].includes(browser) : result.browser === browser;
  if (!browserMatches) fail('browser does not match capture evidence');
  if (result.family !== wanted[1]) fail('GPU vendor does not match target evidence');
  const identity = `${evidence.adapter.vendor || ''} ${evidence.adapter.architecture || ''} ${evidence.adapter.description || ''} ${evidence.adapter.renderer || ''}`.toLowerCase();
  if (wanted[1] === 'Intel' && !/integrated|uhd|iris/.test(identity)) fail('Intel integrated GPU is not established by adapter evidence');
  if (text(raw.gpu).toLowerCase().indexOf(wanted[1].toLowerCase()) < 0) fail('GPU profile conflicts with adapter vendor evidence');
  if (text(evidence.backend).toLowerCase() === 'webgpu' && evidence.adapter.fallback === true) fail('WebGPU capture used a fallback adapter');
  return Object.fromEntries(required.map(key => [key, text(raw[key])]));
}
