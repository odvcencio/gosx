"use strict";

const fs = require("node:fs");
const path = require("node:path");

const hostProviderSource = fs.readFileSync(path.join(__dirname, "../runtime/host/host-compat.js"), "utf8");

// Source-fragment fixtures omit the encompassing bootstrap factory. Supply
// its bindings in the fixture scope after evaluating the real provider.
const hostFragmentScope = hostProviderSource + `
var gosxNamespace = window.__gosx;
var gosxHost = gosxNamespace.host;
var gosxHostCompatibility = gosxHost.compatibility;
var gosxRuntime = window.__gosx.runtime;
`;

const shared = module.exports = { hostProviderSource, hostFragmentScope };
export type Exports = typeof shared;
// What an ES module can import from this CommonJS file by name.
declare module "./host-test-source.ts" {
  export const hostProviderSource: string, hostFragmentScope: string;
}
