// @ts-check
// GoSX browser host: island-only core.
//
// The bootstrap for a page whose islands are all compiled ahead of time and
// that uses no other runtime feature. It is events.ts, disposal.ts,
// hydration.ts and host/island-core.ts between this prefix and its suffix.
(function () {
  "use strict";

  const gosxHost: any = (window as any).__gosx.host;
  // A full bootstrap already covers every page the core can serve.
  if ((window as any).__gosx.partialBootstraps?.islands) return;
  const gosxHostCompatibility: any = gosxHost.compatibility;
  const gosxRuntime: any = (window as any).__gosx.runtime;
  const gosxTelemetryBasePath = document.querySelector?.('meta[name="gosx-base-path"]')?.getAttribute("content") || "";
  function gosxBasePathURL(path: string) { return gosxTelemetryBasePath + path; }
  // hydration.ts reaches these only for VM and compute islands, which no page
  // that selects the core carries.
  function vmOnly(): any { return null; }
  const fetchProgram = vmOnly;
  const inferProgramFormat = vmOnly;
  const runtimeCapabilityStatus = vmOnly;
  const prepareRuntimeCapabilityProbe = vmOnly;
  const capabilityList = vmOnly;
  const activateInputProviders = vmOnly;
  const releaseInputProviders = vmOnly;
