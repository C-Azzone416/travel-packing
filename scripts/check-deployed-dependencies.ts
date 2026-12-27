import { scan } from "../src/tooling/deployed-dependency-guard";

const result = scan(process.cwd(), process.argv[2] ?? ".vercel/output");
console.log(
  `deployed dependencies: ${result.files} files, ${result.maps} maps, ${result.traces} traces`,
);
if (result.problems.length) {
  for (const problem of result.problems) console.error(`deployed dependencies: ${problem}`);
  process.exit(1);
}
console.log("deployed dependencies: ok");
