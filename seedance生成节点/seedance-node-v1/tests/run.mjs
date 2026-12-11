import * as api from "../core.mjs";
import { runSequence, runSequenceParallel } from "../sequence.mjs";
import { runChecks } from "./cases.mjs";
const results = await runChecks({ ...api, runSequence, runSequenceParallel });
for (const result of results) console.log((result.passed ? "PASS " : "FAIL ") + result.name + (result.error ? ": " + result.error : ""));
console.log(`${results.filter(r => r.passed).length}/${results.length} passed`);
if (results.some(r => !r.passed)) process.exitCode = 1;
