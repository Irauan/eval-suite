import assert from "node:assert/strict";
import { greet } from "../src/greet.js";
assert.equal(greet("Ada"), "Hello, Ada!");
console.log("ok");
