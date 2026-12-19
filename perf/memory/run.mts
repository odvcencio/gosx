// Run from the checkout root after a production build of examples/gosx-docs.
import fs from "node:fs";
import { parseArgs } from "node:util";
import { openSceneBrowser } from "../../scripts/scene3d-browser.mts";
import { calibrate } from "./calibrate.mts";
import { measure } from "./measure.mts";
import { checkSamples } from "./samples.mts";

const { values } = parseArgs({ options: {
  software: { type: "boolean" }, calibrate: { type: "boolean" },
  output: { type: "string" }, only: { type: "string", multiple: true },
} });
const budget = JSON.parse(fs.readFileSync("perf/budgets/gosx.budget.json"));
const profile = JSON.parse(fs.readFileSync(budget.profile.file));
const names = values.only || Object.keys(budget.pageTypes);
if (names.some(name => !Object.hasOwn(budget.pageTypes, name))) throw new Error("Unknown page type");
// SwiftShader and hardware implementations have different heap and resource
// lifetimes. Never use one as an automatic fallback for the other.
const limits = values.software && !values.calibrate
  ? JSON.parse(fs.readFileSync("perf/budgets/memory.swiftshader.json"))
  : Object.fromEntries(Object.entries(budget.pageTypes).map(([name, page]) => [name, page.memory]));
const failures = [];
const browser = await openSceneBrowser();
const report = {
  chrome: browser.version(), reference: profile.reference,
  renderer: values.software ? "swiftshader" : "hardware", trials: {},
};
try {
  for (const name of names) {
    const samples = [];
    const count = values.calibrate && values.software ? 10 : 5;
    for (let i = 0; i < count; i++) {
      samples.push(await measure(browser, profile, name));
    }
    report.trials[name] = samples;
    if (!values.calibrate) failures.push(...checkSamples(name, samples, limits[name]));
    console.log(name, JSON.stringify(calibrate(samples)));
    if (values.output) fs.writeFileSync(values.output, JSON.stringify(report, null, 2) + "\n");
  }
} finally {
  await browser.close();
}
if (failures.length) throw new Error(failures.join("\n"));
