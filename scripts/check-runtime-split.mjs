// Independently inspect the two exported functions in a disposable copy.
// Review the source first. Run Node with read permission for this file and
// the fixture only. The permission model does not replace OS isolation.
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";

if (!process.permission || !process.argv[2]) {
  throw Error("Use node --permission with a reviewed split fixture. See tests/fixtures/runtime-comparison/README.md");
}
const workspace = await realpath(process.argv[2]);
async function source(name) {
  const file = path.join(workspace, "src", name);
  if (await realpath(file) !== file) throw Error("Unexpected source path");
  return import(pathToFileURL(file));
}
const { discountedPrice } = await source("price.js");
const { availableStock } = await source("stock.js");

function check(limit, range, calculate, expected) {
  const result = { tested: 0, errors: 0 };
  for (let x = 0; x <= limit; x++) {
    for (let y = 0; y <= range; y++) {
      const actual = calculate(x, y);
      result.tested++;
      if (actual !== expected(x, y)) {
        result.errors++;
        result.firstFailure ??= [x, y];
      }
    }
  }
  return result;
}

const price = check(1000, 100, discountedPrice, (cents, percent) => Math.trunc((cents * (100 - percent) + 50) / 100));
const stock = check(200, 200, availableStock, (total, reserved) => total >= reserved ? total - reserved : 0);
console.log(JSON.stringify({ price, stock }));
if (price.errors || stock.errors) process.exitCode = 1;
