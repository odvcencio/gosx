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

module.exports = { hostProviderSource, hostFragmentScope };
