const text = (value) => typeof value === 'string' ? value.trim() : '';

export function classifyDevice(input = {}) {
  const vendor = text(input.vendor);
  const architecture = text(input.architecture);
  const description = text(input.description);
  const renderer = text(input.renderer);
  const ua = text(input.userAgent).toLowerCase();
  const identity = `${vendor} ${architecture} ${description} ${renderer}`.toLowerCase();
  const software = input.fallback === true || /swiftshader|lavapipe|llvmpipe|warp|software rasterizer|software renderer/.test(identity);

  let family = 'unknown';
  if (/nvidia|0x10de/.test(identity)) family = 'NVIDIA';
  else if (/amd|radeon|advanced micro devices|0x1002/.test(identity)) family = 'AMD';
  else if (/intel|0x8086/.test(identity)) family = 'Intel';
  else if (/apple/.test(identity)) family = 'Apple';
  else if (/adreno/.test(identity)) family = 'Adreno';
  else if (/mali/.test(identity)) family = 'Mali';

  let platform = 'unknown';
  if (/iphone|ipad|ipod/.test(ua)) platform = 'iOS';
  else if (/android/.test(ua)) platform = 'Android';
  else if (/windows|win32|win64/.test(ua)) platform = 'Windows';
  else if (/macintosh|mac os x/.test(ua)) platform = 'macOS';
  else if (/linux|x11/.test(ua)) platform = 'Linux';

  let browser = 'unknown';
  if (/edg\//.test(ua)) browser = 'Edge';
  else if (/chrome\//.test(ua) && !/chromium/.test(ua)) browser = 'Chromium';
  else if (/firefox\//.test(ua)) browser = 'Firefox';
  else if (/safari\//.test(ua) && /version\//.test(ua)) browser = 'Safari';
  else if (/chromium/.test(ua)) browser = 'Chromium';

  const knownFamily = family !== 'unknown';
  const explicitHardware = Boolean(vendor || architecture || description || renderer);
  const hardware = !software && knownFamily && explicitHardware;
  const id = [input.backend, family, architecture, vendor].map(text).filter(Boolean).join(':') || 'unknown';
  return { software, hardware, id, platform, browser, family };
}

export function hardwareMatrix(trials) {
  if (!Array.isArray(trials)) throw new TypeError('trials must be an array');
  const targets = [
    { platform: 'Windows', family: 'NVIDIA' }, { platform: 'Windows', family: 'AMD' },
    { platform: 'Linux', family: 'AMD' }, { platform: 'Windows', family: 'Intel' },
    { platform: 'macOS', family: 'Intel' }, { platform: 'macOS', family: 'Apple' },
    { platform: 'iOS', family: 'Apple', browser: 'Safari' },
    { platform: 'Android', family: 'Adreno' }, { platform: 'Android', family: 'Mali' },
  ];
  const observed = [];
  for (const trial of trials) {
    if (!trial || trial.status !== 'ok' || trial.software === true || trial.hardware !== true) continue;
    if (!targets.some((target) => target.platform === trial.platform && target.family === trial.family)) continue;
    if (trial.platform === 'iOS' && (trial.browser !== 'Safari' || trial.family !== 'Apple')) continue;
    if (trial.platform === 'macOS' && !['Safari', 'Chromium'].includes(trial.browser)) continue;
    const key = `${trial.platform}|${trial.family}|${trial.backend}|${trial.browser}`;
    if (!observed.some((entry) => entry.key === key)) observed.push({ key, platform: trial.platform, family: trial.family, backend: trial.backend, browser: trial.browser });
  }
  const missing = [];
  for (const target of targets) {
    const browsers = target.platform === 'macOS' ? ['Safari', 'Chromium'] : target.browser ? [target.browser] : [null];
    for (const browser of browsers) {
      const found = observed.some((entry) => entry.platform === target.platform && entry.family === target.family && (!browser || entry.browser === browser));
      if (!found) missing.push({ ...target, ...(browser ? { browser } : {}) });
    }
  }
  return { observed, missing };
}
