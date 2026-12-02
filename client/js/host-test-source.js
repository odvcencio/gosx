"use strict";

const fs = require("node:fs");
const path = require("node:path");

const hostProviderSource = fs.readFileSync(path.join(__dirname, "../runtime/host/compatibility.ts"), "utf8");

// Source-fragment fixtures omit the encompassing bootstrap factory. Supply
// its bindings in the fixture scope after evaluating the real provider.
const hostFragmentScope = hostProviderSource + `
var gosxHost = window.__gosx.host;
var gosxHostCompatibility = gosxHost.compatibility;
var gosxRuntime = window.__gosx.runtime;
`;

module.exports = { hostProviderSource, hostFragmentScope };
