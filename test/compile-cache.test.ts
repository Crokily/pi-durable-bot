import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { type FakeModel, startFakeModel } from "./support/fake-model.ts";
import { TestGateway } from "./support/gateway.ts";

let model: FakeModel;
let gateway: TestGateway;
afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
});

const names = Array.from({ length: 80 }, (_, index) => `#part${index}`);
const LARGE_CLASS = `
class Large {
${names.map((name) => `  ${name}() { return 1; }`).join("\n")}
  static #make() { return new Large(); }
  static make() { return Large.#make(); }
  sum() { return ${names.map((name) => `this.${name}()`).join(" + ")}; }
}
export default () => console.log(JSON.stringify({ message: "large class", sum: Large.make().sum() }));
`;

it("the gateway loads a large class with a static private method at every start, not only the first", async () => {
  model = await startFakeModel(() => ({ text: "" }));
  const env: Record<string, string> = {};
  gateway = new TestGateway({ model, env });
  const tmp = join(gateway.home, "tmp");
  mkdirSync(tmp);
  Object.assign(env, { TMPDIR: tmp, TMP: tmp, TEMP: tmp });
  const extension = join(gateway.home, "large.mjs");
  writeFileSync(extension, LARGE_CLASS);
  writeFileSync(join(gateway.home, "settings.json"), JSON.stringify({ extensions: [extension] }));
  await gateway.start();
  await gateway.stop();
  await gateway.start();
  expect(gateway.output.filter((line) => line.message === "large class").map((line) => line.sum)).toEqual([80, 80]);
});
